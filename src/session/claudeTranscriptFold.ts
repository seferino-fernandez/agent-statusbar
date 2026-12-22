/**
 * Claude's per-record fold: how one transcript record changes the `ScanState`.
 *
 * It decides which blocks matter, how tool results pair with tool uses, and how the transcript's
 * repeated writes are de-duplicated. It also owns the queue-completion join that runs before the
 * cursor publishes.
 */

import { normalizeActivityName, normalizeToolName } from "./activityText";
import {
  API_REQUEST_BLOB,
  entryTimestamp,
  extractMcpServerName,
  extractTarget,
  normalizeMessageId,
  normalizeModel,
  normalizeTaskStatus,
  normalizeTokenCount,
  parseTranscriptRecord,
  taskContentText,
  taskIdKey,
} from "./claudeTranscriptRecords";
import type { ContentBlock, TranscriptLine } from "./claudeTranscriptRecords";
import {
  addBounded,
  AGENT_MAP_MAX,
  appendBoundedTodo,
  NAME_SET_MAX,
  QUEUE_COMPLETIONS_MAX,
  setBounded,
  TOOL_MAP_MAX,
  USAGE_BY_MESSAGE_MAX,
} from "./claudeTranscriptState";
import type { ScanState } from "./claudeTranscriptState";
import { isActiveAgentStatus, normalizeAgentStatus } from "./types";
import type { AgentEntry, SessionTokenUsage, TodoItem, ToolEntry } from "./types";

function resolveTaskIndex(
  taskId: unknown,
  taskIdToIndex: Map<string, number>,
  todos: Array<TodoItem>,
): number | null {
  const key = taskIdKey(taskId);
  if (key === null) {
    return null;
  }
  const mapped = taskIdToIndex.get(key);
  return mapped !== undefined && mapped < todos.length ? mapped : null;
}

/**
 * Fold one assistant message's reported usage into the session total.
 *
 * Claude Code writes the same API response to the transcript more than once, and the counts in
 * a repeat are cumulative rather than incremental. Tracking the high-water mark per message id
 * and adding only the delta keeps a re-logged response from being counted twice.
 */
function accumulateMessageUsage(
  usageByMessageId: Map<string, SessionTokenUsage>,
  messageId: string,
  current: SessionTokenUsage,
  total: SessionTokenUsage,
): void {
  const prior = usageByMessageId.get(messageId) ?? {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
  };

  total.inputTokens += Math.max(0, current.inputTokens - prior.inputTokens);
  total.outputTokens += Math.max(0, current.outputTokens - prior.outputTokens);
  total.cacheCreationTokens += Math.max(0, current.cacheCreationTokens - prior.cacheCreationTokens);
  total.cacheReadTokens += Math.max(0, current.cacheReadTokens - prior.cacheReadTokens);

  setBounded(
    usageByMessageId,
    messageId,
    {
      inputTokens: Math.max(prior.inputTokens, current.inputTokens),
      outputTokens: Math.max(prior.outputTokens, current.outputTokens),
      cacheCreationTokens: Math.max(prior.cacheCreationTokens, current.cacheCreationTokens),
      cacheReadTokens: Math.max(prior.cacheReadTokens, current.cacheReadTokens),
    },
    USAGE_BY_MESSAGE_MAX,
  );
}

/**
 * Record the skill and MCP-server names a tool call reveals.
 *
 * These are read off every `tool_use` regardless of which branch then claims it, because the
 * activity lines they feed are about what the session touched, not about what the scanner models.
 */
function noteToolProvenance(state: ScanState, name: string, block: ContentBlock): void {
  if (name === "Skill") {
    const skill = normalizeActivityName(block.input?.skill);
    if (skill) {
      addBounded(state.skills, skill, NAME_SET_MAX);
    }
  }

  const mcpServer = extractMcpServerName(name);
  if (mcpServer) {
    addBounded(state.mcpServers, mcpServer, NAME_SET_MAX);
  }
}

/**
 * Open a subagent row for an Agent call; it runs until its tool_result or queue record.
 *
 * The input rarely says which: agents run in the background unless told otherwise, and a call that
 * names no `run_in_background` learns it from its result ({@link completeSubagent}).
 */
