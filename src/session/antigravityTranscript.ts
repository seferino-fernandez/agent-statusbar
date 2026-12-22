/**
 * Antigravity CLI transcript reader: tools, todos (`update_steps`), skills (`SKILL.md` reads),
 * MCP activity (`call_mcp_tool` and eager calls), compactions (`CHECKPOINT`), and cumulative token
 * usage folded from Antigravity's compact `transcript.jsonl` as a transcript-cursor interpreter.
 *
 * Antigravity writes one step per line to `brain/<conversation>/.system_generated/logs/
 * transcript.jsonl`. Only that compact file is read, never `transcript_full.jsonl`. This module
 * turns it into the `tools` and `todos` parts of {@link Activity} and the {@link SessionInfo}
 * reading shared by `activity` and `session` in `src/providers/collectors.ts`; agents stay the
 * payload's `subagents[]`. Resumption is the cursor's (`transcriptCursor.ts`); this module owns
 * what a record means.
 *
 * Records. The fold reads `PLANNER_RESPONSE`, `GENERIC`, `SYSTEM_MESSAGE`, and `CHECKPOINT`
 * records and skips every other type (`USER_INPUT`, `EPHEMERAL_MESSAGE`, `ERROR_MESSAGE`, any
 * later one). A line that is not a JSON object, or lacks a field a rule below needs, is skipped
 * the same way. `created_at` is not such a field: one that is missing, not a string, or rejected
 * by `Date.parse` takes the render clock `now`, and the record is applied.
 *
 * Pairing. No field links a call to its result: a `tool_calls` entry has only `name` and `args`,
 * and a `GENERIC` result has no call id.
 * - Observed on Antigravity CLI: a `PLANNER_RESPONSE` with N `tool_calls` is followed by N
 *   `GENERIC` records, and the k-th answers the k-th call.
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
 * MCP. A lazily loaded tool is called through `call_mcp_tool`, which names its server. An eager one is
 * called as `mcp_<server>_<tool>` (https://antigravity.google/docs/mcp, "Eager loading"), where both
 * parts may hold underscores, so the server is the longest configured name that fits. A server
 * no config file names, such as a plugin's, is not guessed at: the call counts as a tool only.
 *
 * Status. A call is `running` until its result. `INVALID`, `ERROR`, and `CANCELED` make it
 * `error`. `DONE` makes it `error` when a finite non-zero `exit_code` is present, and `completed`
 * otherwise. `RUNNING` keeps it `running` as a background task; its content holds
 * `running as a background task with task id: <id>` (running to the first whitespace character).
 * A later `SYSTEM_MESSAGE` holding `Task id "<id>" finished` closes it as `error` if the body
 * reports a non-zero exit code (`Command exited with code <N>.` / `The command exited with code
 * <N>.`) and `completed` otherwise; `Task id "<id>" was canceled` closes it as `error`.
 *
 * Bounds. Everything the fold keeps is persisted and reloaded on every render from untrusted
 * input, so retained tools (`TOOLS_DISPLAY_MAX`), todos (`TODOS_MAX`), skills, and MCP server
 * sets (`SESSION_LIST_MAX`) are strictly bounded and validated on revive.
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
import { antigravityMcpServers } from "../workspace/antigravityMcp";
import { emptySessionInfo } from "./types";
import type {
  ActivityStatus,
  SessionInfo,
  SessionTokenUsage,
  TodoItem,
  TodoStatus,
  ToolEntry,
} from "./types";

const TODOS_MAX = 64;
const SESSION_LIST_MAX = 64;
const BACKGROUND_TASK_MARKER = "running as a background task with task id: ";
/**
 * `skills/<name>/SKILL.md`, or `skills/<name>/<version>/SKILL.md`, where the version is `stable` or a
 * SemVer directory (https://antigravity.google/docs/skills).
 */
const SKILL_PATH_PATTERN =
  /(?:^|[/\\])skills[/\\]([^/\\]+)[/\\](?:(?:stable|v?\d+\.\d+\.\d+[^/\\]*)[/\\])?SKILL\.md$/iu;
const TASK_EXIT_CODE_PATTERN = /(?:Command|The command) exited with code (-?\d+)\./gu;

