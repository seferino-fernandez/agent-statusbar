import { describe, expect, test } from "bun:test";
import { READINGS } from "../../src/readings/registry";
import { memoizeReadingStore } from "../../src/readings/store";
import {
  FINGERPRINT_BYTES,
  scanTranscript,
  TRANSCRIPT_SCAN_BUDGET_BYTES,
  transcriptCursorReading,
} from "../../src/session/transcriptCursor";
import type { TranscriptCursorOptions } from "../../src/session/transcriptCursor";
import { foldTranscriptRecords } from "../../src/session/transcriptInterpreter";
import type {
  TranscriptInterpreter,
  TranscriptReadingIdentity,
} from "../../src/session/transcriptInterpreter";
import { pruneLine, startRecordPruner } from "../../src/session/recordPruner";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { isTranscriptFullyScanned } from "../helpers/readings";

/**
 * The cursor on its own: resumption, truncation, rewrites and the byte budget, over neutral JSONL
 * folded by a toy interpreter. No record here is any provider's.
 */

const TRANSCRIPT = "/tmp/cursor/records.jsonl";
const CACHE_DIR = "/tmp/cursor/cache";

/** What the toy folds: a running total of every record's `n`, and what it heard besides. */
interface Tally {
  total: number;
  records: number;
  /** Boundaries the cursor passed with no record to hand over. */
  gaps: number;
  /** Scans whose `beforePublish` ran on this state's lineage: persisted, so it survives resumes. */
  settledScans: number;
  /** Scans whose `finalize` ran on this state: written after the publish, so never persisted. */
  finalizedScans: number;
}

/**
 * A toy interpreter under the one cursor reading the store declares, at a version of its own so
 * it can never resume from another interpreter's entry.
 */
function tallyInterpreter(
  options: {
    version?: number;
    revive?: (raw: unknown) => Tally | null;
    /** Receives every non-null record `apply` is handed, as it was handed. */
    applied?: Array<string>;
  } = {},
): TranscriptInterpreter<Tally, Tally> {
  const { name, ownerTtlMs } = READINGS.transcriptScan;
  return {
    reading: { name, ownerTtlMs, version: options.version ?? 1000 },
    initial: () => ({
      total: 0,
      records: 0,
      gaps: 0,
      settledScans: 0,
      finalizedScans: 0,
    }),
    apply(state, record) {
      if (record === null) {
        state.gaps += 1;
        return;
      }
      options.applied?.push(record);
      const value: unknown = JSON.parse(record);
      const n = (value as { n?: unknown }).n;
      if (typeof n !== "number") {
        return;
      }
      state.total += n;
      state.records += 1;
    },
    beforePublish(state) {
      state.settledScans += 1;
    },
    serialize: (state) => ({ ...state }),
    revive:
      options.revive ??
      ((raw) => {
        const tally = raw as Partial<Tally>;
        return typeof tally?.total === "number" &&
          typeof tally.records === "number" &&
          typeof tally.gaps === "number" &&
          typeof tally.settledScans === "number" &&
          typeof tally.finalizedScans === "number"
          ? (tally as Tally)
          : null;
      }),
    finalize(state) {
      state.finalizedScans += 1;
      return { ...state };
    },
  };
}

/** Records every transcript read, in order. */
class ObservingRuntime extends MockPlatformRuntime {
  readonly reads: Array<{ start: number; length: number }> = [];

  constructor() {
    super({ env: { AGENT_STATUSBAR_CACHE_DIR: CACHE_DIR } });
  }

  override readFileRangeBytes(filePath: string, start: number, length: number): Uint8Array {
    if (filePath === TRANSCRIPT) {
      this.reads.push({ start, length });
    }
    return super.readFileRangeBytes(filePath, start, length);
  }

  requested(): number {
    return this.reads.reduce((sum, read) => sum + read.length, 0);
  }

  resetReads(): void {
    this.reads.length = 0;
  }
}

/** One render's options: its own clock read and its own store, as the registry hands them out. */
function renderOptions(runtime: MockPlatformRuntime): TranscriptCursorOptions {
  const now = runtime.now();
  return { runtime, now, readingStore: memoizeReadingStore(runtime, now) };
}

function scan(
  runtime: MockPlatformRuntime,
  interpreter: TranscriptInterpreter<Tally, Tally> = tallyInterpreter(),
) {
  const result = scanTranscript(interpreter, TRANSCRIPT, renderOptions(runtime));
  if (!result) {
    throw new Error("expected a transcript to scan");
  }
  return result;
}