function startSubagent(state: ScanState, id: string, block: ContentBlock, timestamp: Date): void {
  const input = block.input ?? {};
  const agent: AgentEntry = {
    id,
    type: normalizeActivityName(input.subagent_type) ?? "agent",
    model: normalizeModel(input.model),
    description: normalizeActivityName(input.description),
    status: "running",
    startTime: timestamp,
    background: input.run_in_background === true,
  };
  setBounded(state.agents, id, agent, AGENT_MAP_MAX);
}

/**
 * Append the pending task a TaskCreate announces, filed under its tool-use id.
 *
 * TaskCreate input carries neither an id nor a status: Claude Code assigns the id and reports it
 * with the result, where {@link adoptAssignedTaskId} re-files the task under it.
 */
function createTask(state: ScanState, id: string, block: ContentBlock): void {
  appendBoundedTodo(state, {
    content: taskContentText(block.input ?? {}) ?? "Untitled task",
    status: "pending",
  });
  state.taskIdToIndex.set(id, state.todos.length - 1);
}

/** Re-file a TaskCreate's task under the id its result reports, the one TaskUpdate addresses. */
function adoptAssignedTaskId(state: ScanState, toolUseId: string, assignedId: unknown): void {
  const key = taskIdKey(assignedId);
  const index = state.taskIdToIndex.get(toolUseId);
  if (key === null || index === undefined) {
    return;
  }
  state.taskIdToIndex.delete(toolUseId);
  state.taskIdToIndex.set(key, index);
}

/** Apply a TaskUpdate to whichever retained task its id still addresses. */
function updateTask(state: ScanState, block: ContentBlock): void {
  const input = block.input ?? {};
  const index = resolveTaskIndex(input.taskId, state.taskIdToIndex, state.todos);
  const todo = index === null ? undefined : state.todos[index];
  if (todo === undefined) {
    return;
  }

  const status = normalizeTaskStatus(input.status);
  if (status) {
    todo.status = status;
  }
  const content = taskContentText(input);
  if (content) {
    todo.content = content;
  }
}

/** Open a tool row for any call the scanner does not model as a subagent or as task state. */
function startToolCall(
  state: ScanState,
  id: string,
  name: string,
  block: ContentBlock,
  timestamp: Date,
): void {
  const tool: ToolEntry = {
    id,
    name: normalizeToolName(name),
    target: extractTarget(name, block.input),
    status: "running",
    startTime: timestamp,
  };
  setBounded(state.tools, id, tool, TOOL_MAP_MAX);
}

/**
 * Route one `tool_use` block to the state it belongs in.
 *
 * The tool's name is the whole dispatch: Agent opens a subagent, TaskCreate and TaskUpdate
 * maintain the todo list, and everything else is an ordinary tool call.
 */
function applyToolUse(
  state: ScanState,
  id: string,
  name: string,
  block: ContentBlock,
  timestamp: Date,
): void {
  noteToolProvenance(state, name, block);

  switch (name) {
    case "Agent":
      startSubagent(state, id, block, timestamp);
      return;
    case "TaskCreate":
      createTask(state, id, block);
      return;
    case "TaskUpdate":
      updateTask(state, block);
      return;
    default:
      startToolCall(state, id, name, block, timestamp);
  }
}

/** Close the tool call a `tool_result` answers, and track that MCP server's health. */
function completeToolCall(
  state: ScanState,
  toolUseId: string,
  timestamp: Date,
  isError?: boolean,
): void {
  const tool = state.tools.get(toolUseId);
  if (!tool) {
    return;
  }
  tool.status = isError ? "error" : "completed";
  tool.endTime = timestamp;

  const mcpServer = extractMcpServerName(tool.name);
  if (!mcpServer) {
    return;
  }
  // Only the most recent result per server matters, so a recovered server clears.
  if (isError) {
    addBounded(state.mcpErrors, mcpServer, NAME_SET_MAX);
  } else {
    state.mcpErrors.delete(mcpServer);
  }
}

/**
 * Close the subagent a `tool_result` answers, unless that result only says the agent was launched
 * in the background. An error is the agent's end wherever it was to run: one that never launched
 * gets no queue record to end it later.
 */
