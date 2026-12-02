import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import {
  parsedStdinDocument,
  readBoundedStream,
  readBoundedWebStream,
} from "../../src/platform/boundedStdin";
import type { BoundedStdinResult } from "../../src/platform/boundedStdin";
import { BunRuntimeAdapter } from "../../src/platform/platformRuntime";

for (const [name, runtime] of [["BunRuntimeAdapter", new BunRuntimeAdapter()]] as const) {
  test(`${name} bounded stdin counts multibyte input as bytes`, async () => {
    const stream = new PassThrough();
    const resultPromise = runtime.readBoundedStdin(stream, 65_536, 250);
    stream.end("é".repeat(32_769));

    expect(await resultPromise).toEqual({ ok: false, reason: "overflow" });
    expectBoundedListenersRemoved(stream);
  });
}

function expectBoundedListenersRemoved(stream: PassThrough): void {
  expect(stream.listenerCount("data")).toBe(0);
  expect(stream.listenerCount("end")).toBe(0);
  expect(stream.listenerCount("error")).toBe(0);
}

test("bounded stdin stops on byte 65,537 without waiting for EOF", async () => {
  const stream = new PassThrough();
  const resultPromise = new BunRuntimeAdapter().readBoundedStdin(stream, 65_536, 250);
  stream.write(Buffer.alloc(65_537, 0x78));

  expect(await resultPromise).toEqual({ ok: false, reason: "overflow" });
  expectBoundedListenersRemoved(stream);
});

test("bounded stdin accepts a multi-chunk stream that sums to exactly the limit", async () => {
  const stream = new PassThrough();
  const resultPromise = new BunRuntimeAdapter().readBoundedStdin(stream, 65_536, 250);
  // 128 chunks of 512 bytes each, summing to exactly 65,536 bytes.
  for (let i = 0; i < 128; i++) {
    stream.write(Buffer.alloc(512, 0x78));
  }
  stream.end();

  const result = await resultPromise;
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(Buffer.byteLength(result.input, "utf8")).toBe(65_536);
  }
  expectBoundedListenersRemoved(stream);
});

test("bounded stdin overflows a multi-chunk stream that exceeds the limit by exactly one byte", async () => {
  const stream = new PassThrough();
  const resultPromise = new BunRuntimeAdapter().readBoundedStdin(stream, 65_536, 250);
  // Same 128 chunks of 512 bytes as the exact-limit case, plus one more byte.
  for (let i = 0; i < 128; i++) {
    stream.write(Buffer.alloc(512, 0x78));
  }
  stream.write(Buffer.alloc(1, 0x78));
  stream.end();

  expect(await resultPromise).toEqual({ ok: false, reason: "overflow" });
  expectBoundedListenersRemoved(stream);
});

test("bounded stdin stops at its deadline while a below-limit writer remains open", async () => {
  const stream = new PassThrough();
  const resultPromise = new BunRuntimeAdapter().readBoundedStdin(stream, 65_536, 20);
  stream.write("still open");

  expect(await resultPromise).toEqual({ ok: false, reason: "timeout" });
  expectBoundedListenersRemoved(stream);
});

test("bounded stdin reports source errors", async () => {
  const stream = new PassThrough();
  const resultPromise = new BunRuntimeAdapter().readBoundedStdin(stream, 65_536, 250);
  stream.destroy(new Error("hostile stdin"));

  expect(await resultPromise).toEqual({ ok: false, reason: "error" });
  expectBoundedListenersRemoved(stream);
});

test.serial("bounded stdin clears its deadline after a completed read", async () => {
  const originalClearTimeout = globalThis.clearTimeout;
  let clearedDeadlines = 0;
  globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
    clearedDeadlines++;
    originalClearTimeout(handle);
  }) as typeof clearTimeout;

  try {
    const stream = new PassThrough();
    const resultPromise = new BunRuntimeAdapter().readBoundedStdin(stream, 65_536, 60_000);
    stream.end("complete");
    expect((await resultPromise).ok).toBe(true);
    expect(clearedDeadlines).toBe(1);
  } finally {
    globalThis.clearTimeout = originalClearTimeout;
  }
});

/**
 * A web stream that hands out exactly the chunks given, then ends - or fails, when `failAfter`
 * names a chunk index to throw at instead. `pending` never closes, which is how a deadline gets
 * something to expire against.
 */
