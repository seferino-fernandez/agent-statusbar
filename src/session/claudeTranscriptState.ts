/**
 * Claude's transcript scanner state: the `ScanState` the fold accumulates, the caps that bound it,
 * and its serialization for the cursor (Dates become ISO strings; Maps and Sets become arrays).
 *
 * The scanner's accumulated state (`ScanState`) has to survive between renders, so everything
 * in it is bounded: it is persisted and reloaded on every render, from untrusted input.
 */

import { TOOLS_DISPLAY_MAX } from "./activityText";
import { normalizeMessageId } from "./claudeTranscriptRecords";
import { normalizeAgentStatus } from "./types";
import type { AgentEntry, AgentStatus, SessionTokenUsage, TodoItem, ToolEntry } from "./types";

/**
 * Retained tool/agent calls. Larger than what is ever displayed because a `tool_result` can
 * arrive many records after its `tool_use`, and the entry must still be in the map to be
 * marked complete.
 */
export const TOOL_MAP_MAX = 200;
export const AGENT_MAP_MAX = 100;
/** Task state retained from the TaskCreate/TaskUpdate protocol. */
export const TODO_LIST_MAX = 200;
/** Distinct names retained for the skills / MCP activity lines. */
export const NAME_SET_MAX = 64;
/**
 * Message IDs retained for token de-duplication.
 *
 * The defect the map guards against (a re-log of the same message id after it has been evicted)
 * does not depend on session length at all; it depends on the DISTANCE between an id's first and
 * last log, so the cap is sized against that distance, not against the distinct assistant message
 * ids a whole session sees. That distance was measured across a local corpus of about 780 real
 * Claude Code transcripts. Snapshot 2026-08-28: ~780 transcripts, ~232K records, ~95K
 * usage-bearing; global max 365 (usage-bearing indices 95 to 460), p99 4, p90 2, p50 1. The corpus
 * is live session data and grows, so the counts are approximate; only the 365 maximum is
 * load-bearing. 1024 is ~2.8x the worst observed re-log
 * distance, margin enough that a slightly longer real session does not reopen the defect, while
 * every retained id is one more the map persists and a resumed scan reloads. If this bound is ever
 * exceeded, the failure mode is an occasional off-by-one in a displayed token count, not a
 * correctness failure elsewhere.
 */
export const USAGE_BY_MESSAGE_MAX = 1024;
/** Pending background-agent completions. */
export const QUEUE_COMPLETIONS_MAX = 200;

/**
 * How long a background agent is shown as running with no completion record.
 *
 * Claude Code writes that record when the agent ends, so an agent whose session exited first never
 * gets one and would count up for the rest of a resumed session. Six hours is far longer than an
 * agent's usual run.
 */
export const BACKGROUND_AGENT_MAX_MS = 6 * 60 * 60 * 1000;

/** How one background agent ended, from its queue-operation record. */
export interface QueueCompletion {
  readonly at: Date;
  readonly status: AgentStatus;
}

/** Subagent calls surfaced to widgets. */
export const AGENTS_DISPLAY_MAX = 10;

export interface ScanState {
  tools: Map<string, ToolEntry>;
  agents: Map<string, AgentEntry>;
  todos: Array<TodoItem>;
  taskIdToIndex: Map<string, number>;
  skills: Set<string>;
  mcpServers: Set<string>;
  mcpErrors: Set<string>;
  /** toolUseId to a background agent's true end, from queue-operation records. */
  queueCompletions: Map<string, QueueCompletion>;
  compactions: number;
  tokens: SessionTokenUsage;
  usageByMessageId: Map<string, SessionTokenUsage>;
  /** Fingerprint of the previous record's usage, for the no-message-id dedup fallback. */
  lastUsageKey?: string;
  /** Title set explicitly via /rename. Wins over the generated slug. */
  customTitle?: string;
  /** Slug the harness generated for the session. */
  slug?: string;
  /** Most recent permission mode logged by the harness. Absent from the status-line payload. */
  permissionMode?: string;
}

export function freshScanState(): ScanState {
  return {
    tools: new Map(),
    agents: new Map(),
    todos: [],
    taskIdToIndex: new Map(),
    skills: new Set(),
    mcpServers: new Set(),
    mcpErrors: new Set(),
    queueCompletions: new Map(),
    compactions: 0,
    tokens: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    usageByMessageId: new Map(),
  };
}