function completeSubagent(
  state: ScanState,
  toolUseId: string,
  timestamp: Date,
  isError?: boolean,
  result?: TranscriptLine["toolUseResult"],
): void {
  const agent = state.agents.get(toolUseId);
  if (!agent) {
    return;
  }
  // `resolvedModel` is what the subagent actually ran on; it beats the caller's request,
  // which is often an alias and is absent entirely when the subagent inherits the session model.
  const resolved = normalizeModel(result?.resolvedModel);
  if (resolved) {
    agent.model = resolved;
  }
  if (isError) {
    agent.status = "failed";
    agent.endTime = timestamp;
    return;
  }
  // Background agents keep running past their tool_result; their real completion comes
  // from a queue-operation record instead.
  if (result?.isAsync === true) {
    agent.background = true;
  }
  if (!agent.background) {
    agent.endTime = timestamp;
  }
}

function processContentBlock(
  block: ContentBlock,
  state: ScanState,
  timestamp: Date,
  /** `toolUseResult` from the enclosing record, if any. */
  toolUseResult?: TranscriptLine["toolUseResult"],
): void {
  if (
    block.type === "tool_use" &&
    block.id &&
    Object.hasOwn(block, "name") &&
    typeof block.name === "string"
  ) {
    applyToolUse(state, block.id, block.name, block, timestamp);
    return;
  }

  if (block.type === "tool_result" && block.tool_use_id) {
    completeToolCall(state, block.tool_use_id, timestamp, block.is_error);
    completeSubagent(state, block.tool_use_id, timestamp, block.is_error, toolUseResult);
    adoptAssignedTaskId(state, block.tool_use_id, toolUseResult?.task?.id);
  }
}

/**
 * Session naming and permission mode.
 *
 * An explicit /rename beats the generated slug. Claude Code omits the permission mode from the
 * status-line payload, so these records are the only source for it; they are a change log, so the
 * most recent one is the current mode.
 */
function applySessionMetadata(state: ScanState, entry: TranscriptLine): void {
  if (entry.type === "custom-title" && typeof entry.customTitle === "string") {
    state.customTitle = normalizeActivityName(entry.customTitle);
  } else if (typeof entry.slug === "string") {
    state.slug = normalizeActivityName(entry.slug);
  }

  if (entry.type === "permission-mode" && typeof entry.permissionMode === "string") {
    state.permissionMode = normalizeActivityName(entry.permissionMode);
  }
}

/**
 * Fold an assistant record's reported usage into the session total.
 *
 * Every record is offered here, because any record that is not a usage-bearing assistant message
 * breaks the consecutive-usage fingerprint chain: the dedup fallback for responses logged with
 * no message id.
 */
function applyUsageRecord(state: ScanState, entry: TranscriptLine): void {
  const message = entry.message;
  if (entry.type !== "assistant" || !message?.usage) {
    state.lastUsageKey = undefined;
    return;
  }

  const usage = message.usage;
  const current: SessionTokenUsage = {
    inputTokens: normalizeTokenCount(usage.input_tokens),
    outputTokens: normalizeTokenCount(usage.output_tokens),
    cacheCreationTokens: normalizeTokenCount(usage.cache_creation_input_tokens),
    cacheReadTokens: normalizeTokenCount(usage.cache_read_input_tokens),
  };

  const messageId = normalizeMessageId(message.id);
  if (messageId !== null) {
    state.lastUsageKey = undefined;
    accumulateMessageUsage(state.usageByMessageId, messageId, current, state.tokens);
    return;
  }

  // No id to key on: fall back to skipping an identical run of consecutive records.
  const key = `${current.inputTokens}|${current.outputTokens}|${current.cacheCreationTokens}|${current.cacheReadTokens}`;
  if (key !== state.lastUsageKey) {
    state.tokens.inputTokens += current.inputTokens;
    state.tokens.outputTokens += current.outputTokens;
    state.tokens.cacheCreationTokens += current.cacheCreationTokens;
    state.tokens.cacheReadTokens += current.cacheReadTokens;
  }
  state.lastUsageKey = key;
}

