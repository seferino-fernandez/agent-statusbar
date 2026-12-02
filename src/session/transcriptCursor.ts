/**
 * A resumable, bounded reader of an append-only JSONL transcript, driving a record interpreter.
 *
 * Session transcripts are append-only JSONL that reach several megabytes in a long session, and a
 * statusline renders on every agent turn, so re-reading the whole file each time is the dominant
 * cost in the render path. Rather than caching the parsed *result* keyed by `(mtime, size)`
 * (which any append invalidates, so during an active session it never hits), the cursor persists
 * the interpreter's accumulated state plus the byte offset it reached, and a resumed scan reads
 * only what was appended.
 *
 * What a record *means* is not this module's business: a {@link TranscriptInterpreter} folds each
 * record into a state of its own (`transcriptInterpreter.ts`). This module imports nothing from
 * any provider.
 *
 * Two decisions make resumption safe, and both live here rather than behind a seam, because
 * neither is meaningful to anyone but the scan that makes them:
 *
 *   1. *Is the cached scan still a prefix of this file?* Correctness rests on detecting when
 *      the file is not a pure append of what we already read: shrinking since the cached stat
 *      means truncation or replacement; an mtime change without growth means a same-size
 *      rewrite; changed head or consumed-tail fingerprints mean an in-place rewrite. Any of
 *      those discards the cache and rescans from zero. `decodeCursorEntry` decides whether an
 *      entry is even the shape we wrote; `resumeCursor` decides whether the file still matches
 *      it. Splitting those across modules would let "is this cache valid?" be answered in two
 *      places.
 *
 *   2. *How many bytes may one scan spend?* `TRANSCRIPT_SCAN_BUDGET_BYTES` is a per-call
 *      aggregate over an untrusted, unbounded file, fingerprint windows included, so it can
 *      only be enforced by something that sees every read. `budgetedTranscriptReader` is that
 *      something: it owns the balance and serves both the record chunk and both fingerprint
 *      windows, so no caller can spend around it. The same number bounds the largest legal
 *      record, and therefore the largest partial record an entry may carry across calls.
 *
 * The entry's `mode` says what its offset is. In `"record"` mode the offset sits just past a
 * newline, with an optional bounded partial record holding raw bytes scanned after it. A record
 * proven larger than the budget is streamed instead: in `"pruning"` mode a {@link RecordPruner}
 * (`recordPruner.ts`) carries it across calls as a skeleton of at most one budget, and hands it
 * to the interpreter as one complete record at its newline; a line the pruner rejects as not JSON
 * is skipped in `"discard"` mode. In both, the offset is the real file position *inside* the
 * record, and the explicit mode is what makes it safe to resume from. Skeleton bytes are never
 * file bytes, so no file position ever counts them.
 */

import path from "node:path";
import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import type { CursorReading, CursorReadingDefinition, ReadingStore } from "../readings/registry";
import { resumeRecordPruner, startRecordPruner } from "./recordPruner";
import type { PrunerSkip, RecordPruner } from "./recordPruner";
import type { TranscriptInterpreter, TranscriptReadingIdentity } from "./transcriptInterpreter";

/** Bytes of the file head hashed to detect in-place rewrites. */
export const FINGERPRINT_BYTES = 512;

/**
 * Per-call transcript scan budget, in bytes. Bounds how much of an untrusted, unbounded
 * transcript a single scan reads in aggregate, and therefore how large a legal cached partial
 * record can be, and how large a pruned record may be handed over.
 */
export const TRANSCRIPT_SCAN_BUDGET_BYTES = 64 * 1024;

/**
 * What the cursor's offset is in the middle of.
 *
 * - `"record"`: nothing; the offset is just past a newline, and a partial record may follow it.
 * - `"pruning"`: a record over the budget, which a {@link RecordPruner} is streaming.
 * - `"discard"`: a line over the budget that is not JSON, skipped to its newline.
 */
type CursorMode = "record" | "pruning" | "discard";

const CURSOR_MODES: ReadonlySet<unknown> = new Set(["record", "pruning", "discard"]);
const PRUNER_SKIPS: ReadonlySet<unknown> = new Set(["none", "string", "escape", "rest"]);