const record = (n: number, padding = 0) =>
  JSON.stringify(padding > 0 ? { n, pad: "x".repeat(padding) } : { n });
const jsonl = (records: Array<string>) => records.map((line) => `${line}\n`).join("");

function bytesOf(runtime: MockPlatformRuntime): number {
  return Buffer.byteLength(runtime.readFileSync(TRANSCRIPT));
}

/** Scan until the persisted cursor has reached the end of the file. */
function scanToEnd(
  runtime: MockPlatformRuntime,
  interpreter: TranscriptInterpreter<Tally, Tally> = tallyInterpreter(),
  reading: TranscriptReadingIdentity = interpreter.reading,
) {
  for (let render = 0; render < 64; render++) {
    const result = scan(runtime, interpreter);
    if (isTranscriptFullyScanned(TRANSCRIPT, bytesOf(runtime), runtime, reading)) {
      return result;
    }
  }
  throw new Error("the transcript never converged");
}

/** What one uninterrupted fold of the whole file reads, for comparison with a resumed scan. */
function foldedWhole(records: Array<string>): Pick<Tally, "total" | "records" | "gaps"> {
  const {
    total,
    records: count,
    gaps,
  } = foldTranscriptRecords(tallyInterpreter(), records, new Date(0));
  return { total, records: count, gaps };
}