/** One retained call: the published entry, optional background task id, and MCP server name. */
interface KeptCall {
  entry: ToolEntry;
  taskId?: string;
  mcpServer?: string;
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
  /** Latest step checklist published via `update_steps`, bounded to `TODOS_MAX`. */
  todos: Array<TodoItem>;
  /** Distinct skill names read from `.../skills/<name>/SKILL.md`, bounded to `SESSION_LIST_MAX`. */
  skills: Array<string>;
  /** Distinct names of the MCP servers called, bounded to `SESSION_LIST_MAX`. */
  mcpServers: Array<string>;
  /** MCP servers whose most recent call failed, bounded to `SESSION_LIST_MAX`. */
  mcpErrors: Array<string>;
  /** Number of `CHECKPOINT` compaction records observed. */
  compactions: number;
  /** Cumulative token usage across `PLANNER_RESPONSE` records. */
  tokens: SessionTokenUsage;
}

function freshState(): AntigravityScanState {
  return {
    calls: [],
    pairing: null,
    todos: [],
    skills: [],
    mcpServers: [],
    mcpErrors: [],
    compactions: 0,
    tokens: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
  };
}

type TranscriptRecord = Readonly<Record<string, unknown>>;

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

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Decode one argument value from a `tool_calls[].args` object. Antigravity CLI writes every arg
 * value JSON-encoded as a string (e.g. `"\"bun test\""` or `"[{\"title\":\"...\"}]"`). A pruned
 * string that does not parse as JSON yields `undefined`. Non-string values pass through as-is.
 */