/** The persisted cursor entry: what a resumed scan is allowed to trust. */
interface CursorEntry {
  /** Resolved transcript path this entry describes. */
  transcriptPath: string;
  /** The real file position the scan reached; inside a record only outside `"record"` mode. */
  offset: number;
  mode: CursorMode;
  /**
   * Unfinished record bytes after offset, base64-encoded and capped at 65,536 decoded bytes;
   * non-empty only in `"record"` mode.
   */
  partialRecord: string;
  /**
   * The pruned record so far, base64-encoded and capped at 65,536 decoded bytes; non-empty exactly
   * while pruning. Never file bytes.
   */
  skeleton: string;
  /** The pruner's {@link PrunerSkip}; not `"none"` only while pruning. */
  skip: PrunerSkip;
  /** File size when the entry was written. */
  size: number;
  mtimeMs: number;
  /** Hash of the first FINGERPRINT_BYTES bytes, to catch in-place rewrites. */
  fingerprint: string;
  /** Raw leading fingerprint window, encoded so append-only growth can extend a short head. */
  headBytes: string;
  /** Hash of the last FINGERPRINT_BYTES ending at scanner progress, to catch replacements. */
  tailFingerprint: string;
  /** Raw fingerprint window ending at scanner progress, encoded for incremental tail updates. */
  tailBytes: string;
  /** The interpreter's serialized state; only its `revive` decides whether it is usable. */
  state: unknown;
  /**
   * Never persisted: the pruner {@link decodeCursorEntry} rebuilt from `skeleton` and `skip` in
   * pruning mode, so the lex that validates the skeleton is also the one a resumed scan uses.
   */
  pruner?: RecordPruner;
  /** Never persisted: decoded boundary and partial buffers retained from {@link decodeCursorEntry}. */
  decodedHeadBytes?: Buffer;
  decodedTailBytes?: Buffer;
  decodedPartialRecord?: Buffer;
}

const EMPTY_BUFFER = Buffer.alloc(0);

function fingerprintBytes(bytes: Uint8Array): string {
  // Bun's own hasher over the same bytes with the same algorithm: identical digests, and one
  // fewer reason for `node:crypto` to exist on the render module graph.
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 32);
}

/**
 * Scan progress as a cursor `ReadingDefinition`, one entry per transcript, under the reading name
 * and version the interpreter owns.
 *
 * There is deliberately no `freshness`: an entry's age says nothing about whether the scan may
 * resume from it. That is decided by {@link scanTranscript} against the live file's size, mtime
 * and boundary fingerprints, so every persisted entry the decoder accepts is offered to it.
 *
 * `transcriptPath` is absolute: the scan resolves it against `runtime.cwd()` before opening this
 * reading, so it is both the key and the path an entry must name, compared as given.
 */
export function transcriptCursorReading(
  reading: TranscriptReadingIdentity,
  transcriptPath: string,
): CursorReadingDefinition<CursorEntry, void> {
  return {
    name: reading.name,
    ownerTtlMs: reading.ownerTtlMs,
    version: reading.version,
    key: () => transcriptPath,
    decode: (raw) => decodeCursorEntry(raw, transcriptPath),
  };
}

function hasValidCursorIdentity(
  parsed: CursorEntry,
  transcriptPath: string,
  scannedOffset: number,
): boolean {
  return (
    // subsumed by the transcriptPath clause: `null.transcriptPath` throws into the catch
    // below, and on any other falsy JSON value it reads `undefined`, never a resolved path.
    Boolean(parsed) &&
    parsed.transcriptPath === transcriptPath &&
    typeof parsed.offset === "number" &&
    parsed.offset >= 0 &&
    CURSOR_MODES.has(parsed.mode) &&
    typeof parsed.size === "number" &&
    parsed.size >= scannedOffset &&
    // subsumed by the Number.isFinite clause below, which does not coerce: no non-number
    // mtime is finite.
    typeof parsed.mtimeMs === "number" &&
    Number.isFinite(parsed.mtimeMs) &&
    // subsumed by the interpreter's `revive`, which returns null for a payload that is not the
    // shape its `serialize` wrote (and `serialize` always writes an object), leaving the scan
    // with no state to resume from.
    Boolean(parsed.state)
  );
}

