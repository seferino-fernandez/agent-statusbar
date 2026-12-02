/**
 * Antigravity CLI transcript reader: the tools Antigravity ran, folded from its compact
 * `transcript.jsonl` as a transcript-cursor interpreter.
 *
 * Antigravity writes one step per line to `brain/<conversation>/.system_generated/logs/
 * transcript.jsonl`. Only that compact file is read, never `transcript_full.jsonl`. This module
 * turns it into the `tools` part of
 * {@link Activity}; agents stay the payload's `subagents[]` and todos stay empty, both in the
 * collector (`src/providers/collectors.ts`). Resumption is the cursor's (`transcriptCursor.ts`);
 * this module owns what a record means.
 *
 * Records. The fold reads `PLANNER_RESPONSE`, `GENERIC` and `SYSTEM_MESSAGE` records and skips
 * every other type (`USER_INPUT`, `EPHEMERAL_MESSAGE`, any later one) and every key it does not
 * use (`model`, for one). Observed on Antigravity CLI: `EPHEMERAL_MESSAGE` records and `model`
 * keys, neither of which the fold reads. A line that is not a JSON object, or lacks a field a rule
 * below needs, is skipped the same way. `created_at` is not such a field: one that is missing, not
 * a string, or rejected by `Date.parse` takes the render clock `now`, and the record is applied.
 *
 * Pairing. No field links a call to its result: a `tool_calls` entry has only `name` and
 * `args`, and a `GENERIC` result has no call id.
 * - Observed on Antigravity CLI: a `PLANNER_RESPONSE` with N `tool_calls` is followed by N
 *   `GENERIC` records, and the k-th answers the k-th call. The three calls of one response ran one
 *   after another, so results arriving out of call order were never seen.
 * - Chosen, for what was never observed:
 *   - The k-th `GENERIC` after the latest `PLANNER_RESPONSE` answers that response's k-th call.
 *     Pairing counts positions, so a call the bound below has dropped still takes its result.
 *     Records of skipped types in between are not counted.
 *   - A `GENERIC` past the response's last call changes nothing.
 *   - Any later `PLANNER_RESPONSE`, with or without `tool_calls`, closes the calls still waiting
 *     on a result as `completed` at its `created_at`. A call answered `RUNNING` with a task id
 *     is not touched.
 *   - A `null` record (a gap the cursor reports) closes them the same way at `now`, and after
 *     it no `GENERIC` pairs with any call until the next `PLANNER_RESPONSE`: the gap may have
 *     eaten results, so positions are no longer trusted.
 *   - A `tool_calls` entry that is not an object with a string `name` holds its position, so
 *     the results after it still pair, but makes no tool.
 *
 * Status. A call is `running` until its result. `DONE` makes it `completed`, `INVALID` (a call
 * schema validation rejected) `error`, and any other status `completed`. Content text is never
 * read for an exit code. Observed on Antigravity CLI: a `GENERIC` result has no `exit_code`
 * field. So a command that exited non-zero is `completed`. `RUNNING` keeps it `running` as a
 * background task. Its content holds `running as a background task with task id: <id>`, the id
 * running to the first whitespace character, and the call completes at the `created_at` of a
 * later `SYSTEM_MESSAGE` whose content holds `Task id "<id>" finished`. The id is read from
 * content, never from `step_index`. A `SYSTEM_MESSAGE` naming no pending id (a `sender=system`
 * notice, a reminder) changes nothing. A `RUNNING` result with no task id still answers its call,
 * which then waits for the next `PLANNER_RESPONSE` or `null` like an unanswered one.
 *
 * Times. A tool starts at its `PLANNER_RESPONSE`'s `created_at` and ends at the `created_at` of
 * the record that finished it. That end is approximate. Observed on Antigravity CLI: three results
 * of one response carried the same `created_at`, so a `GENERIC`'s time is not its completion
 * time.
 *
 * Bounds. Everything the fold keeps is persisted and reloaded on every render from untrusted
 * input, so it keeps only the newest `TOOLS_DISPLAY_MAX` tools, each with its pending task id, and
 * the latest response's step index and call and result counts. A pending task id leaves with its
 * tool, so a backgrounded call whose completion is never seen stays `running` until it is no longer
 * among the newest `TOOLS_DISPLAY_MAX`.
 */