function decodeArg(args: unknown, key: string): unknown {
  if (typeof args !== "object" || args === null) {
    return undefined;
  }
  const raw = (args as Record<string, unknown>)[key];
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string") {
    return raw;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function decodeArgString(args: unknown, key: string): string | undefined {
  const decoded = decodeArg(args, key);
  return typeof decoded === "string" ? decoded : undefined;
}

/** Decoded metadata extracted from one Antigravity tool call in a single pass. */
interface AntigravityToolCallFacts {
  readonly target?: string;
  readonly todos?: Array<TodoItem>;
  readonly skillName?: string;
  readonly mcpServer?: string;
}

const EAGER_MCP_PREFIX = "mcp_";

/** The longest of `servers` that an eager tool's name spells, or undefined when none fits. */
function eagerMcpServer(toolName: string, servers: Iterable<string>): string | undefined {
  let match: string | undefined;
  for (const server of servers) {
    if (
      toolName.startsWith(`${EAGER_MCP_PREFIX}${server}_`) &&
      server.length > (match?.length ?? 0)
    ) {
      match = server;
    }
  }
  return match;
}

/**
 * Extract display target and session-level metadata (todos, skills, MCP server) for one
 * Antigravity tool call, decoding each JSON-encoded argument at most once.
 */
function inspectAntigravityToolCall(
  name: string,
  args: unknown,
  mcpServerNames: () => Iterable<string>,
): AntigravityToolCallFacts {
  if (name.startsWith(EAGER_MCP_PREFIX)) {
    const mcpServer = normalizeActivityName(eagerMcpServer(name, mcpServerNames()));
    return mcpServer === undefined ? {} : { mcpServer };
  }
  switch (name) {
    case "run_command": {
      const commandLine = decodeArgString(args, "CommandLine");
      return {
        target:
          commandLine === undefined
            ? undefined
            : normalizeActivityName(clipCommandTarget(commandLine)),
      };
    }
    case "read_file": {
      const filePath =
        decodeArgString(args, "Path") ??
        decodeArgString(args, "TargetFile") ??
        decodeArgString(args, "AbsolutePath");
      const skillMatch = filePath ? SKILL_PATH_PATTERN.exec(filePath) : null;
      const skillName = skillMatch ? normalizeActivityName(skillMatch[1]) : undefined;
      return {
        target: normalizeActivityName(filePath),
        ...(skillName === undefined ? {} : { skillName }),
      };
    }
    case "edit_file":
    case "write_file":
    case "view_file":
    case "write_to_file":
    case "replace_file_content": {
      const filePath =
        decodeArgString(args, "Path") ??
        decodeArgString(args, "TargetFile") ??
        decodeArgString(args, "AbsolutePath");
      return { target: normalizeActivityName(filePath) };
    }
    case "search_web":
      return { target: normalizeActivityName(decodeArgString(args, "query")) };
    case "grep_search":
      return { target: normalizeActivityName(decodeArgString(args, "Query")) };
    case "list_dir":
      return { target: normalizeActivityName(decodeArgString(args, "DirectoryPath")) };
    case "find_by_name":
      return {
        target: normalizeActivityName(
          decodeArgString(args, "Pattern") ?? decodeArgString(args, "SearchDirectory"),
        ),
      };
    case "invoke_subagent":
      return {
        target: normalizeActivityName(
          decodeArgString(args, "Role") ?? decodeArgString(args, "TypeName"),
        ),
      };
    case "call_mcp_tool": {
      const rawServer = decodeArgString(args, "ServerName");
      const tool = decodeArgString(args, "ToolName");
      const mcpServer = normalizeActivityName(rawServer);
      const target =
        rawServer && tool
          ? normalizeActivityName(`${rawServer}/${tool}`)
          : normalizeActivityName(tool ?? rawServer);
      return {
        ...(target === undefined ? {} : { target }),
        ...(mcpServer === undefined ? {} : { mcpServer }),
      };
    }
    case "manage_task":
      return { target: normalizeActivityName(decodeArgString(args, "Action")) };
    case "update_steps": {
      const todos = parseUpdateSteps(args);
      return todos === null ? {} : { todos };
    }
    default:
      return {};
  }
}

function normalizeAntigravityStepStatus(status: unknown): TodoStatus | null {
  if (typeof status !== "string") {
    return null;
  }
  switch (status) {
    case "pending":
    case "failed":
      return "pending";
    case "in_progress":
      return "in_progress";
    case "done":
    case "skipped":
    case "completed":
      return "completed";
    default:
      return null;
  }
}

function parseUpdateSteps(args: unknown): Array<TodoItem> | null {
  const steps = decodeArg(args, "steps");
  if (!Array.isArray(steps)) {
    return null;
  }
  const todos: Array<TodoItem> = [];
  for (const item of steps) {
    if (todos.length >= TODOS_MAX) {
      break;
    }
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const { title, status } = item as Record<string, unknown>;
    const content = normalizeActivityName(title);
    const normalizedStatus = normalizeAntigravityStepStatus(status);
    if (content && normalizedStatus) {
      todos.push({ content, status: normalizedStatus });
    }
  }
  return todos;
}

function addDistinctBounded(list: Array<string>, value: string): void {
  if (list.includes(value) || list.length >= SESSION_LIST_MAX) {
    return;
  }
  list.push(value);
}

function recordMcpOutcome(
  state: AntigravityScanState,
  server: string,
  status: ActivityStatus,
): void {
  if (status === "error") {
    addDistinctBounded(state.mcpErrors, server);
  } else if (status === "completed") {
    const index = state.mcpErrors.indexOf(server);
    if (index >= 0) {
      state.mcpErrors.splice(index, 1);
    }
  }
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

function finish(
  state: AntigravityScanState,
  call: KeptCall,
  status: ActivityStatus,
  at: Date,
): void {
  call.entry.status = status;
  call.entry.endTime = at;
  delete call.taskId;
  if (call.mcpServer !== undefined) {
    recordMcpOutcome(state, call.mcpServer, status);
  }
}

/** Close every call still waiting on a result; a call waiting on a background task stays. */
function closeUnanswered(state: AntigravityScanState, at: Date): void {
  for (const call of state.calls) {
    if (call.entry.status === "running" && call.taskId === undefined) {
      finish(state, call, "completed", at);
    }
  }
}

function accumulateTokens(tokens: SessionTokenUsage, record: TranscriptRecord): void {
  if (isNonNegativeInt(record.input_tokens)) {
    tokens.inputTokens += record.input_tokens;
  }
  if (isNonNegativeInt(record.output_tokens)) {
    tokens.outputTokens += record.output_tokens;
  }
  if (isNonNegativeInt(record.cache_read_tokens)) {
    tokens.cacheReadTokens += record.cache_read_tokens;
  }
}

function applyPlannerResponse(
  state: AntigravityScanState,
  record: TranscriptRecord,
  at: Date,
  mcpServerNames: () => Iterable<string>,
): void {
  accumulateTokens(state.tokens, record);
  const toolCalls = record.tool_calls ?? [];
  if (!Array.isArray(toolCalls)) {
    return;
  }
  const step = record.step_index;
  if (toolCalls.length > 0 && !isNonNegativeInt(step)) {
    return;
  }

  closeUnanswered(state, at);
  state.pairing = { step: isNonNegativeInt(step) ? step : 0, calls: toolCalls.length, answered: 0 };
  for (const [index, call] of toolCalls.entries()) {
    if (typeof call !== "object" || call === null) {
      continue;
    }
    const { name, args } = call as Record<string, unknown>;
    if (typeof name !== "string") {
      continue;
    }
    const { target, todos, skillName, mcpServer } = inspectAntigravityToolCall(
      name,
      args,
      mcpServerNames,
    );
    if (todos !== undefined) {
      state.todos = todos;
    }
    if (skillName !== undefined) {
      addDistinctBounded(state.skills, skillName);
    }
    if (mcpServer !== undefined) {
      addDistinctBounded(state.mcpServers, mcpServer);
    }
    state.calls.push({
      entry: {
        id: `${state.pairing.step}:${index + 1}`,
        name: normalizeToolName(name),
        ...(target === undefined ? {} : { target }),
        status: "running",
        startTime: at,
      },
      ...(mcpServer === undefined ? {} : { mcpServer }),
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
    case "ERROR":
    case "CANCELED":
      finish(state, call, "error", at);
      return;
    case "RUNNING": {
      const taskId = backgroundTaskId(record.content);
      if (taskId !== undefined) {
        call.taskId = taskId;
      }
      return;
    }
    default: {
      const exitCode = record.exit_code;
      const failed = typeof exitCode === "number" && Number.isFinite(exitCode) && exitCode !== 0;
      finish(state, call, failed ? "error" : "completed", at);
    }
  }
}

/**
 * Whether the final exit-code status line in a `SYSTEM_MESSAGE` reports a non-zero exit code.
 * Taking the last match avoids mistaking command output that mentions an exit line for the
 * trailing status line appended by Antigravity.
 */
function systemTaskExitFailed(content: string): boolean {
  let lastCode: number | undefined;
  for (const match of content.matchAll(TASK_EXIT_CODE_PATTERN)) {
    lastCode = Number(match[1]);
  }
  return lastCode !== undefined && Number.isFinite(lastCode) && lastCode !== 0;
}

function applySystemMessage(state: AntigravityScanState, record: TranscriptRecord, at: Date): void {
  const content = record.content;
  if (typeof content !== "string") {
    return;
  }
  for (const call of state.calls) {
    if (call.taskId === undefined) {
      continue;
    }
    if (content.includes(`Task id "${call.taskId}" finished`)) {
      finish(state, call, systemTaskExitFailed(content) ? "error" : "completed", at);
    } else if (content.includes(`Task id "${call.taskId}" was canceled`)) {
      finish(state, call, "error", at);
    }
  }
}

function applyRecord(
  state: AntigravityScanState,
  line: string | null,
  now: Date,
  mcpServerNames: () => Iterable<string>,
): void {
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
      applyPlannerResponse(state, record, recordTime(record, now), mcpServerNames);
      return;
    case "GENERIC":
      applyResult(state, record, recordTime(record, now));
      return;
    case "SYSTEM_MESSAGE":
      applySystemMessage(state, record, recordTime(record, now));
      return;
    case "CHECKPOINT":
      state.compactions += 1;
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
  mcpServer?: string;
}

interface SerializedState {
  calls: Array<SerializedCall>;
  /** `[step, calls, answered]`, or null. */
  pairing: [number, number, number] | null;
  todos: Array<TodoItem>;
  skills: Array<string>;
  mcpServers: Array<string>;
  mcpErrors: Array<string>;
  compactions: number;
  tokens: SessionTokenUsage;
}

function serializeState(state: AntigravityScanState): SerializedState {
  return {
    calls: state.calls.map(({ entry, taskId, mcpServer }) => ({
      id: entry.id,
      name: entry.name,
      ...(entry.target === undefined ? {} : { target: entry.target }),
      status: entry.status,
      startTime: entry.startTime.toISOString(),
      ...(entry.endTime === undefined ? {} : { endTime: entry.endTime.toISOString() }),
      ...(taskId === undefined ? {} : { taskId }),
      ...(mcpServer === undefined ? {} : { mcpServer }),
    })),
    pairing: state.pairing && [state.pairing.step, state.pairing.calls, state.pairing.answered],
    todos: state.todos.map((todo) => ({ ...todo })),
    skills: [...state.skills],
    mcpServers: [...state.mcpServers],
    mcpErrors: [...state.mcpErrors],
    compactions: state.compactions,
    tokens: { ...state.tokens },
  };
}

const STATUSES: ReadonlySet<unknown> = new Set(["running", "completed", "error"]);
const TODO_STATUSES: ReadonlySet<unknown> = new Set(["pending", "in_progress", "completed"]);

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
  const { id, name, target, status, startTime, endTime, taskId, mcpServer } = raw as Record<
    string,
    unknown
  >;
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
    (taskId !== undefined && status !== "running") ||
    !optionalString(mcpServer)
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
  return {
    entry,
    ...(taskId === undefined ? {} : { taskId: taskId as string }),
    ...(mcpServer === undefined ? {} : { mcpServer: mcpServer as string }),
  };
}

function revivePairing(raw: unknown): Pairing | null | undefined {
  if (raw === null) {
    return null;
  }
  if (!Array.isArray(raw) || raw.length !== 3 || !raw.every(isNonNegativeInt)) {
    return undefined;
  }
  const [step, calls, answered] = raw as [number, number, number];
  return { step, calls, answered };
}

function reviveStringList(raw: unknown, max: number): Array<string> | null {
  if (!Array.isArray(raw) || raw.length > max) {
    return null;
  }
  const result: Array<string> = [];
  for (const item of raw) {
    if (typeof item !== "string" || item === "") {
      return null;
    }
    result.push(item);
  }
  return result;
}

function reviveTodos(raw: unknown): Array<TodoItem> | null {
  if (!Array.isArray(raw) || raw.length > TODOS_MAX) {
    return null;
  }
  const todos: Array<TodoItem> = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return null;
    }
    const { content, status } = item as Record<string, unknown>;
    if (typeof content !== "string" || content === "" || !TODO_STATUSES.has(status)) {
      return null;
    }
    todos.push({ content, status: status as TodoStatus });
  }
  return todos;
}

function reviveTokens(raw: unknown): SessionTokenUsage | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const { inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens } = raw as Record<
    string,
    unknown
  >;
  if (
    !isNonNegativeInt(inputTokens) ||
    !isNonNegativeInt(outputTokens) ||
    !isNonNegativeInt(cacheCreationTokens) ||
    !isNonNegativeInt(cacheReadTokens)
  ) {
    return null;
  }
  return { inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens };
}

