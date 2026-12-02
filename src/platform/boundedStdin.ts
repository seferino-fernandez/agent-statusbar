/**
 * Bounded stream readers for status-line and agent-panel stdin payloads.
 *
 * Both Node streams (injected in tests and programmatic callers) and web `ReadableStream`s
 * (`Bun.stdin.stream()` on the production hot path) share the exact same contract: accept at EOF
 * or as soon as a complete JSON object has arrived, reject past `maxBytes` as `overflow`, reject
 * past `timeoutMs` as `timeout`, normalize source failures to `error`, and report absent streams
 * as `unavailable`.
 */

/**
 * Outcome of a bounded stdin read, preserving whether failure came from size, time, availability,
 * or the source itself so callers can fail open without accepting partial input.
 */
export type BoundedStdinResult =
  | { ok: true; input: string }
  | { ok: false; reason: "overflow" | "timeout" | "unavailable" | "error" };

const PARSED_DOCUMENTS = new WeakMap<object, unknown>();

function withParsedDocument(input: string, parsed: unknown): BoundedStdinResult {
  const result: BoundedStdinResult = { ok: true, input };
  PARSED_DOCUMENTS.set(result, parsed);
  return result;
}

/**
 * Returns the JSON value already parsed by {@link readBoundedStream} / {@link readBoundedWebStream}
 * when early JSON-object detection accepted the document, or `undefined` if not parsed yet.
 */
export function parsedStdinDocument(result: BoundedStdinResult): unknown {
  return result.ok ? PARSED_DOCUMENTS.get(result) : undefined;
}

/**
 * Read a Node stream under `maxBytes` and `timeoutMs`, accepting it at EOF or as soon as it holds
 * a complete JSON object; the contract is the one {@link readBoundedWebStream} states.
 */
export function readBoundedStream(
  stream: NodeJS.ReadableStream | null | undefined,
  maxBytes: number,
  timeoutMs: number,
): Promise<BoundedStdinResult> {
  if (!stream) {
    return Promise.resolve({ ok: false, reason: "unavailable" });
  }

  return new Promise((resolve) => {
    const chunks: Array<Buffer> = [];
    let bytes = 0;
    let settled = false;
    const source = stream as NodeJS.ReadableStream & { pause?: () => void };

    const cleanup = () => {
      source.removeListener("data", onData);
      source.removeListener("end", onEnd);
      source.removeListener("error", onError);
      clearTimeout(timer);
    };
    const finish = (result: BoundedStdinResult, pause = false) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (pause) {
        source.pause?.();
      }
      resolve(result);
    };
    const onData = (chunk: string | Buffer | Uint8Array) => {
      const chunkBytes =
        typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.byteLength;
      if (chunkBytes > maxBytes - bytes) {
        finish({ ok: false, reason: "overflow" }, true);
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      bytes += chunkBytes;
      const doc = completeObjectDocument(chunks, bytes);
      if (doc !== undefined) {
        finish(withParsedDocument(doc.input, doc.parsed), true);
      }
    };
    const onEnd = () => {
      finish({ ok: true, input: decodeChunks(chunks, bytes) });
    };
    const onError = () => finish({ ok: false, reason: "error" }, true);
    const timer = setTimeout(
      () => finish({ ok: false, reason: "timeout" }, true),
      Math.max(0, timeoutMs),
    );

    source.on("data", onData);
    source.on("end", onEnd);
    source.on("error", onError);
  });
}

/**
 * Drain a web `ReadableStream` under the same bounds `readBoundedStream` enforces on a Node one.
 *
 * This exists because the process's own stdin is read through `Bun.stdin` rather than
 * `process.stdin`: touching either Node stream global materializes Bun's Node stream
 * compatibility layer, measured at 2.8 ms for stdin and 2.0 ms for stdout against a 7.5 ms
 * floor, around a quarter of a warm render spent on a compatibility shim the render never
 * otherwise needs. The reader is cancelled on every exit path, including the successful one, so a
 * bounded read that gave up never leaves the descriptor held open behind it.
 */