describe("a transcript cursor over neutral JSONL", () => {
  test("a resumed scan reads only the fingerprint windows and the appended bytes", () => {
    const runtime = new ObservingRuntime();
    const first = [record(1), record(2), record(3)];
    const second = [record(10), record(20)];
    runtime.writeFileSync(TRANSCRIPT, jsonl(first));
    const warm = scan(runtime);
    expect(warm).toMatchObject({ caughtUp: true, reading: { total: 6, records: 3 } });

    const consumed = bytesOf(runtime);
    runtime.writeFileSync(TRANSCRIPT, jsonl([...first, ...second]));
    runtime.resetReads();
    const resumed = scan(runtime);

    const windows = Math.min(consumed, FINGERPRINT_BYTES) * 2;
    expect(runtime.requested()).toBe(windows + Buffer.byteLength(jsonl(second)));
    expect(runtime.reads.at(-1)).toEqual({
      start: consumed,
      length: Buffer.byteLength(jsonl(second)),
    });
    expect(resumed.caughtUp).toBe(true);
    expect(resumed.reading).toMatchObject(foldedWhole([...first, ...second]));
  });

  test("a truncated file is rescanned from byte zero", () => {
    const runtime = new ObservingRuntime();
    runtime.writeFileSync(TRANSCRIPT, jsonl([record(1), record(2), record(3)]));
    scan(runtime);

    runtime.writeFileSync(TRANSCRIPT, jsonl([record(5)]));
    runtime.resetReads();
    const rescanned = scan(runtime);

    // The shrink is caught from the stat alone: nothing is hashed, the one read starts at zero.
    expect(runtime.reads).toEqual([{ start: 0, length: bytesOf(runtime) }]);
    expect(rescanned.reading).toMatchObject({ total: 5, records: 1 });
  });

  test("a same-size rewrite with size and mtime unchanged is rescanned rather than resumed", () => {
    const runtime = new ObservingRuntime();
    runtime.setNow(new Date(Date.UTC(2026, 0, 1)));
    runtime.writeFileSync(TRANSCRIPT, jsonl([record(1), record(2)]));
    expect(scan(runtime).reading.total).toBe(3);

    runtime.writeFileSync(TRANSCRIPT, jsonl([record(7), record(2)]));

    expect(scan(runtime).reading).toMatchObject({ total: 9, records: 2 });
  });

  test("a rewrite of consumed bytes behind an append is rescanned rather than resumed", () => {
    const runtime = new ObservingRuntime();
    runtime.writeFileSync(TRANSCRIPT, jsonl([record(1), record(2)]));
    scan(runtime);

    runtime.writeFileSync(TRANSCRIPT, jsonl([record(4), record(2), record(8)]));

    expect(scan(runtime).reading).toMatchObject({ total: 14, records: 3 });
  });

  test("a same-size rewrite past the head window, inside the consumed tail, is rescanned rather than resumed", () => {
    const runtime = new ObservingRuntime();
    const before = [record(1, 200), record(2, 200), record(3, 200), record(4, 200)];
    runtime.writeFileSync(TRANSCRIPT, jsonl(before));
    expect(scan(runtime).reading.total).toBe(10);

    const after = [...before.slice(0, -1), record(9, 200)];
    const rewrittenAt = Buffer.byteLength(jsonl(before.slice(0, -1)));
    const size = bytesOf(runtime);
    runtime.writeFileSync(TRANSCRIPT, jsonl(after));
    // Only the last record changed: every head byte is the same, the size is the same, and the
    // changed bytes lie inside the tail window, so only the tail fingerprint can see it.
    expect(bytesOf(runtime)).toBe(size);
    expect(rewrittenAt).toBeGreaterThanOrEqual(FINGERPRINT_BYTES);
    expect(rewrittenAt).toBeGreaterThanOrEqual(size - FINGERPRINT_BYTES);

    expect(scan(runtime).reading).toMatchObject({ total: 15, records: 4 });
  });

  test("each call spends at most one budget, fingerprints included, and is caught up only at the end", () => {
    const records = Array.from({ length: 24 }, (_, index) => record(index + 1, 9000));
    const runtime = new ObservingRuntime();
    runtime.writeFileSync(TRANSCRIPT, jsonl(records));
    expect(bytesOf(runtime)).toBeGreaterThan(3 * TRANSCRIPT_SCAN_BUDGET_BYTES);

    let result = scan(runtime);
    let calls = 1;
    for (; !result.caughtUp && calls < 64; calls++) {
      expect(runtime.requested()).toBeLessThanOrEqual(TRANSCRIPT_SCAN_BUDGET_BYTES);
      expect(isTranscriptFullyScanned(TRANSCRIPT, bytesOf(runtime), runtime)).toBe(false);
      runtime.resetReads();
      result = scan(runtime);
    }

    expect(runtime.requested()).toBeLessThanOrEqual(TRANSCRIPT_SCAN_BUDGET_BYTES);
    expect(calls).toBeGreaterThan(3);
    expect(result.caughtUp).toBe(true);
    expect(result.reading).toMatchObject(foldedWhole(records));
  });

  test("an oversized line that is not JSON is discarded, its newline is a gap, and the next record is read", () => {
    const runtime = new ObservingRuntime();
    const oversized = "y".repeat(TRANSCRIPT_SCAN_BUDGET_BYTES + 4096);
    runtime.writeFileSync(TRANSCRIPT, oversized);

    // Parked inside the record at the end of the file: every byte is accounted for, but the
    // record is still open, so the scan is not caught up.
    let parked = scan(runtime);
    for (let render = 0; render < 8; render++) {
      parked = scan(runtime);
    }
    expect(isTranscriptFullyScanned(TRANSCRIPT, bytesOf(runtime), runtime)).toBe(true);
    expect(parked.caughtUp).toBe(false);

    runtime.writeFileSync(TRANSCRIPT, `${oversized}\n${record(5)}\n`);
    const after = scanToEnd(runtime);
    expect(after.caughtUp).toBe(true);
    expect(after.reading).toMatchObject({ total: 5, records: 1, gaps: 1 });
  });

  test("a record one byte over the budget, completed behind a retained prefix, reaches apply pruned", () => {
    const runtime = new ObservingRuntime();
    const applied: Array<string> = [];
    const interpreter = tallyInterpreter({ applied });
    const prefix = '{"n":7,"pad":"';
    const line = `${prefix}${"x".repeat(TRANSCRIPT_SCAN_BUDGET_BYTES + 1 - prefix.length - 2)}"}`;
    expect(Buffer.byteLength(line)).toBe(TRANSCRIPT_SCAN_BUDGET_BYTES + 1);

    // Retain a prefix longer than both fingerprint windows, so the resumed scan has budget left to
    // request the full chunk cap: exactly the bytes that prove the record oversized, and not its
    // newline.
    const retained = 10_000;
    expect(retained).toBeGreaterThan(2 * FINGERPRINT_BYTES);
    runtime.writeFileSync(TRANSCRIPT, line.slice(0, retained));
    scan(runtime, interpreter);

    runtime.writeFileSync(TRANSCRIPT, `${line}\n`);
    const after = scanToEnd(runtime, interpreter);

    for (const handed of applied) {
      expect(Buffer.byteLength(handed)).toBeLessThanOrEqual(TRANSCRIPT_SCAN_BUDGET_BYTES);
    }
    expect(after.caughtUp).toBe(true);
    expect(after.reading).toMatchObject({ total: 7, records: 1 });
  });

  test("a blank line reaches the interpreter as a gap, not as a record", () => {
    const runtime = new ObservingRuntime();
    runtime.writeFileSync(TRANSCRIPT, `${record(1)}\n  \n${record(2)}\n`);

    expect(scan(runtime).reading).toMatchObject({ total: 3, records: 2, gaps: 1 });
  });

  test("a half-written trailing record is not handed over until its newline lands", () => {
    const runtime = new ObservingRuntime();
    const complete = `${record(1)}\n`;
    const second = record(2);
    runtime.writeFileSync(TRANSCRIPT, complete + second.slice(0, -2));
    expect(scan(runtime)).toMatchObject({ caughtUp: true, reading: { total: 1, records: 1 } });

    runtime.writeFileSync(TRANSCRIPT, `${complete}${second}\n`);
    expect(scan(runtime).reading).toMatchObject({ total: 3, records: 2 });
  });

  test("beforePublish runs on every scan, and a scan with nothing new publishes nothing", () => {
    const runtime = new ObservingRuntime();
    runtime.writeFileSync(TRANSCRIPT, jsonl([record(1)]));
    expect(scan(runtime).reading).toMatchObject({ total: 1, settledScans: 1 });

    // Nothing new: beforePublish still runs on this scan's state.
    expect(scan(runtime).reading).toMatchObject({ total: 1, settledScans: 2 });

    // The next scan resumes from the first scan's entry, so the unchanged scan wrote none.
    runtime.writeFileSync(TRANSCRIPT, jsonl([record(1), record(2)]));
    expect(scan(runtime).reading).toMatchObject({ total: 3, settledScans: 2 });
  });

  test("what beforePublish writes is resumed; what finalize writes is not", () => {
    const runtime = new ObservingRuntime();
    runtime.writeFileSync(TRANSCRIPT, jsonl([record(1)]));
    scan(runtime);
    runtime.writeFileSync(TRANSCRIPT, jsonl([record(1), record(2)]));

    expect(scan(runtime).reading).toMatchObject({ total: 3, settledScans: 2, finalizedScans: 1 });
  });

  test("a state its interpreter cannot revive sends the scan back to byte zero", () => {
    const runtime = new ObservingRuntime();
    const interpreter = tallyInterpreter({ revive: () => null });
    runtime.writeFileSync(TRANSCRIPT, jsonl([record(1), record(2)]));
    scan(runtime, interpreter);
    runtime.writeFileSync(TRANSCRIPT, jsonl([record(1), record(2), record(4)]));
    runtime.resetReads();

    const rescanned = scan(runtime, interpreter);

    expect(runtime.reads.at(-1)).toEqual({ start: 0, length: bytesOf(runtime) });
    expect(rescanned.reading).toMatchObject({ total: 7, records: 3, settledScans: 1 });
  });

  test("each interpreter resumes only from an entry written under its own reading version", () => {
    const runtime = new ObservingRuntime();
    runtime.writeFileSync(TRANSCRIPT, jsonl([record(1)]));
    scan(runtime, tallyInterpreter({ version: 1000 }));
    runtime.writeFileSync(TRANSCRIPT, jsonl([record(1), record(2)]));
    runtime.resetReads();

    const other = scan(runtime, tallyInterpreter({ version: 1001 }));

    // A miss: no fingerprint is spent, and the one read starts at byte zero.
    expect(runtime.reads).toEqual([{ start: 0, length: bytesOf(runtime) }]);
    expect(other.reading).toMatchObject({ total: 3, settledScans: 1 });
  });

  test.each([
    ["no transcript path", (_runtime: MockPlatformRuntime): string | undefined => undefined],
    ["a missing transcript", () => "/tmp/cursor/missing.jsonl"],
    [
      "a transcript path that is a directory",
      (runtime: MockPlatformRuntime) => {
        runtime.mkdirSync("/tmp/cursor/dir.jsonl", { recursive: true });
        return "/tmp/cursor/dir.jsonl";
      },
    ],
  ])("%s is nothing to scan, and builds no store", (_label, transcriptAt) => {
    const runtime = new ObservingRuntime();
    const transcriptPath = transcriptAt(runtime);

    expect(
      scanTranscript(tallyInterpreter(), transcriptPath, {
        runtime,
        now: runtime.now(),
        readingStore: () => {
          throw new Error("a scan with nothing to read built a store");
        },
      }),
    ).toBeNull();
  });
});