function hasValidPrunerBuffers(
  parsed: CursorEntry,
  partialRecord: Buffer,
  skeleton: Buffer,
): boolean {
  return (
    typeof parsed.partialRecord === "string" &&
    partialRecord.byteLength <= TRANSCRIPT_SCAN_BUDGET_BYTES &&
    (parsed.mode === "record" || partialRecord.byteLength === 0) &&
    typeof parsed.skeleton === "string" &&
    skeleton.byteLength <= TRANSCRIPT_SCAN_BUDGET_BYTES &&
    (parsed.mode === "pruning") === (skeleton.byteLength !== 0) &&
    PRUNER_SKIPS.has(parsed.skip) &&
    (parsed.mode === "pruning" || parsed.skip === "none")
  );
}

function hasValidFingerprints(
  parsed: CursorEntry,
  headBytes: Buffer,
  tailBytes: Buffer,
  scannedOffset: number,
): boolean {
  return (
    // subsumed by the fingerprint comparison below: its left side is always the 32-char hex
    // string `fingerprintBytes` returns, which `!==` any non-string.
    typeof parsed.fingerprint === "string" &&
    typeof parsed.headBytes === "string" &&
    // Short files retain their whole head so append-only growth can extend it. This length
    // check is live where the tail's is not, because the head window the scan hashes out of
    // the file is `cached.headBytes.byteLength` long, a length the *entry* supplies.
    headBytes.byteLength === Math.min(parsed.size, FINGERPRINT_BYTES) &&
    // subsumed by the exact-length clause above: `min(size, 512)` never exceeds `size`.
    headBytes.byteLength <= parsed.size &&
    fingerprintBytes(headBytes) === parsed.fingerprint &&
    // subsumed by the tail fingerprint comparison below, as for `fingerprint` above.
    typeof parsed.tailFingerprint === "string" &&
    typeof parsed.tailBytes === "string" &&
    // subsumed by the file-side tail comparison in `resumeCursor`: unlike the head window,
    // whose length is `cached.headBytes.byteLength`, the tail window read out of the file is
    // never sized from `tailBytes`: it is `min(consumedOffset, FINGERPRINT_BYTES)`. A forged
    // short tail therefore cannot narrow what the file is hashed over, so a self-consistent
    // short tail cannot make the two fingerprints agree.
    tailBytes.byteLength === Math.min(scannedOffset, FINGERPRINT_BYTES) &&
    fingerprintBytes(tailBytes) === parsed.tailFingerprint
  );
}

/**
 * Is this file the entry we wrote, in the shape we wrote it?
 *
 * This is only half of "may we resume?": it decides whether the entry is internally coherent
 * and describes this transcript. Whether the *file* is still a pure append of what the entry
 * consumed is decided by {@link resumeCursor}, against the live fingerprints.
 *
 * Every clause of the three checks it runs ({@link hasValidCursorIdentity},
 * {@link hasValidPrunerBuffers}, {@link hasValidFingerprints}) is defence in depth against the
 * clause next to it being weakened later, so seven of them execute on every read without being
 * able to change the outcome while their neighbours stand. Those seven each carry a `subsumed by`
 * note naming the neighbour that already rejects the same payload. They are annotated rather than
 * deleted: deleting them would make their survivors silently load-bearing.
 *
 * The last clause runs only in pruning mode, after every other clause has passed: it re-lexes the
 * skeleton into the pruner a resumed scan continues with ({@link resumeRecordPruner}), so checking
 * the skeleton and rebuilding the pruner cost one pass over at most one budget.
 */