function webStreamOf(
  chunks: Array<Uint8Array>,
  options: { failAfter?: number; pending?: boolean } = {},
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (options.failAfter === index) {
        controller.error(new Error("hostile stdin"));
        return;
      }
      if (index < chunks.length) {
        controller.enqueue(chunks[index]);
        index++;
        return;
      }
      if (options.pending) {
        return;
      }
      controller.close();
    },
  });
}

const filler = (bytes: number): Uint8Array => new Uint8Array(Buffer.alloc(bytes, 0x78));

test("bounded web stream counts multibyte input as bytes, not characters", async () => {
  // 32,769 two-byte characters is 65,538 bytes: two past the limit, but only 32,769 characters.
  const multibyte = new Uint8Array(Buffer.from("é".repeat(32_769), "utf8"));

  expect(await readBoundedWebStream(webStreamOf([multibyte]), 65_536, 250)).toEqual({
    ok: false,
    reason: "overflow",
  });
});

test("bounded web stream overflows on the byte after the limit without waiting for the end", async () => {
  // The stream stays open: only a decision taken on the chunk itself can settle this read.
  const stream = webStreamOf([filler(65_537)], { pending: true });

  expect(await readBoundedWebStream(stream, 65_536, 60_000)).toEqual({
    ok: false,
    reason: "overflow",
  });
});

test("bounded web stream accepts a multi-chunk stream that sums to exactly the limit", async () => {
  const chunks = Array.from({ length: 128 }, () => filler(512));

  const result = await readBoundedWebStream(webStreamOf(chunks), 65_536, 250);
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(Buffer.byteLength(result.input, "utf8")).toBe(65_536);
  }
});

test("bounded web stream overflows a multi-chunk stream that exceeds the limit by one byte", async () => {
  const chunks = [...Array.from({ length: 128 }, () => filler(512)), filler(1)];

  expect(await readBoundedWebStream(webStreamOf(chunks), 65_536, 250)).toEqual({
    ok: false,
    reason: "overflow",
  });
});

test("bounded web stream stops at its deadline while a below-limit writer remains open", async () => {
  const stream = webStreamOf([filler(10)], { pending: true });

  expect(await readBoundedWebStream(stream, 65_536, 20)).toEqual({ ok: false, reason: "timeout" });
});

test("bounded web stream reports source errors", async () => {
  expect(await readBoundedWebStream(webStreamOf([], { failAfter: 0 }), 65_536, 250)).toEqual({
    ok: false,
    reason: "error",
  });
});

test("bounded web stream reports an unavailable source", async () => {
  expect(await readBoundedWebStream(undefined, 65_536, 250)).toEqual({
    ok: false,
    reason: "unavailable",
  });
  expect(await readBoundedWebStream(null, 65_536, 250)).toEqual({
    ok: false,
    reason: "unavailable",
  });
});

test.serial("bounded web stream clears its deadline after a completed read", async () => {
  const originalClearTimeout = globalThis.clearTimeout;
  let clearedDeadlines = 0;
  globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
    clearedDeadlines++;
    originalClearTimeout(handle);
  }) as typeof clearTimeout;

  try {
    const result = await readBoundedWebStream(webStreamOf([filler(8)]), 65_536, 60_000);
    expect(result.ok).toBe(true);
    expect(clearedDeadlines).toBe(1);
  } finally {
    globalThis.clearTimeout = originalClearTimeout;
  }
});

const abandoned = async (limit: number, timeoutMs: number): Promise<boolean> => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(filler(64));
    },
    cancel() {
      cancelled = true;
    },
  });
  await readBoundedWebStream(stream, limit, timeoutMs);
  // Cancellation is delivered through the stream's own queue, not synchronously.
  await Bun.sleep(1);
  return cancelled;
};

test("bounded web stream releases a source it gave up on", async () => {
  // Overflow and timeout both abandon a stream that is still producing. Whoever is on the other
  // end has to be told, or the descriptor stays open behind a read nobody is waiting for.
  expect(await abandoned(8, 60_000), "overflow left the source uncancelled").toBe(true);
  expect(await abandoned(65_536, 5), "timeout left the source uncancelled").toBe(true);
});