/**
 * A valid record of about 200 KB, and the points past its oversize proof where a growing file
 * may end: each a place the pruner must carry across calls.
 */
function streamingFixture() {
  const line = [
    `{"n":3,"head":"${"h".repeat(70_000)}",`,
    `"copied":"a\\nb\\u00e9c\u00e9d",`,
    `"cut":"${"c".repeat(3000)}\\"${"c".repeat(2000)}",`,
    `"tail":"${"t".repeat(125_000)}"}`,
  ].join("");
  const bytes = Buffer.from(line);
  const escapedQuote = bytes.indexOf('\\"');
  const splits = {
    "just after a backslash": bytes.indexOf("a\\n") + 2,
    "inside \\u00e9": bytes.indexOf("\\u00e9") + 3,
    "inside a multi-byte code point": bytes.indexOf("\u00e9") + 1,
    "inside a cut string": bytes.indexOf('"cut":"') + 2000,
    "just before an escaped quote in a cut string": escapedQuote,
    "just after the backslash of an escaped quote in a cut string": escapedQuote + 1,
  };
  return { line, splits };
}

/** The lines a freezing record's `toolUseResult` carries: flat strings under 100 bytes each. */
const FROZEN_LINES = Array.from({ length: 1500 }, (_, index) => `line ${index} ${"z".repeat(60)}`);