function decodeCursorEntry(raw: unknown, transcriptPath: string): CursorEntry | null {
  try {
    const parsed = raw as CursorEntry;
    const partialRecord = Buffer.from(parsed?.partialRecord ?? "", "base64");
    const skeleton = Buffer.from(parsed?.skeleton ?? "", "base64");
    const headBytes = Buffer.from(parsed?.headBytes ?? "", "base64");
    const tailBytes = Buffer.from(parsed?.tailBytes ?? "", "base64");
    const scannedOffset = (parsed?.offset ?? 0) + partialRecord.byteLength;
    if (
      !hasValidCursorIdentity(parsed, transcriptPath, scannedOffset) ||
      !hasValidPrunerBuffers(parsed, partialRecord, skeleton) ||
      !hasValidFingerprints(parsed, headBytes, tailBytes, scannedOffset)
    ) {
      return null;
    }
    if (parsed.mode !== "pruning") {
      return {
        ...parsed,
        pruner: undefined,
        decodedHeadBytes: headBytes,
        decodedTailBytes: tailBytes,
        decodedPartialRecord: partialRecord,
      };
    }
    const resumed = resumeRecordPruner(skeleton, parsed.skip, TRANSCRIPT_SCAN_BUDGET_BYTES);
    if (!resumed.resumable) {
      return null;
    }
    return {
      ...parsed,
      pruner: resumed.pruner,
      decodedHeadBytes: headBytes,
      decodedTailBytes: tailBytes,
      decodedPartialRecord: partialRecord,
    };
  } catch {
    return null;
  }
}

/**
 * Every transcript byte a single scan reads passes through one of these.
 *
 * {@link TRANSCRIPT_SCAN_BUDGET_BYTES} is a per-call *aggregate* over an untrusted, unbounded
 * file, fingerprint windows included, so it cannot be enforced by whoever reads the records; it
 * has to be enforced by whoever sees every read. This reader holds the balance privately
 * and serves the fingerprint windows itself, so a caller can observe what is left but cannot
 * spend around it. Reads are clipped, never rejected: a scan that runs out of budget returns
 * the bounded prefix it could afford and resumes next render.
 */
interface BudgetedTranscriptReader {
  /** Bytes of this call's budget not yet spent. */
  readonly remaining: number;
  /** Up to `length` bytes from `start`, clipped to the file's end and the remaining budget. */
  read(start: number, length: number): Buffer;
}

function budgetedTranscriptReader(
  runtime: PlatformRuntime,
  resolvedPath: string,
  size: number,
): BudgetedTranscriptReader {
  let remaining = TRANSCRIPT_SCAN_BUDGET_BYTES;

  const read = (start: number, length: number): Buffer => {
    const available = Math.max(0, size - start);
    const boundedLength = Math.min(Math.max(0, length), available, remaining);
    remaining -= boundedLength;
    const bytes =
      boundedLength > 0
        ? runtime.readFileRangeBytes(resolvedPath, start, boundedLength)
        : EMPTY_BUFFER;
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  };

  return {
    get remaining(): number {
      return remaining;
    },
    read,
  };
}

/**
 * Where a scan is: the interpreter's accumulated state, the file position it consumed to, and the
 * boundary windows that let the next scan prove the file is still a pure append of that position.
 *
 * These seven values move together (every phase below reads or advances them, and a
 * {@link CursorEntry} is exactly their serialized form), so they travel as one thing rather
 * than as seven locals threaded through the phases by hand.
 */
interface ScanCursor<State> {
  state: State;
  /** The real file position consumed; inside a record only outside `"record"` mode. */
  offset: number;
  /** Retained leading fingerprint window, extended while the scan is still near the file head. */
  headBytes: Buffer<ArrayBufferLike>;
  /** Retained fingerprint window ending at scanner progress. */
  tailBytes: Buffer<ArrayBufferLike>;
  /** Unfinished record bytes after `offset`, bounded by one scan budget; record mode only. */
  partialRecord: Buffer<ArrayBufferLike>;
  mode: CursorMode;
  /** The oversized record being streamed; set exactly in `"pruning"` mode. */
  pruner: RecordPruner | null;
}

/** A cursor that has consumed nothing: what a scan starts from when no cache may be resumed. */
function freshCursor<State>(interpreter: TranscriptInterpreter<State, unknown>): ScanCursor<State> {
  return {
    state: interpreter.initial(),
    offset: 0,
    headBytes: EMPTY_BUFFER,
    tailBytes: EMPTY_BUFFER,
    partialRecord: EMPTY_BUFFER,
    mode: "record",
    pruner: null,
  };
}

/** The two stat fields that decide whether a cached scan is still a prefix of the live file. */
interface TranscriptStat {
  size: number;
  mtimeMs: number;
}

