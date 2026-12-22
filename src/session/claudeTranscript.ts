/**
 * Claude Code session transcript reader: Claude's record fold, as a transcript-cursor interpreter.
 *
 * The reader persists its accumulator and consumes only appended bytes, so an active session is
 * never re-parsed whole on a render. Resumption is the cursor's concern.
 *
 * The provider-neutral cursor (`transcriptCursor.ts`) owns the bytes: the persisted offset, the
 * head and consumed-tail fingerprints that decide whether the file is still a pure append, the
 * per-call `TRANSCRIPT_SCAN_BUDGET_BYTES`, partial-record carry, and the pruning that hands a record
 * over the budget to the fold as one complete, smaller record. This module owns the seam:
 * {@link claudeTranscriptInterpreter} composes the record shapes and their normalization
 * (`claudeTranscriptRecords.ts`), the per-record fold (`claudeTranscriptFold.ts`), and the bounded
 * scanner state with its serialization (`claudeTranscriptState.ts`), and finalizes the state into
 * the `activity` and `session` readings. {@link scanClaudeTranscript} binds the interpreter to the
 * cursor.
 */

import type { PlatformRuntime } from "../platform/platformRuntime";
import { READINGS } from "../readings/registry";
import type { ReadingStore } from "../readings/registry";
import { TOOLS_DISPLAY_MAX } from "./activityText";
import { applyRecord, joinQueueCompletions } from "./claudeTranscriptFold";
import {
  AGENTS_DISPLAY_MAX,
  BACKGROUND_AGENT_MAX_MS,
  deserializeScanState,
  freshScanState,
  isStillOpen,
  serializeScanState,
} from "./claudeTranscriptState";
import type { ScanState } from "./claudeTranscriptState";
import { scanTranscript } from "./transcriptCursor";
import type { TranscriptInterpreter } from "./transcriptInterpreter";
import { emptyActivity, emptySessionInfo } from "./types";
import type { Activity, AgentEntry, SessionInfo } from "./types";

export interface ScanOptions {
  runtime?: PlatformRuntime;
  /**
   * The render clock (`CollectorContext.now`). A record carrying no timestamp of its own is dated
   * at this instant; the scan never reads the runtime's clock itself.
   */
  now: Date;
  /** `cost.total_api_duration_ms` from stdin, used to derive output throughput. */
  apiDurationMs?: number;
  /**
   * The render's store accessor (`CollectorContext.readingStore`). Called only when the scan will
   * read or publish its cursor, so a missing transcript builds no store.
   */
  readingStore: () => ReadingStore;
}

/** What Claude's interpreter finalizes a scan into: the readings, without the cursor's verdict. */
interface ClaudeTranscriptReading {
  activity: Activity;
  session: SessionInfo;
}

/**
 * What one call to {@link scanClaudeTranscript} saw.
 *
 * `caughtUp` says whether `activity` and `session` describe the transcript as it is now. It is true
 * when, after this call's scan, the cursor has accounted for every byte of the file
 * (`offset + partialRecord.byteLength === size`) and is not inside an oversized record
 * (`mode === "record"`). After any cursor miss a scan restarts from byte zero and reads
 * one budget per call, so until then the readings describe only the file's head (the session as
 * it was near its start) and must not be rendered as current.
 *
 * With no transcript path, or a path that is not a file, the scan is empty and `caughtUp` is true:
 * there is nothing to catch up on, and the empty readings are already the current ones.
 */
export interface ClaudeTranscriptScan extends ClaudeTranscriptReading {
  caughtUp: boolean;
}

function emptyClaudeTranscriptScan(): ClaudeTranscriptScan {
  return { activity: emptyActivity(), session: emptySessionInfo(), caughtUp: true };
}

/** Whether an open background agent is too old to still be running ({@link BACKGROUND_AGENT_MAX_MS}). */
function isAbandoned(agent: AgentEntry, now: Date): boolean {
  return (
    agent.background === true &&
    isStillOpen(agent) &&
    agent.startTime !== undefined &&
    now.getTime() - agent.startTime.getTime() > BACKGROUND_AGENT_MAX_MS
  );
}

function finalize(state: ScanState, now: Date, apiDurationMs?: number): ClaudeTranscriptReading {
  for (const agent of state.agents.values()) {
    if (agent.status === "running" && !isStillOpen(agent)) {
      agent.status = "completed";
    }
  }

  const tokens = { ...state.tokens };
  let outputTokensPerSec: number | undefined;
  if (apiDurationMs && apiDurationMs > 0 && tokens.outputTokens > 0) {
    outputTokensPerSec = tokens.outputTokens / (apiDurationMs / 1000);
  }

  return {
    activity: {
      tools: Array.from(state.tools.values()).slice(-TOOLS_DISPLAY_MAX),
      agents: Array.from(state.agents.values())
        .filter((agent) => !isAbandoned(agent, now))
        .slice(-AGENTS_DISPLAY_MAX),
      todos: state.todos.map((todo) => ({ ...todo })),
    },
    session: {
      skills: Array.from(state.skills),
      mcpServers: Array.from(state.mcpServers),
      mcpErrors: Array.from(state.mcpErrors),
      compactions: state.compactions,
      tokens,
      outputTokensPerSec,
      sessionName: state.customTitle ?? state.slug,
      permissionMode: state.permissionMode,
    },
  };
}

/**
 * Claude Code's record fold as a transcript-cursor interpreter, persisting under the
 * `transcript-scan` reading. `apiDurationMs` is `cost.total_api_duration_ms` from stdin, which
 * `finalize` divides output tokens by for throughput; `now` is the render clock, which it judges an
 * abandoned background agent by.
 *
 * The version covers the persisted shape of the whole cursor entry; bump it when either the
 * cursor's fields or `SerializedScanState` change, or when a fold fix leaves state already
 * persisted wrong (a bump clears the cache, nothing migrates).
 */
export function claudeTranscriptInterpreter(
  now: Date,
  apiDurationMs?: number,
): TranscriptInterpreter<ScanState, ClaudeTranscriptReading> {
  const { name, ownerTtlMs } = READINGS.transcriptScan;
  return {
    reading: { name, ownerTtlMs, version: 8 },
    initial: freshScanState,
    apply: applyRecord,
    beforePublish: joinQueueCompletions,
    serialize: serializeScanState,
    revive: deserializeScanState,
    finalize: (state) => finalize(state, now, apiDurationMs),
  };
}

/**
 * Read a Claude Code transcript into its provider-neutral {@link Activity} and transcript-only
 * {@link SessionInfo} parts. Each call requests at most 64 KiB of transcript data in aggregate,
 * fingerprints included, and consumes only complete JSONL records. A legal partial record retains
 * at most 64 KiB across calls. Once another non-newline byte proves it oversized, the record is
 * streamed through the cursor's pruner and folded at its newline like any other, with each string
 * cut to 1 KiB and the whole kept within 64 KiB.
 */
export function scanClaudeTranscript(
  transcriptPath: string | undefined,
  options: ScanOptions,
): ClaudeTranscriptScan {
  const scan = scanTranscript(
    claudeTranscriptInterpreter(options.now, options.apiDurationMs),
    transcriptPath,
    options,
  );
  if (!scan) {
    return emptyClaudeTranscriptScan();
  }
  return { ...scan.reading, caughtUp: scan.caughtUp };
}