/**
 * Record a background agent's real end: when, and how.
 *
 * Its tool_result is written at launch, not at completion; the enqueue record is what carries the
 * finish time and, in `<status>`, the outcome. A record naming no outcome this build knows still
 * says the agent ended, so it counts as completed.
 */
function applyQueueCompletion(
  state: ScanState,
  entry: TranscriptLine,
  recordedAt: Date | null,
): void {
  if (
    entry.type !== "queue-operation" ||
    entry.operation !== "enqueue" ||
    typeof entry.content !== "string"
  ) {
    return;
  }
  const toolUseId = entry.content.match(/<tool-use-id>([^<]+)<\/tool-use-id>/)?.[1];
  if (toolUseId && recordedAt) {
    const reported = normalizeAgentStatus(entry.content.match(/<status>([^<]+)<\/status>/)?.[1]);
    const status = reported === null || isActiveAgentStatus(reported) ? "completed" : reported;
    setBounded(
      state.queueCompletions,
      toolUseId,
      { at: recordedAt, status },
      QUEUE_COMPLETIONS_MAX,
    );
  }
}

/** Walk one record's content blocks, skipping anything that is not a block object. */
function processRecordContent(state: ScanState, entry: TranscriptLine, timestamp: Date): void {
  const content = entry.message?.content;
  if (!Array.isArray(content)) {
    return;
  }
  for (const block of content) {
    if (typeof block !== "object" || block === null || Array.isArray(block)) {
      continue;
    }
    processContentBlock(block, state, timestamp, entry.toolUseResult);
  }
}

function processLine(line: string, state: ScanState, fallbackTime: Date): void {
  const entry = parseTranscriptRecord(line);
  if (!entry) {
    // A malformed line or an unexpected JSON shape is skipped, but it breaks the
    // consecutive-usage fingerprint chain.
    state.lastUsageKey = undefined;
    return;
  }

  const recordedAt = entryTimestamp(entry);
  const timestamp = recordedAt ?? fallbackTime;

  applySessionMetadata(state, entry);
  applyUsageRecord(state, entry);

  // Both /compact and auto-compaction emit this marker.
  if (entry.type === "system" && entry.subtype === "compact_boundary" && recordedAt) {
    state.compactions += 1;
  }

  applyQueueCompletion(state, entry, recordedAt);
  if (entry.type !== API_REQUEST_BLOB) {
    processRecordContent(state, entry, timestamp);
  }
}

/** Claude's fold of one record boundary: `null` is a gap, and it breaks the usage chain too. */
export function applyRecord(state: ScanState, record: string | null, now: Date): void {
  if (record === null) {
    // A blank line, or the end of an oversized line the cursor could not hand over as a record:
    // no record, but it breaks the consecutive-usage fingerprint chain all the same.
    state.lastUsageKey = undefined;
    return;
  }
  processLine(record, state, now);
}

/**
 * Background agents complete on their queue record, not their tool_result, so their completion
 * lives in `queueCompletions` and must be written onto the agent itself to become durable.
 *
 * A pure map-join: it reads `queueCompletions` and writes only `endTime`/`status` onto matching
 * background agents. It holds no accumulator, deletes nothing, and guards on no prior status, so
 * running it twice is a no-op by value.
 *
 * This is Claude's `beforePublish`, so it runs before the cursor publishes, never after.
 * `serializeScanState` snapshots each agent by value, so a completion joined only in `finalize`
 * (which runs after publish) is written to no cache and must be re-derived from `queueCompletions`
 * on every later scan. That map is a 200-entry FIFO ring: once an agent's entry ages out, the join
 * input is gone for good and the agent is frozen at `status: "running"` with no `endTime`, which
 * widgets/catalog/agents.ts renders as a timer ticking upward forever. Joining before the publish
 * makes the final status durable in the agent itself, the way a foreground agent's endTime
 * already is.
 */
export function joinQueueCompletions(state: ScanState): void {
  for (const [toolUseId, { at, status }] of state.queueCompletions) {
    const agent = state.agents.get(toolUseId);
    if (agent?.background) {
      agent.endTime = at;
      agent.status = status;
    }
  }
}