/** Has this scan reached the end of a file of `size` bytes, with no oversized record still open? */
function isCaughtUp(cursor: ScanCursor<unknown>, size: number): boolean {
  return cursor.offset + cursor.partialRecord.byteLength === size && cursor.mode === "record";
}

/**
 * Could this file be a pure append of what the cached entry consumed?
 *
 * Shrinking since the cached stat means truncation or replacement; an mtime change without growth
 * means a same-size rewrite. Either discards the cache before a single byte is hashed.
 */
function couldBeAppendOf(cached: CursorEntry, stat: TranscriptStat): boolean {
  if (cached.size > stat.size) {
    return false;
  }
  return cached.size < stat.size ? cached.mtimeMs <= stat.mtimeMs : cached.mtimeMs === stat.mtimeMs;
}

/**
 * The cursor a cached entry may be resumed from, or null to rescan from zero.
 *
 * This is the second half of "may we resume?": {@link decodeCursorEntry} has already decided the
 * entry is internally coherent and describes this transcript, and this decides whether the *file*
 * still matches it. Matching boundaries mean the bytes around the consumed range are still the
 * bytes that were scanned; anything else (truncation, rotation, in-place rewrite) forces a rescan.
 *
 * Both fingerprint windows are read before either is compared, deliberately. They are charged to
 * the same per-call budget as the record read, so short-circuiting on the head would leave a
 * different balance behind and change how much transcript one scan observes.
 *
 * In pruning mode the cursor continues with the pruner `decodeCursorEntry` rebuilt when it lexed
 * the skeleton; this trusts that lex and never re-checks the skeleton.
 */
function resumeCursor<State>(
  interpreter: TranscriptInterpreter<State, unknown>,
  cached: CursorEntry | null,
  stat: TranscriptStat,
  reader: BudgetedTranscriptReader,
): ScanCursor<State> | null {
  if (!cached || !couldBeAppendOf(cached, stat)) {
    return null;
  }

  const headBytes = cached.decodedHeadBytes ?? Buffer.from(cached.headBytes, "base64");
  const partialRecord = cached.decodedPartialRecord ?? Buffer.from(cached.partialRecord, "base64");
  const tailBytes = cached.decodedTailBytes ?? Buffer.from(cached.tailBytes, "base64");
  const consumedOffset = cached.offset + partialRecord.byteLength;
  const liveHead = reader.read(0, headBytes.byteLength);
  const tailStart = Math.max(0, consumedOffset - FINGERPRINT_BYTES);
  const liveTail = reader.read(tailStart, consumedOffset - tailStart);
  if (!liveHead.equals(headBytes) || !liveTail.equals(tailBytes)) {
    return null;
  }

  const state = interpreter.revive(cached.state);
  if (!state) {
    return null;
  }
  return {
    state,
    offset: cached.offset,
    headBytes,
    tailBytes,
    partialRecord,
    mode: cached.mode,
    pruner: cached.pruner ?? null,
  };
}

/**
 * The cursor this scan starts from: the persisted one when the file is still a pure append of what
 * it consumed, otherwise a fresh scan from byte zero.
 */
function startingCursor<State>(
  interpreter: TranscriptInterpreter<State, unknown>,
  scanProgress: CursorReading<CursorEntry, void>,
  stat: TranscriptStat,
  reader: BudgetedTranscriptReader,
): ScanCursor<State> {
  const persisted = scanProgress.read();
  const cached = persisted.state === "miss" ? null : persisted.value;
  return resumeCursor(interpreter, cached, stat, reader) ?? freshCursor(interpreter);
}

/** Extend the retained head window while the scan is still reading the file's first bytes. */
function extendHeadWindow(cursor: ScanCursor<unknown>, chunk: Buffer, chunkStart: number): void {
  if (
    cursor.headBytes.byteLength >= FINGERPRINT_BYTES ||
    chunkStart !== cursor.headBytes.byteLength
  ) {
    return;
  }
  const extension = chunk.subarray(
    0,
    Math.min(chunk.byteLength, FINGERPRINT_BYTES - cursor.headBytes.byteLength),
  );
  cursor.headBytes = Buffer.concat([cursor.headBytes, extension]);
}