/**
 * A record that freezes even with every string cut: a 5,000-byte leading string, a small message
 * with `t1`'s result, a timestamp, and `toolUseResult.lines`.
 */
const freezingLine = JSON.stringify({
  lead: "l".repeat(5000),
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
  timestamp: "2026-01-01T00:00:02.000Z",
  toolUseResult: { lines: FROZEN_LINES },
});

/** The first prefix length of `line` after which a pruner fed it is frozen. */
function freezePoint(line: string): number {
  const bytes = Buffer.from(line);
  const pruner = startRecordPruner(TRANSCRIPT_SCAN_BUDGET_BYTES);
  for (let length = 1; length <= bytes.length; length++) {
    pruner.feed(bytes.subarray(length - 1, length));
    if (pruner.skip === "rest") {
      return length;
    }
  }
  throw new Error("the line never froze");
}

/** Scan until caught up, each call within the budget; how many calls it took, and the last. */
function scanUntilCaughtUp(
  runtime: ObservingRuntime,
  interpreter: TranscriptInterpreter<Tally, Tally>,
  beforeNewline: () => boolean,
) {
  for (let scans = 1; scans <= 64; scans++) {
    runtime.resetReads();
    const result = scan(runtime, interpreter);
    expect(runtime.requested()).toBeLessThanOrEqual(TRANSCRIPT_SCAN_BUDGET_BYTES);
    if (beforeNewline()) {
      expect(result.caughtUp).toBe(false);
    }
    if (result.caughtUp) {
      return { scans, result };
    }
  }
  throw new Error("the transcript never caught up");
}

/** The cursor's persisted entry for {@link TRANSCRIPT}, unwrapped from the store's envelope. */
function persistedEntry(runtime: MockPlatformRuntime, reading: TranscriptReadingIdentity) {
  const entryPath = memoizeReadingStore(runtime, runtime.now())().entryPath(
    transcriptCursorReading(reading, TRANSCRIPT),
    undefined,
  );
  return JSON.parse(runtime.readFileSync(entryPath!)).value as { mode: string; offset: number };
}