/** Rebuild state from {@link serializeState}'s output, or null when `raw` is not that shape. */
function reviveState(raw: unknown): AntigravityScanState | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const { calls, pairing, todos, skills, mcpServers, mcpErrors, compactions, tokens } =
    raw as Record<string, unknown>;
  if (!Array.isArray(calls) || calls.length > TOOLS_DISPLAY_MAX || !isNonNegativeInt(compactions)) {
    return null;
  }
  const revivedPairing = revivePairing(pairing);
  const revivedTodos = reviveTodos(todos);
  const revivedSkills = reviveStringList(skills, SESSION_LIST_MAX);
  const revivedMcpServers = reviveStringList(mcpServers, SESSION_LIST_MAX);
  const revivedMcpErrors = reviveStringList(mcpErrors, SESSION_LIST_MAX);
  const revivedTokens = reviveTokens(tokens);
  if (
    revivedPairing === undefined ||
    revivedTodos === null ||
    revivedSkills === null ||
    revivedMcpServers === null ||
    revivedMcpErrors === null ||
    revivedTokens === null
  ) {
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
  return {
    calls: revivedCalls,
    pairing: revivedPairing,
    todos: revivedTodos,
    skills: revivedSkills,
    mcpServers: revivedMcpServers,
    mcpErrors: revivedMcpErrors,
    compactions,
    tokens: revivedTokens,
  };
}