/** Insert into an insertion-ordered map, evicting the oldest key once `max` is exceeded. */
export function setBounded<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  if (!map.has(key) && map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

/** Add to an insertion-ordered set, evicting the oldest member once `max` is exceeded. */
export function addBounded(set: Set<string>, value: string, max: number): void {
  if (!set.has(value) && set.size >= max) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  set.add(value);
}

/**
 * Append one task while keeping the parallel id-to-index map aligned with the bounded list.
 *
 * TaskCreate only ever appends, so evicting the oldest task is part of insertion, and every
 * retained index moves left with it.
 */
export function appendBoundedTodo(state: ScanState, todo: TodoItem): void {
  if (state.todos.length >= TODO_LIST_MAX) {
    state.todos.shift();
    for (const [taskId, index] of state.taskIdToIndex) {
      if (index === 0) {
        state.taskIdToIndex.delete(taskId);
      } else {
        state.taskIdToIndex.set(taskId, index - 1);
      }
    }
  }
  state.todos.push(todo);
}

interface SerializedTool extends Omit<ToolEntry, "startTime" | "endTime"> {
  startTime: string;
  endTime?: string;
}

interface SerializedAgent extends Omit<AgentEntry, "startTime" | "endTime"> {
  startTime?: string;
  endTime?: string;
}

/**
 * One entry of the usage dedup window, stored positionally so a 1,024-id window does not repeat
 * four key names per id: the message id, then its input, output, cache-creation and cache-read
 * high-water marks.
 */
type SerializedMessageUsage = [
  messageId: string,
  inputTokens: number,
  outputTokens: number,
  cacheCreationTokens: number,
  cacheReadTokens: number,
];

interface SerializedScanState {
  tools: Array<[string, SerializedTool]>;
  agents: Array<[string, SerializedAgent]>;
  todos: Array<TodoItem>;
  taskIdToIndex: Array<[string, number]>;
  skills: Array<string>;
  mcpServers: Array<string>;
  mcpErrors: Array<string>;
  queueCompletions: Array<[toolUseId: string, at: string, status: string]>;
  compactions: number;
  tokens: SessionTokenUsage;
  usageByMessageId: Array<SerializedMessageUsage>;
  lastUsageKey?: string;
  customTitle?: string;
  slug?: string;
  permissionMode?: string;
}

/**
 * Would `finalize` (in `claudeTranscript.ts`) still show this call as running? Only then can a new
 * record still change what it shows: a result, or a queue completion, closes it.
 *
 * A foreground agent's `tool_result` sets `endTime` but leaves `status` at `running`; finalize
 * completes it. This one predicate decides both that and what the cursor keeps, so the two can
 * never disagree.
 */
export function isStillOpen(entry: { status: string; endTime?: Date }): boolean {
  return entry.status === "running" && entry.endTime === undefined;
}

/**
 * The entries of an insertion-ordered map the cursor must keep: every one still open, plus the
 * newest `tail`, in their original order.
 *
 * `finalize` (in `claudeTranscript.ts`) never shows more than the newest `tail` entries, and an
 * open entry is the only older one a new record can still update, so the rest can be dropped
 * without changing what a resumed scan shows. The in-memory map keeps its own larger bound during a scan. Two known,
 * accepted differences from an uninterrupted scan follow from the smaller resumed map:
 * - the in-memory eviction at the map's bound happens later after a resume, so a very old open
 *   entry can still be closed when an uninterrupted scan had already evicted it;
 * - a re-logged `tool_use` or `tool_result` addressing a closed entry beyond the tail finds it
 *   dropped: a re-logged `tool_use` appends a new running row instead of overwriting the old one
 *   in place, and a re-logged MCP `tool_result` leaves `mcpErrors` unchanged where an
 *   uninterrupted scan would add or clear that server.
 */
function persistedEntries<V extends { status: string; endTime?: Date }>(
  map: Map<string, V>,
  tail: number,
): Array<[string, V]> {
  const firstOfTail = map.size - tail;
  const kept: Array<[string, V]> = [];
  let index = 0;
  for (const [id, entry] of map) {
    if (index >= firstOfTail || isStillOpen(entry)) {
      kept.push([id, entry]);
    }
    index++;
  }
  return kept;
}

export function serializeScanState(state: ScanState): SerializedScanState {
  return {
    tools: persistedEntries(state.tools, TOOLS_DISPLAY_MAX).map(([id, tool]) => [
      id,
      { ...tool, startTime: tool.startTime.toISOString(), endTime: tool.endTime?.toISOString() },
    ]),
    agents: persistedEntries(state.agents, AGENTS_DISPLAY_MAX).map(([id, agent]) => [
      id,
      {
        ...agent,
        startTime: agent.startTime?.toISOString(),
        endTime: agent.endTime?.toISOString(),
      },
    ]),
    todos: state.todos.map((todo) => ({ ...todo })),
    taskIdToIndex: Array.from(state.taskIdToIndex),
    skills: Array.from(state.skills),
    mcpServers: Array.from(state.mcpServers),
    mcpErrors: Array.from(state.mcpErrors),
    queueCompletions: Array.from(state.queueCompletions, ([id, { at, status }]) => [
      id,
      at.toISOString(),
      status,
    ]),
    compactions: state.compactions,
    tokens: { ...state.tokens },
    usageByMessageId: Array.from(state.usageByMessageId, ([id, usage]) => [
      id,
      usage.inputTokens,
      usage.outputTokens,
      usage.cacheCreationTokens,
      usage.cacheReadTokens,
    ]),
    lastUsageKey: state.lastUsageKey,
    customTitle: state.customTitle,
    slug: state.slug,
    permissionMode: state.permissionMode,
  };
}

function reviveDate(value: unknown): Date | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Revive the retained tool calls, dropping any whose start time did not survive the round trip. */
function reviveToolCalls(state: ScanState, raw: SerializedScanState): void {
  for (const [id, tool] of raw.tools) {
    const startTime = reviveDate(tool.startTime);
    if (!startTime) {
      continue;
    }
    state.tools.set(id, {
      ...tool,
      startTime,
      endTime: tool.endTime === undefined ? undefined : reviveDate(tool.endTime),
    });
  }
}

/** Revive the retained subagents, on the same terms as the tool calls. */
function reviveSubagents(state: ScanState, raw: SerializedScanState): void {
  for (const [id, agent] of raw.agents) {
    const startTime = reviveDate(agent.startTime);
    if (!startTime) {
      continue;
    }
    state.agents.set(id, {
      ...agent,
      startTime,
      endTime: agent.endTime === undefined ? undefined : reviveDate(agent.endTime),
    });
  }
}

/** Revive the pending background-agent completions, skipping any this build could not have written. */
function reviveQueueCompletions(state: ScanState, raw: SerializedScanState): void {
  for (const [id, rawAt, rawStatus] of raw.queueCompletions) {
    const at = reviveDate(rawAt);
    const status = normalizeAgentStatus(rawStatus);
    if (at && status) {
      state.queueCompletions.set(id, { at, status });
    }
  }
}

/** Is this a task-id entry whose recorded index still addresses a retained todo? */
function validSerializedTaskId(
  entry: unknown,
  droppedTodos: number,
  rawTodoCount: number,
): entry is [string, number] {
  if (!Array.isArray(entry) || entry.length !== 2) {
    return false;
  }
  const taskId: unknown = entry[0];
  const index: unknown = entry[1];
  return (
    typeof taskId === "string" &&
    typeof index === "number" &&
    Number.isInteger(index) &&
    index >= droppedTodos &&
    index < rawTodoCount
  );
}

/**
 * Revive the todo list and its task-id index together.
 *
 * A cache holding more than {@link TODO_LIST_MAX} todos is trimmed from the front, so every
 * retained index moves left by however many were dropped: the same shift
 * {@link appendBoundedTodo} makes during a scan, applied once on load.
 */
function reviveTaskList(state: ScanState, raw: SerializedScanState): void {
  const rawTodos = raw.todos;
  const droppedTodos = Math.max(0, rawTodos.length - TODO_LIST_MAX);
  state.todos = rawTodos.slice(droppedTodos).map((todo) => ({ ...todo }));
  for (const entry of raw.taskIdToIndex) {
    if (!validSerializedTaskId(entry, droppedTodos, rawTodos.length)) {
      continue;
    }
    setBounded(state.taskIdToIndex, entry[0], entry[1] - droppedTodos, TODO_LIST_MAX);
  }
}

/**
 * Revive the bounded name sets. A cached state must carry every field; a shape change bumps the
 * reading version.
 */
function reviveNameSets(state: ScanState, raw: SerializedScanState): void {
  state.skills = new Set(raw.skills);
  state.mcpServers = new Set(raw.mcpServers);
  state.mcpErrors = new Set(raw.mcpErrors);
}

/**
 * Revive the per-message usage high-water marks.
 *
 * Returns false for a mis-shaped entry rather than skipping it: a bad usage row would skew the
 * session's token totals, so the whole cache is rejected and the transcript rescanned.
 */
function reviveMessageUsage(state: ScanState, raw: SerializedScanState): boolean {
  const map = state.usageByMessageId;
  for (const entry of raw.usageByMessageId) {
    if (!validSerializedMessageUsage(entry)) {
      return false;
    }
    const [messageId, inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens] = entry;
    const usage = { inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens };
    if (map.size < USAGE_BY_MESSAGE_MAX) {
      map.set(messageId, usage);
    } else {
      setBounded(map, messageId, usage, USAGE_BY_MESSAGE_MAX);
    }
  }
  return true;
}

/**
 * Validate that a cached state carries all required fields with correct types.
 * A missing or mis-typed field means the cache is stale and will be rescanned.
 */
function validateCacheShape(raw: unknown): raw is SerializedScanState {
  if (!raw || typeof raw !== "object") {
    return false;
  }
  const r = raw as Record<string, unknown>;
  return (
    Array.isArray(r.tools) &&
    Array.isArray(r.agents) &&
    Array.isArray(r.todos) &&
    Array.isArray(r.taskIdToIndex) &&
    Array.isArray(r.skills) &&
    Array.isArray(r.mcpServers) &&
    Array.isArray(r.mcpErrors) &&
    Array.isArray(r.queueCompletions) &&
    Array.isArray(r.usageByMessageId) &&
    typeof r.compactions === "number" &&
    typeof r.tokens === "object" &&
    r.tokens !== null
  );
}

/**
 * Rebuild state from cache. Returns null if the payload is not the shape we wrote, so a
 * corrupt or stale cache degrades to a full rescan rather than to wrong output.
 *
 * A cached state must carry every field; a shape change bumps the reading version,
 * which clears the cache.
 */
export function deserializeScanState(raw: unknown): ScanState | null {
  try {
    if (!validateCacheShape(raw)) {
      return null;
    }
    const state = freshScanState();

    reviveToolCalls(state, raw);
    reviveSubagents(state, raw);
    reviveQueueCompletions(state, raw);
    reviveTaskList(state, raw);
    reviveNameSets(state, raw);
    state.compactions = raw.compactions;
    state.tokens = { ...raw.tokens };
    if (!reviveMessageUsage(state, raw)) {
      return null;
    }
    state.lastUsageKey = raw.lastUsageKey;
    state.customTitle = raw.customTitle;
    state.slug = raw.slug;
    state.permissionMode = raw.permissionMode;

    return state;
  } catch {
    return null;
  }
}

/** Is this a usage tuple as written: a message id, then four finite, non-negative counts? */
function validSerializedMessageUsage(entry: unknown): entry is SerializedMessageUsage {
  if (!Array.isArray(entry) || entry.length !== 5 || normalizeMessageId(entry[0]) !== entry[0]) {
    return false;
  }
  const v1: unknown = entry[1];
  const v2: unknown = entry[2];
  const v3: unknown = entry[3];
  const v4: unknown = entry[4];
  return (
    typeof v1 === "number" &&
    Number.isFinite(v1) &&
    v1 >= 0 &&
    typeof v2 === "number" &&
    Number.isFinite(v2) &&
    v2 >= 0 &&
    typeof v3 === "number" &&
    Number.isFinite(v3) &&
    v3 >= 0 &&
    typeof v4 === "number" &&
    Number.isFinite(v4) &&
    v4 >= 0
  );
}
