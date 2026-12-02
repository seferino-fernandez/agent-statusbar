/**
 * What a transcript cursor needs from the provider whose records it reads.
 *
 * The cursor (`transcriptCursor.ts`) knows bytes: where a scan stopped, whether the file is still a
 * pure append of what it consumed, and how many bytes one call may spend. It knows nothing about
 * what a record means. That is a {@link TranscriptInterpreter}'s job: it folds one record at a time
 * into a state of its own, says how that state survives between renders, and turns it into the
 * reading a render shows.
 *
 * The shape is fitted to two formats, not one. Claude Code's session JSONL is the first
 * interpreter (`claudeTranscript.ts`); Antigravity's `transcript.jsonl` (one step per line, with
 * per-request token fields and a backgrounded tool completed by a later `SYSTEM_MESSAGE`) is the
 * second (`antigravityTranscript.ts`). Nothing here, and nothing in the cursor, names either
 * format.
 */

import type { CursorReadingName } from "../readings/registry";
import { pruneLine } from "./recordPruner";
import { TRANSCRIPT_SCAN_BUDGET_BYTES } from "./transcriptCursor";

/**
 * Where an interpreter's cursor persists: its own reading name and version. Each interpreter owns
 * one; there is no shared reading tagged with an interpreter id.
 *
 * `version` covers the whole persisted entry (the cursor's own fields as well as the
 * interpreter's serialized state), so a change to either bumps it, and a bump clears that
 * interpreter's cache rather than migrating it.
 */
export interface TranscriptReadingIdentity {
  /** A cursor reading the store declares (`READINGS`). */
  readonly name: CursorReadingName;
  /** That declaration's owner TTL. */
  readonly ownerTtlMs: number;
  /** Bumped whenever the persisted entry's shape changes. */
  readonly version: number;
}

/**
 * One provider's record fold, as the cursor drives it.
 *
 * Per scan the cursor calls, in this order: {@link revive} when the file may be resumed, and
 * {@link initial} when it may not or `revive` returned null; {@link apply} once per record it hands
 * over and once per `null` it emits (see `apply`), in file order; {@link beforePublish} exactly
 * once; then (only when the scan consumed bytes) {@link serialize} to publish; and finally
 * {@link finalize}. The interpreter only ever hears complete records.
 * Everything `apply` accumulates is persisted and reloaded on every render from untrusted input,
 * so the state must be bounded.
 */
export interface TranscriptInterpreter<State, Reading> {
  readonly reading: TranscriptReadingIdentity;
  /** A state that has folded nothing: where a scan starts when no cursor may be resumed. */
  initial(): State;
  /**
   * Fold one record into `state`.
   *
   * `record` is one newline-terminated line, without its newline. A line over the cursor's
   * per-call budget (`TRANSCRIPT_SCAN_BUDGET_BYTES`) arrives pruned (`recordPruner.ts`): each
   * string cut to its first 1,024 bytes, and, where even that is over the budget, frozen at the
   * last value that fits with its open brackets closed. Nothing marks a pruned record. `record` is
   * `null` at a boundary with no record to hand over: a blank line, or the newline that ends an
   * oversized line the pruner rejected as not JSON or whose top-level value never closed. So a
   * `null` says the stream has a gap, not how many records it lost; an interpreter whose fold
   * depends on consecutive records hears about the gap that way. `now` is the render clock, for a
   * record that carries no time of its own.
   */
  apply(state: State, record: string | null, now: Date): void;
  /**
   * Called on every scan after the last `apply` and before the cursor publishes, whether or not
   * it then publishes, so whatever this writes into `state` is what the next scan resumes from.
   * Work that must be durable, rather than re-derived by `finalize` on every render, belongs here.
   */
  beforePublish(state: State): void;
  /** The state as JSON-safe data, persisted under {@link reading}. It must be an object. */
  serialize(state: State): object;
  /**
   * Rebuild state from what {@link serialize} wrote, or null when `raw` is not that shape. Null
   * sends the scan back to byte zero, so a corrupt or stale entry costs a rescan, never wrong output.
   */
  revive(raw: unknown): State | null;
  /**
   * The reading a render shows. Runs after the publish, so anything it changes in `state` is
   * never persisted.
   */
  finalize(state: State): Reading;
}

/**
 * Fold whole records straight through an interpreter: no cursor, no file, no store, no budget.
 *
 * The calls are the ones a single cursor scan makes, in that scan's order: a blank line reaches
 * `apply` as `null`, a line over `TRANSCRIPT_SCAN_BUDGET_BYTES` reaches it as the cursor's pruner
 * would hand it over (`pruneLine`, so a line the pruner rejects is one `null`), every other line
 * reaches it as itself, and `beforePublish` runs once, after the last record and before
 * `finalize`.
 *
 * A fold is not a cursor, and it reads what a caught-up cursor reads only when this holds:
 * - The cursor caught up in a single call. A cursor that needs several calls runs `beforePublish`,
 *   `serialize` and `revive` between batches of records, and the fold runs them only once, at the
 *   end. Claude's queue-completion join is one case where the two disagree: the cursor
 *   joins a background agent's completion before a later batch ages its queue record out, so the
 *   agent reads as completed. The fold joins after the record is gone, so the agent reads as
 *   running. The test "a background agent's completion survives its queue record aging out of the
 *   ring" pins the cursor's side.
 *
 * For fold tests and perf tooling.
 */
export function foldTranscriptRecords<State, Reading>(
  interpreter: TranscriptInterpreter<State, Reading>,
  records: Iterable<string>,
  now: Date,
): Reading {
  const state = interpreter.initial();
  for (const record of records) {
    const line =
      Buffer.byteLength(record) > TRANSCRIPT_SCAN_BUDGET_BYTES
        ? pruneLine(record, TRANSCRIPT_SCAN_BUDGET_BYTES)
        : record;
    interpreter.apply(state, line?.trim() ? line : null, now);
  }
  interpreter.beforePublish(state);
  return interpreter.finalize(state);
}