export function readBoundedWebStream(
  stream: ReadableStream<Uint8Array> | null | undefined,
  maxBytes: number,
  timeoutMs: number,
): Promise<BoundedStdinResult> {
  if (!stream) {
    return Promise.resolve({ ok: false, reason: "unavailable" });
  }

  const reader = stream.getReader() as unknown as BoundedReader;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<BoundedStdinResult>((resolve) => {
    deadline = setTimeout(() => resolve({ ok: false, reason: "timeout" }), Math.max(0, timeoutMs));
  });

  return Promise.race([drainBounded(reader, maxBytes), expiry]).finally(() => {
    clearTimeout(deadline);
    void reader.cancel().catch(() => {
      // The source is already gone, which is the outcome cancelling wanted anyway.
    });
  });
}

/**
 * The two methods a bounded read uses, rather than the whole reader.
 *
 * Bun's default reader and the DOM one disagree on their fuller shapes - `readMany`, and whether
 * `read()` takes a view - and a bounded drain needs neither of the disputed parts.
 */
interface BoundedReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<unknown>;
}

async function drainBounded(reader: BoundedReader, maxBytes: number): Promise<BoundedStdinResult> {
  const chunks: Array<Uint8Array> = [];
  let bytes = 0;

  for (;;) {
    let chunk: Awaited<ReturnType<BoundedReader["read"]>>;
    try {
      chunk = await reader.read();
    } catch {
      return { ok: false, reason: "error" };
    }
    if (chunk.done) {
      return { ok: true, input: decodeChunks(chunks, bytes) };
    }
    const value = chunk.value;
    if (value === undefined) {
      continue;
    }
    if (value.byteLength > maxBytes - bytes) {
      return { ok: false, reason: "overflow" };
    }
    chunks.push(value);
    bytes += value.byteLength;
    const doc = completeObjectDocument(chunks, bytes);
    if (doc !== undefined) {
      return withParsedDocument(doc.input, doc.parsed);
    }
  }
}

function decodeChunks(chunks: ReadonlyArray<Uint8Array>, bytes: number): string {
  if (bytes === 0) {
    return "";
  }
  if (chunks.length === 1) {
    const only = chunks[0];
    if (only !== undefined) {
      return Buffer.isBuffer(only)
        ? only.toString("utf8")
        : Buffer.from(only.buffer, only.byteOffset, only.byteLength).toString("utf8");
    }
  }
  return Buffer.concat(chunks, bytes).toString("utf8");
}

interface ParsedObjectDocument {
  readonly input: string;
  readonly parsed: unknown;
}

/**
 * The accumulated input as text when it is already a complete JSON object, else `undefined`.
 *
 * A host may write the whole payload and hold its end of stdin open, so a bounded read cannot
 * wait for EOF alone. Only an object is accepted early, because the status-line
 * payload is one; anything else still needs EOF. The parse is gated on the last byte, skipping
 * trailing ASCII whitespace, being `}`: that keeps it off chunks that cannot complete an object,
 * and since `}` is ASCII the bytes before it never end inside a UTF-8 sequence. The text returned
 * is exactly what arrived, trailing whitespace included.
 */
function completeObjectDocument(
  chunks: ReadonlyArray<Uint8Array>,
  bytes: number,
): ParsedObjectDocument | undefined {
  for (let c = chunks.length - 1; c >= 0; c--) {
    const chunk = chunks[c] as Uint8Array;
    for (let i = chunk.byteLength - 1; i >= 0; i--) {
      const byte = chunk[i];
      if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) {
        continue;
      }
      if (byte !== 0x7d) {
        return undefined;
      }
      const input = decodeChunks(chunks, bytes);
      try {
        const parsed: unknown = JSON.parse(input);
        return { input, parsed };
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * Read bounded stdin through `runtime`, normalizing any thrown stream error into
 * `{ ok: false, reason: "error" }` so fail-open commands share one error boundary.
 */
export async function readBoundedStdinSafe<Stream>(
  runtime: {
    readBoundedStdin(
      stream: Stream,
      maxBytes: number,
      timeoutMs: number,
    ): Promise<BoundedStdinResult>;
  },
  stream: Stream,
  maxBytes: number,
  timeoutMs: number,
): Promise<BoundedStdinResult> {
  try {
    return await runtime.readBoundedStdin(stream, maxBytes, timeoutMs);
  } catch {
    return { ok: false, reason: "error" };
  }
}