/** Move the retained tail window forward to end at the scan's new progress. */
function extendTailWindow(cursor: ScanCursor<unknown>, chunk: Buffer): void {
  if (chunk.byteLength === 0) {
    return;
  }
  cursor.tailBytes =
    chunk.byteLength >= FINGERPRINT_BYTES
      ? Buffer.from(chunk.subarray(-FINGERPRINT_BYTES))
      : Buffer.concat([cursor.tailBytes.subarray(-(FINGERPRINT_BYTES - chunk.byteLength)), chunk]);
}

/** One scan's cursor, together with the interpreter folding into it and the render clock. */
interface ScanPass<State> {
  cursor: ScanCursor<State>;
  interpreter: TranscriptInterpreter<State, unknown>;
  now: Date;
}

/**
 * Finish skipping a line an earlier scan proved oversized and the pruner rejected as not JSON.
 *
 * Returns the position in `chunk` where normal record parsing may resume: the end of the chunk
 * when the line still has not ended, which leaves the cursor in discard mode for the next scan.
 * The line's end is a boundary with nothing to hand over, so the interpreter hears `null`.
 */
function skipDiscardedRecord<State>(
  pass: ScanPass<State>,
  chunk: Buffer,
  chunkStart: number,
): number {
  const { cursor } = pass;
  const newline = chunk.indexOf(0x0a);
  if (newline < 0) {
    cursor.offset = chunkStart + chunk.byteLength;
    return chunk.byteLength;
  }
  cursor.offset = chunkStart + newline + 1;
  cursor.mode = "record";
  pass.interpreter.apply(cursor.state, null, pass.now);
  return newline + 1;
}

/**
 * Feed an oversized record's next bytes to its pruner, from `from` in `chunk` up to its newline.
 *
 * At the newline the interpreter hears the pruned record (or `null`, for a line whose top-level
 * value never closed) and the cursor returns to record mode; before it, the cursor advances to the
 * end of the chunk and stays in pruning mode. A rejection switches the line to discard mode, which
 * skips the rest of it in this same chunk. Returns where record parsing may resume in `chunk`.
 */
function feedPrunedRecord<State>(
  pass: ScanPass<State>,
  pruner: RecordPruner,
  chunk: Buffer,
  chunkStart: number,
  from: number,
): number {
  const { cursor } = pass;
  const fed = pruner.feed(chunk, from);
  if (fed.kind === "rejected") {
    cursor.mode = "discard";
    cursor.pruner = null;
    return skipDiscardedRecord(pass, chunk, chunkStart);
  }
  if (fed.kind === "open") {
    cursor.offset = chunkStart + chunk.byteLength;
    return chunk.byteLength;
  }
  cursor.offset = chunkStart + fed.next;
  cursor.mode = "record";
  cursor.pruner = null;
  pass.interpreter.apply(cursor.state, fed.record, pass.now);
  return fed.next;
}

/**
 * Carry a chunk's unterminated tail into the next scan as the start of a record.
 *
 * Unless the retained prefix plus this fragment already proves the record oversized: then a new
 * {@link RecordPruner} is fed the record from its first byte to the end of the chunk, the prefix
 * is dropped, and the cursor advances to the chunk's end in pruning mode, or in discard mode when
 * the pruner has already rejected the line. This is the only place a pruner starts:
 * {@link scanAppendedBytes} never reads past the first byte that proves a record oversized, so a
 * record whose newline is in the window always fits.
 */
function retainTrailingFragment<State>(
  pass: ScanPass<State>,
  fragment: Buffer,
  chunkStart: number,
  chunkLength: number,
): void {
  const { cursor } = pass;
  const recordBytes = cursor.partialRecord.byteLength + fragment.byteLength;
  if (recordBytes <= TRANSCRIPT_SCAN_BUDGET_BYTES) {
    cursor.partialRecord =
      cursor.partialRecord.byteLength === 0
        ? fragment
        : Buffer.concat([cursor.partialRecord, fragment], recordBytes);
    return;
  }
  const pruner = startRecordPruner(TRANSCRIPT_SCAN_BUDGET_BYTES);
  const rejected =
    pruner.feed(cursor.partialRecord).kind === "rejected" ||
    pruner.feed(fragment).kind === "rejected";
  cursor.partialRecord = Buffer.alloc(0);
  cursor.offset = chunkStart + chunkLength;
  cursor.mode = rejected ? "discard" : "pruning";
  cursor.pruner = rejected ? null : pruner;
}