import path from "node:path";
import { isPlainObject } from "../platform/primitives";
import { antigravityAppDataDir } from "../providers/antigravityAppDataDir";
import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import { READINGS } from "../readings/registry";
import type { HudSnapshot } from "../providers/snapshot";
import {
  clipCommandTarget,
  normalizeActivityName,
  normalizeToolName,
  TOOLS_DISPLAY_MAX,
} from "./activityText";
import { scanTranscript } from "./transcriptCursor";
import type { TranscriptCursorOptions } from "./transcriptCursor";
import type { TranscriptInterpreter } from "./transcriptInterpreter";
import type { ActivityStatus, ToolEntry } from "./types";

/** One retained call: the published entry, and the background task id it still waits on. */
interface KeptCall {
  entry: ToolEntry;
  taskId?: string;
}

/** The latest `PLANNER_RESPONSE`: its step index, how many calls it made, how many are answered. */
interface Pairing {
  step: number;
  calls: number;
  answered: number;
}

interface AntigravityScanState {
  /** The newest calls, oldest first, at most `TOOLS_DISPLAY_MAX`. */
  calls: Array<KeptCall>;
  /** Null before any response, and after a gap until the next one: no result pairs then. */
  pairing: Pairing | null;
}

function freshState(): AntigravityScanState {
  return { calls: [], pairing: null };
}

type TranscriptRecord = Readonly<Record<string, unknown>>;

const BACKGROUND_TASK_MARKER = "running as a background task with task id: ";

function parseRecord(line: string): TranscriptRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  return isPlainObject(value) ? value : null;
}

/** The record's `created_at`, or the render clock when it has none `Date.parse` accepts. */
function recordTime(record: TranscriptRecord, now: Date): Date {
  const parsed = typeof record.created_at === "string" ? Date.parse(record.created_at) : Number.NaN;
  return new Date(Number.isNaN(parsed) ? now.getTime() : parsed);
}

function isStepIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * A `run_command` call's target: its `CommandLine` arg, which agy writes JSON-encoded like every
 * arg value, decoded and clipped as Claude's `Bash` command is. Every other tool has none, and so
 * does a `CommandLine` that does not decode to a string (a pruned record can cut it).
 */
function commandTarget(name: string, args: unknown): string | undefined {
  if (name !== "run_command" || typeof args !== "object" || args === null) {
    return undefined;
  }
  const encoded = (args as Record<string, unknown>).CommandLine;
  if (typeof encoded !== "string") {
    return undefined;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(encoded);
  } catch {
    return undefined;
  }
  if (typeof decoded !== "string") {
    return undefined;
  }
  return normalizeActivityName(clipCommandTarget(decoded));
}

/** The task id a `RUNNING` result's content names, or undefined when it names none. */
function backgroundTaskId(content: unknown): string | undefined {
  if (typeof content !== "string") {
    return undefined;
  }
  const start = content.indexOf(BACKGROUND_TASK_MARKER);
  if (start < 0) {
    return undefined;
  }
  const id = /^\S*/u.exec(content.slice(start + BACKGROUND_TASK_MARKER.length))?.[0];
  return id || undefined;
}

function finish(call: KeptCall, status: ActivityStatus, at: Date): void {
  call.entry.status = status;
  call.entry.endTime = at;
  delete call.taskId;
}

/** Close every call still waiting on a result; a call waiting on a background task stays. */
function closeUnanswered(state: AntigravityScanState, at: Date): void {
  for (const call of state.calls) {
    if (call.entry.status === "running" && call.taskId === undefined) {
      finish(call, "completed", at);
    }
  }
}

function applyPlannerResponse(
  state: AntigravityScanState,
  record: TranscriptRecord,
  at: Date,
): void {
  const toolCalls = record.tool_calls ?? [];
  if (!Array.isArray(toolCalls)) {
    return;
  }
  const step = record.step_index;
  if (toolCalls.length > 0 && !isStepIndex(step)) {
    return;
  }

  closeUnanswered(state, at);
  state.pairing = { step: isStepIndex(step) ? step : 0, calls: toolCalls.length, answered: 0 };
  for (const [index, call] of toolCalls.entries()) {
    if (typeof call !== "object" || call === null) {
      continue;
    }
    const { name, args } = call as Record<string, unknown>;
    if (typeof name !== "string") {
      continue;
    }
    const target = commandTarget(name, args);
    state.calls.push({
      entry: {
        id: `${state.pairing.step}:${index + 1}`,
        name: normalizeToolName(name),
        ...(target === undefined ? {} : { target }),
        status: "running",
        startTime: at,
      },
    });
    if (state.calls.length > TOOLS_DISPLAY_MAX) {
      state.calls.shift();
    }
  }
}