/** What Antigravity's interpreter finalizes a scan into, without the cursor's verdict. */
interface AntigravityTranscriptReading {
  /** The newest calls, oldest first, at most `TOOLS_DISPLAY_MAX`. */
  tools: Array<ToolEntry>;
  /** Latest step checklist published via `update_steps`. */
  todos: Array<TodoItem>;
  /** Session-level facts folded from the same transcript pass. */
  session: SessionInfo;
}

/**
 * What one call to {@link scanAntigravityTranscript} saw. `caughtUp` means what it means for
 * Claude's scan (`ClaudeTranscriptScan` in `src/session/claudeTranscript.ts`): until it holds,
 * readings describe only the file's head. With no transcript to scan, readings are empty and
 * `caughtUp` is true.
 */
export interface AntigravityTranscriptScan extends AntigravityTranscriptReading {
  caughtUp: boolean;
}

/**
 * Antigravity's record fold as a transcript-cursor interpreter, persisting under the
 * `antigravity-transcript-scan` reading. Its rules, observed and chosen, are stated in this
 * module's header. Bump the version when the cursor's fields or `SerializedState` change, or when
 * a fold fix leaves persisted state wrong (a bump clears the cache, nothing migrates).
 *
 * `mcpServerNames` is called for each eager MCP call the fold meets, and never without one.
 */