/** Hand one newline-terminated record to the interpreter. */
function consumeCompleteRecord<State>(pass: ScanPass<State>, fragment: Buffer): void {
  const { cursor, interpreter } = pass;
  const recordBytes = cursor.partialRecord.byteLength + fragment.byteLength;
  const record =
    cursor.partialRecord.byteLength === 0
      ? fragment
      : fragment.byteLength === 0
        ? cursor.partialRecord
        : Buffer.concat([cursor.partialRecord, fragment], recordBytes);
  const line = record.toString("utf8");
  interpreter.apply(cursor.state, line.trim() ? line : null, pass.now);
}

/** Split one chunk into records, advancing the cursor past every record it completes. */
function consumeRecords<State>(pass: ScanPass<State>, chunk: Buffer, chunkStart: number): void {
  const { cursor } = pass;
  let position =
    cursor.mode === "discard"
      ? skipDiscardedRecord(pass, chunk, chunkStart)
      : cursor.pruner
        ? feedPrunedRecord(pass, cursor.pruner, chunk, chunkStart, 0)
        : 0;

  while (cursor.mode === "record" && position < chunk.byteLength) {
    const newline = chunk.indexOf(0x0a, position);
    if (newline < 0) {
      retainTrailingFragment(pass, chunk.subarray(position), chunkStart, chunk.byteLength);
      return;
    }
    consumeCompleteRecord(pass, chunk.subarray(position, newline));
    cursor.partialRecord = EMPTY_BUFFER;
    cursor.offset = chunkStart + newline + 1;
    position = newline + 1;
  }
}

/**
 * Read one budgeted chunk of appended bytes and fold it into the cursor.
 *
 * One budget bounds the whole call, so it also bounds the largest record a call can hold, and
 * therefore the largest partial record an entry may carry to the next one. With a retained prefix,
 * only enough bytes are requested to complete a legal record or to observe the first byte that
 * proves it oversized, which keeps retained-plus-new record data bounded. Inside an oversized
 * record nothing is retained raw, so the call reads what its budget has left.
 */
function scanAppendedBytes<State>(
  pass: ScanPass<State>,
  reader: BudgetedTranscriptReader,
  scanOffset: number,
  size: number,
): void {
  const { cursor } = pass;
  const recordProbeBytes =
    cursor.mode !== "record"
      ? reader.remaining
      : Math.min(
          reader.remaining,
          TRANSCRIPT_SCAN_BUDGET_BYTES - cursor.partialRecord.byteLength + 1,
        );
  const requested = Math.min(size - scanOffset, recordProbeBytes);
  const chunk = reader.read(scanOffset, requested);

  extendHeadWindow(cursor, chunk, scanOffset);
  consumeRecords(pass, chunk, scanOffset);
  extendTailWindow(cursor, chunk);
}

/**
 * Persist where this scan reached, for the next one to resume from.
 *
 * Publish only when this scan consumed bytes. Every field below is otherwise a byte-for-byte
 * copy of what the cache read (or reconstructed as `freshCursor()`) at the top of the call, so
 * with nothing consumed there is nothing new to persist. Without this guard a dormant transcript
 * would get a fresh temp-file-plus-rename every render: on a long session the cursor reaches
 * about 100 KB, so an idle statusline would rewrite that much on every render. A dormant cursor's
 * mtime therefore stops refreshing, so the store's normal 7-day retention reaps it once the
 * session goes quiet.
 */