/**
 * A source the writer holds open: it delivers what `write` is given and never ends, the way a
 * host that writes its whole payload and keeps stdin open looks to a bounded read. `released`
 * reports whether the read let go of it - listeners removed and paused, or the reader cancelled.
 */
interface OpenSource {
  read(timeoutMs: number): Promise<BoundedStdinResult>;
  write(text: string): void;
  released(): Promise<boolean>;
}

const openSources: ReadonlyArray<readonly [string, () => OpenSource]> = [
  [
    "Node",
    () => {
      const stream = new PassThrough();
      return {
        read: (timeoutMs) => new BunRuntimeAdapter().readBoundedStdin(stream, 65_536, timeoutMs),
        write: (text) => void stream.write(text),
        released: async () =>
          stream.listenerCount("data") === 0 &&
          stream.listenerCount("end") === 0 &&
          stream.listenerCount("error") === 0 &&
          stream.isPaused(),
      };
    },
  ],
  [
    "web",
    () => {
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        start(opened) {
          controller = opened;
        },
        cancel() {
          cancelled = true;
        },
      });
      return {
        read: (timeoutMs) => readBoundedWebStream(stream, 65_536, timeoutMs),
        write: (text) => controller?.enqueue(new Uint8Array(Buffer.from(text, "utf8"))),
        released: async () => {
          // Cancellation is delivered through the stream's own queue, not synchronously.
          await Bun.sleep(1);
          return cancelled;
        },
      };
    },
  ],
];

for (const [name, open] of openSources) {
  test(`${name} bounded stdin accepts a complete object without waiting for EOF`, async () => {
    const payload = JSON.stringify({ model: { display_name: "Early" }, cwd: "/tmp/é" });
    const source = open();
    const started = performance.now();
    const read = source.read(2000);
    source.write(payload);

    expect(await read).toEqual({ ok: true, input: payload });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(await source.released()).toBe(true);
  });

  test(`${name} bounded stdin keeps reading past a nested object's closing brace`, async () => {
    const source = open();
    let settled = false;
    const read = source.read(2000);
    void read.then(() => (settled = true));

    source.write('{"model":{"display_name":"Split"}');
    await Bun.sleep(20);
    expect(settled).toBe(false);

    source.write(',"cwd":"/tmp"}');
    expect(await read).toEqual({
      ok: true,
      input: '{"model":{"display_name":"Split"},"cwd":"/tmp"}',
    });
  });

  for (const [trailer, label] of [
    [" ", "a space"],
    ["\t", "a tab"],
    ["\r\n", "a CRLF line ending"],
  ] as const) {
    test(`${name} bounded stdin accepts a complete object followed by ${label}`, async () => {
      const source = open();
      const read = source.read(2000);
      source.write(`{"a":1}${trailer}`);

      expect(await read).toEqual({ ok: true, input: `{"a":1}${trailer}` });
    });
  }

  for (const chunks of [
    ['{"a":1', "}"],
    ['{"a":', " ", "1}"],
  ]) {
    test(`${name} bounded stdin accepts an object that arrives as ${JSON.stringify(chunks)}`, async () => {
      const source = open();
      const read = source.read(2000);
      for (const chunk of chunks) {
        source.write(chunk);
        // Each write has to land as its own chunk, not be coalesced with the next one.
        await Bun.sleep(5);
      }

      expect(await read).toEqual({ ok: true, input: chunks.join("") });
    });
  }

  test(`${name} bounded stdin still needs EOF for a complete value that is not an object`, async () => {
    for (const value of ["[1]", "42"]) {
      const source = open();
      const read = source.read(20);
      source.write(value);

      expect(await read).toEqual({ ok: false, reason: "timeout" });
    }
  });
}

test("bounded stdin retains the parsed JSON object off-band without altering result shape", async () => {
  const source = new PassThrough();
  const read = readBoundedStream(source, 65_536, 2000);
  source.write('{"model":{"id":"opus"}}');
  const result = await read;
  expect(result).toEqual({ ok: true, input: '{"model":{"id":"opus"}}' });
  expect(parsedStdinDocument(result)).toEqual({ model: { id: "opus" } });
});

test("bounded stdin reports an unavailable source", async () => {
  expect(await new BunRuntimeAdapter().readBoundedStdin(null as any, 65_536, 250)).toEqual({
    ok: false,
    reason: "unavailable",
  });
});