export function antigravityTranscriptInterpreter(
  mcpServerNames: () => Iterable<string> = () => [],
): TranscriptInterpreter<AntigravityScanState, AntigravityTranscriptReading> {
  const { name, ownerTtlMs } = READINGS.antigravityTranscriptScan;
  return {
    reading: { name, ownerTtlMs, version: 3 },
    initial: freshState,
    apply: (state, line, now) => {
      applyRecord(state, line, now, mcpServerNames);
    },
    beforePublish: () => {},
    serialize: serializeState,
    revive: reviveState,
    finalize: (state) => ({
      tools: state.calls.map(({ entry }) => ({ ...entry })),
      todos: state.todos.map((todo) => ({ ...todo })),
      session: {
        ...emptySessionInfo(),
        skills: [...state.skills],
        mcpServers: [...state.mcpServers],
        mcpErrors: [...state.mcpErrors],
        compactions: state.compactions,
        tokens: { ...state.tokens },
      },
    }),
  };
}

/** A conversation id that can name a directory under `brain/`: observed ids are UUIDs. */
const CONVERSATION_ID = /^[A-Za-z0-9-]+$/u;

/**
 * Where Antigravity keeps a conversation's compact transcript, under the app data directory
 * `antigravityDefinition.settingsPath` (`src/install/antigravity.ts`) uses. Null without a home
 * directory, or for an id that could leave `brain/` or is empty, as the docs
 * (https://antigravity.google/docs/cli/statusline, "Available JSON fields") give it before the
 * first conversation starts.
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
 * Read an Antigravity conversation's tools, todos, and session summary, on the same per-call
 * budget as Claude's scan.
 *
 * The transcript is the payload's `transcript_path` when that is a file. Otherwise it is the app
 * data copy named by `conversation_id`, at {@link appDataTranscriptPath}. With neither, nothing is
 * scanned. The MCP config files, the workspace's being the one under `options.cwd`, are read once,
 * and only when new records hold an eager MCP call.
 */
export function scanAntigravityTranscript(
  snapshot: Pick<HudSnapshot, "transcriptPath" | "conversationId">,
  options: TranscriptCursorOptions & { readonly cwd: string },
): AntigravityTranscriptScan {
  const runtime = options.runtime ?? getDefaultPlatformRuntime();
  let servers: ReadonlyMap<string, boolean> | undefined;
  const interpreter = antigravityTranscriptInterpreter(() => {
    servers ??= antigravityMcpServers(options.cwd, runtime);
    return servers.keys();
  });
  let scan = scanTranscript(interpreter, snapshot.transcriptPath, options);
  if (!scan) {
    const fallback = appDataTranscriptPath(antigravityAppDataDir(runtime), snapshot.conversationId);
    if (fallback) {
      scan = scanTranscript(interpreter, fallback, options);
    }
  }
  return scan
    ? { ...scan.reading, caughtUp: scan.caughtUp }
    : { tools: [], todos: [], session: emptySessionInfo(), caughtUp: true };
}