function applyResult(state: AntigravityScanState, record: TranscriptRecord, at: Date): void {
  const status = record.status;
  const pairing = state.pairing;
  if (typeof status !== "string" || !pairing) {
    return;
  }
  pairing.answered += 1;
  if (pairing.answered > pairing.calls) {
    return;
  }

  const id = `${pairing.step}:${pairing.answered}`;
  const call = state.calls.find((kept) => kept.entry.id === id);
  if (!call) {
    return;
  }
  switch (status) {
    case "INVALID":
      finish(call, "error", at);
      return;
    case "RUNNING": {
      const taskId = backgroundTaskId(record.content);
      if (taskId !== undefined) {
        call.taskId = taskId;
      }
      return;
    }
    default:
      finish(call, "completed", at);
  }
}

function applySystemMessage(state: AntigravityScanState, record: TranscriptRecord, at: Date): void {
  const content = record.content;
  if (typeof content !== "string") {
    return;
  }
  for (const call of state.calls) {
    if (call.taskId !== undefined && content.includes(`Task id "${call.taskId}" finished`)) {
      finish(call, "completed", at);
    }
  }
}

function applyRecord(state: AntigravityScanState, line: string | null, now: Date): void {
  if (line === null) {
    closeUnanswered(state, new Date(now.getTime()));
    state.pairing = null;
    return;
  }
  const record = parseRecord(line);
  if (!record) {
    return;
  }
  switch (record.type) {
    case "PLANNER_RESPONSE":
      applyPlannerResponse(state, record, recordTime(record, now));
      return;
    case "GENERIC":
      applyResult(state, record, recordTime(record, now));
      return;
    case "SYSTEM_MESSAGE":
      applySystemMessage(state, record, recordTime(record, now));
  }
}

// Serialization. Dates become ISO strings; anything else revive does not recognize rescans.

interface SerializedCall {
  id: string;
  name: string;
  target?: string;
  status: ActivityStatus;
  startTime: string;
  endTime?: string;
  taskId?: string;
}

interface SerializedState {
  calls: Array<SerializedCall>;
  /** `[step, calls, answered]`, or null. */
  pairing: [number, number, number] | null;
}

function serializeState(state: AntigravityScanState): SerializedState {
  return {
    calls: state.calls.map(({ entry, taskId }) => ({
      id: entry.id,
      name: entry.name,
      ...(entry.target === undefined ? {} : { target: entry.target }),
      status: entry.status,
      startTime: entry.startTime.toISOString(),
      ...(entry.endTime === undefined ? {} : { endTime: entry.endTime.toISOString() }),
      ...(taskId === undefined ? {} : { taskId }),
    })),
    pairing: state.pairing && [state.pairing.step, state.pairing.calls, state.pairing.answered],
  };
}

const STATUSES: ReadonlySet<unknown> = new Set(["running", "completed", "error"]);

function reviveDate(value: unknown): Date | null {
  if (typeof value !== "string") {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed);
}

function optionalString(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value !== "");
}

function reviveCall(raw: unknown): KeptCall | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const { id, name, target, status, startTime, endTime, taskId } = raw as Record<string, unknown>;
  const start = reviveDate(startTime);
  const end = endTime === undefined ? undefined : reviveDate(endTime);
  if (
    typeof id !== "string" ||
    typeof name !== "string" ||
    !optionalString(target) ||
    !STATUSES.has(status) ||
    !start ||
    end === null ||
    !optionalString(taskId) ||
    (taskId !== undefined && status !== "running")
  ) {
    return null;
  }
  const entry: ToolEntry = {
    id,
    name,
    ...(target === undefined ? {} : { target: target as string }),
    status: status as ActivityStatus,
    startTime: start,
    ...(end === undefined ? {} : { endTime: end }),
  };
  return taskId === undefined ? { entry } : { entry, taskId: taskId as string };
}

function revivePairing(raw: unknown): Pairing | null | undefined {
  if (raw === null) {
    return null;
  }
  if (!Array.isArray(raw) || raw.length !== 3 || !raw.every(isStepIndex)) {
    return undefined;
  }
  const [step, calls, answered] = raw as [number, number, number];
  return { step, calls, answered };
}