describe("a record over the budget, streamed through the pruner", () => {
  test("takes several scans, is not caught up before its newline, and reaches apply once, pruned", () => {
    const runtime = new ObservingRuntime();
    const applied: Array<string> = [];
    const interpreter = tallyInterpreter({ applied });
    const { line } = streamingFixture();
    expect(Buffer.byteLength(line)).toBeGreaterThan(3 * TRANSCRIPT_SCAN_BUDGET_BYTES);
    runtime.writeFileSync(TRANSCRIPT, `${line}\n${record(5)}\n`);

    const { scans, result } = scanUntilCaughtUp(runtime, interpreter, () => applied.length === 0);

    expect(scans).toBeGreaterThanOrEqual(3);
    expect(applied).toEqual([pruneLine(line, TRANSCRIPT_SCAN_BUDGET_BYTES)!, record(5)]);
    expect(result.reading).toMatchObject({ total: 8, records: 2, gaps: 0 });
  });

  test.each([
    ["a pruned record", streamingFixture],
    [
      "a frozen record",
      () => ({
        line: freezingLine,
        splits: {
          "just before the freeze point": freezePoint(freezingLine) - 1,
          "at the freeze point": freezePoint(freezingLine),
        },
      }),
    ],
  ])("%s appended in pieces ending at each split point hands over the same bytes", (_, build) => {
    const fixture = build();
    const runtime = new ObservingRuntime();
    const applied: Array<string> = [];
    const interpreter = tallyInterpreter({ applied });
    const bytes = Buffer.from(fixture.line);
    const size = () => runtime.statSync(TRANSCRIPT)!.size;

    for (const split of Object.values(fixture.splits).sort((left, right) => left - right)) {
      expect(split).toBeGreaterThan(TRANSCRIPT_SCAN_BUDGET_BYTES);
      runtime.writeFileBytesSync(TRANSCRIPT, bytes.subarray(0, split));
      for (let render = 0; render < 64; render++) {
        const result = scan(runtime, interpreter);
        expect(result.caughtUp).toBe(false);
        if (isTranscriptFullyScanned(TRANSCRIPT, size(), runtime, interpreter.reading)) {
          break;
        }
      }
      // Parked at the split inside the record: every piece really was a separate scan's end.
      expect(persistedEntry(runtime, interpreter.reading)).toMatchObject({
        mode: "pruning",
        offset: split,
      });
    }

    runtime.writeFileSync(TRANSCRIPT, `${fixture.line}\n${record(5)}\n`);
    scanToEnd(runtime, interpreter);
    expect(applied).toEqual([pruneLine(fixture.line, TRANSCRIPT_SCAN_BUDGET_BYTES)!, record(5)]);
  });

  test("a record that stays over the budget once pruned is frozen, never discarded", () => {
    const runtime = new ObservingRuntime();
    const applied: Array<string> = [];
    const interpreter = tallyInterpreter({ applied });
    runtime.writeFileSync(TRANSCRIPT, `${freezingLine}\n${record(5)}\n`);

    scanToEnd(runtime, interpreter);

    expect(applied).toHaveLength(2);
    const handed = applied[0]!;
    expect(Buffer.byteLength(handed)).toBeLessThanOrEqual(TRANSCRIPT_SCAN_BUDGET_BYTES);
    const { toolUseResult, timestamp } = JSON.parse(handed) as {
      toolUseResult: { lines: Array<string> };
      timestamp: string;
    };
    expect(timestamp).toBe("2026-01-01T00:00:02.000Z");
    // A non-empty prefix of whole elements: the element the cap fell in is dropped, not cut.
    expect(toolUseResult.lines.length).toBeGreaterThan(0);
    expect(toolUseResult.lines.length).toBeLessThan(FROZEN_LINES.length);
    expect(toolUseResult.lines).toEqual(FROZEN_LINES.slice(0, toolUseResult.lines.length));
  });

  test("a record nested deeper than 64 is handed over frozen at depth 64", () => {
    const runtime = new ObservingRuntime();
    const applied: Array<string> = [];
    const interpreter = tallyInterpreter({ applied });
    /** A record that is either the innermost `{ n }` or one more `{ d }` around another. */
    type Nested = { n: number } | { d: Nested };
    let nested: Nested = { n: 1 };
    for (let level = 0; level < 69; level++) {
      nested = { d: nested };
    }
    const line = JSON.stringify({ pad: "p".repeat(TRANSCRIPT_SCAN_BUDGET_BYTES), d: nested });
    expect(Buffer.byteLength(line)).toBeGreaterThan(TRANSCRIPT_SCAN_BUDGET_BYTES);
    runtime.writeFileSync(TRANSCRIPT, `${line}\n`);

    scanToEnd(runtime, interpreter);

    expect(applied).toHaveLength(1);
    expect(applied).toEqual([pruneLine(line, TRANSCRIPT_SCAN_BUDGET_BYTES)!]);
    let depth = 0;
    let value: unknown = JSON.parse(applied[0]!);
    for (; typeof value === "object" && value !== null; depth++) {
      value = (value as { d?: unknown }).d;
    }
    expect(depth).toBe(64);
  });
});