function recordScanProgress<State>(
  scanProgress: CursorReading<CursorEntry, void>,
  pass: ScanPass<State>,
  resolvedPath: string,
  stat: TranscriptStat,
  hasUnscannedBytes: boolean,
): void {
  if (!hasUnscannedBytes) {
    return;
  }
  const { cursor } = pass;
  scanProgress.publish(undefined, {
    transcriptPath: resolvedPath,
    offset: cursor.offset,
    mode: cursor.mode,
    partialRecord: cursor.partialRecord.toString("base64"),
    skeleton: cursor.pruner ? cursor.pruner.skeletonBase64() : "",
    skip: cursor.pruner?.skip ?? "none",
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    fingerprint: fingerprintBytes(cursor.headBytes),
    headBytes: cursor.headBytes.toString("base64"),
    tailFingerprint: fingerprintBytes(cursor.tailBytes),
    tailBytes: cursor.tailBytes.toString("base64"),
    state: pass.interpreter.serialize(cursor.state),
  });
}

export interface TranscriptCursorOptions {
  runtime?: PlatformRuntime;
  /**
   * The render clock (`CollectorContext.now`), handed to the interpreter for a record that carries
   * no time of its own; the scan never reads the runtime's clock itself.
   */
  now: Date;
  /**
   * The render's store accessor (`CollectorContext.readingStore`). Called only when there is a
   * file to scan, so a missing transcript builds no store.
   */
  readingStore: () => ReadingStore;
}

/**
 * What one call to {@link scanTranscript} saw: the interpreter's reading, and whether it describes
 * the transcript as it is now.
 *
 * `caughtUp` is true when, after this call's scan, the cursor has accounted for every byte of the
 * file (`offset + partialRecord.byteLength === size`) and is not inside an oversized record
 * (`mode === "record"`). After any cursor miss a scan restarts from byte zero and reads one budget
 * per call, so until then the reading describes only the file's head.
 */
interface TranscriptCursorScan<Reading> {
  reading: Reading;
  caughtUp: boolean;
}

/**
 * Scan a transcript through `interpreter`, resuming from its persisted cursor when the file is
 * still a pure append of what that cursor consumed. Each call requests at most 64 KiB of
 * transcript data in aggregate, fingerprints included, and consumes only complete JSONL records.
 * A legal partial record retains at most 64 KiB across calls. Once another non-newline byte proves
 * it oversized, its prefix is dropped and the record is streamed through a pruner in pruning mode,
 * which the interpreter hears at its newline as one complete record of at most 64 KiB; a line the
 * pruner rejects as not JSON is skipped in discard mode and heard as `null`. Either way the
 * offset advances through the record without buffering it raw.
 *
 * Null when there is nothing to scan: no path, or a path that is not a file.
 */
export function scanTranscript<State, Reading>(
  interpreter: TranscriptInterpreter<State, Reading>,
  transcriptPath: string | undefined,
  options: TranscriptCursorOptions,
): TranscriptCursorScan<Reading> | null {
  if (!transcriptPath) {
    return null;
  }

  const runtime = options.runtime ?? getDefaultPlatformRuntime();
  const resolvedPath = path.resolve(runtime.cwd(), transcriptPath);
  const stat = runtime.statSync(resolvedPath);
  if (!stat || !stat.isFile()) {
    return null;
  }

  const scanProgress = options
    .readingStore()
    .open(transcriptCursorReading(interpreter.reading, resolvedPath));

  const reader = budgetedTranscriptReader(runtime, resolvedPath, stat.size);
  const pass: ScanPass<State> = {
    cursor: startingCursor(interpreter, scanProgress, stat, reader),
    interpreter,
    now: options.now,
  };
  const { cursor } = pass;

  // This is also the publish guard below. The read is already conditioned on the
  // transcript having grown past what was last scanned; a call that finds nothing new here
  // finds nothing new to persist either.
  const scanOffset = cursor.offset + cursor.partialRecord.byteLength;
  const hasUnscannedBytes = stat.size > scanOffset;
  if (hasUnscannedBytes) {
    scanAppendedBytes(pass, reader, scanOffset, stat.size);
  }

  // Always, and always before the publish: what the interpreter writes into its state here is
  // what the next scan resumes from, where anything it left to `finalize` is re-derived on every
  // render from whatever its state still holds.
  interpreter.beforePublish(cursor.state);
  recordScanProgress(scanProgress, pass, resolvedPath, stat, hasUnscannedBytes);

  return { reading: interpreter.finalize(cursor.state), caughtUp: isCaughtUp(cursor, stat.size) };
}