/** Rebuild state from {@link serializeState}'s output, or null when `raw` is not that shape. */
function reviveState(raw: unknown): AntigravityScanState | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const { calls, pairing } = raw as Record<string, unknown>;
  if (!Array.isArray(calls) || calls.length > TOOLS_DISPLAY_MAX) {
    return null;
  }
  const revivedPairing = revivePairing(pairing);
  if (revivedPairing === undefined) {
    return null;
  }
  const revivedCalls: Array<KeptCall> = [];
  for (const call of calls) {
    const revived = reviveCall(call);
    if (!revived) {
      return null;
    }
    revivedCalls.push(revived);
  }
  return { calls: revivedCalls, pairing: revivedPairing };
}

/** What Antigravity's interpreter finalizes a scan into: the tools, without the cursor's verdict. */
interface AntigravityTranscriptReading {
  /** The newest calls, oldest first, at most `TOOLS_DISPLAY_MAX`. */
  tools: Array<ToolEntry>;
}

/**
 * What one call to {@link scanAntigravityTranscript} saw. `caughtUp` means what it means for
 * Claude's scan (`ClaudeTranscriptScan` in `src/session/claudeTranscript.ts`): until it holds,
 * `tools` describe only the file's head. With no transcript to scan, `tools` is empty and
 * `caughtUp` is true.
 */
interface AntigravityTranscriptScan extends AntigravityTranscriptReading {
  caughtUp: boolean;
}

/**
 * Antigravity's record fold as a transcript-cursor interpreter, persisting under the
 * `antigravity-transcript-scan` reading. Its rules, observed and chosen, are stated in this
 * module's header. Bump the version when the cursor's fields or `SerializedState` change, or when
 * a fold fix leaves persisted state wrong (a bump clears the cache, nothing migrates).
 */
export function antigravityTranscriptInterpreter(): TranscriptInterpreter<
  AntigravityScanState,
  AntigravityTranscriptReading
> {
  const { name, ownerTtlMs } = READINGS.antigravityTranscriptScan;
  return {
    reading: { name, ownerTtlMs, version: 1 },
    initial: freshState,
    apply: applyRecord,
    beforePublish: () => {},
    serialize: serializeState,
    revive: reviveState,
    finalize: (state) => ({
      tools: state.calls.map(({ entry }) => ({ ...entry })),
    }),
  };
}

/** A conversation id that can name a directory under `brain/`: observed ids are UUIDs. */
const CONVERSATION_ID = /^[A-Za-z0-9-]+$/u;

/**
 * Where Antigravity keeps a conversation's compact transcript, under the app data directory
 * `antigravityDefinition.settingsPath` (`src/install/antigravity.ts`) and `resolveMcpCount`
 * (`src/workspace/workspaceContext.ts`) use. Null without a home directory, or for an id that
 * could leave `brain/` or is empty, as the docs (https://antigravity.google/docs/cli/statusline,
 * "Available JSON fields") give it before the first conversation starts.
 *
 * The docs' example points `transcript_path` under `~/.gemini/antigravity/brain/`, but the file is
 * observed under
 * `~/.gemini/antigravity-cli/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`.
 */
function appDataTranscriptPath(
  appDataDir: string | null,
  conversationId: string | undefined,
): string | null {
  if (!appDataDir || conversationId === undefined || !CONVERSATION_ID.test(conversationId)) {
    return null;
  }
  return path.join(
    appDataDir,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

/**
 * Read an Antigravity conversation's tools, on the same per-call budget as Claude's scan.
 *
 * The transcript is the payload's `transcript_path` when that is a file. Otherwise it is the app
 * data copy named by `conversation_id`, at {@link appDataTranscriptPath}. With neither, nothing is
 * scanned.
 */
export function scanAntigravityTranscript(
  snapshot: Pick<HudSnapshot, "transcriptPath" | "conversationId">,
  options: TranscriptCursorOptions,
): AntigravityTranscriptScan {
  const interpreter = antigravityTranscriptInterpreter();
  let scan = scanTranscript(interpreter, snapshot.transcriptPath, options);
  if (!scan) {
    const runtime = options.runtime ?? getDefaultPlatformRuntime();
    const fallback = appDataTranscriptPath(antigravityAppDataDir(runtime), snapshot.conversationId);
    if (fallback) {
      scan = scanTranscript(interpreter, fallback, options);
    }
  }
  return scan ? { ...scan.reading, caughtUp: scan.caughtUp } : { tools: [], caughtUp: true };
}
