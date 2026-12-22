import { subagentStatusKey } from "../text/format";

/**
 * Lifecycle summary attached to activity entries by the transcript scanners and the Antigravity
 * activity collector. Widgets use it to distinguish in-flight work from terminal
 * outcomes; agent entries use only the non-error outcomes.
 */
export type ActivityStatus = "running" | "completed" | "error";

/**
 * Lifecycle summary for subagent entries. Both agents report `running`, `completed`, `failed` and
 * `killed` (`stopped`); only Antigravity also reports `waiting` (awaiting approval).
 */
export type AgentStatus = "running" | "waiting" | "completed" | "failed" | "killed";

/**
 * Normalize a raw subagent status spelling through `SUBAGENT_STATUSES`, or `null` when unknown.
 */
export function normalizeAgentStatus(raw: string | undefined): AgentStatus | null {
  const key = subagentStatusKey(raw);
  if (key === null) {
    return null;
  }
  return key === "done" ? "completed" : key;
}

/** Whether a subagent status represents in-flight work (`running` or `waiting`). */
export function isActiveAgentStatus(status: AgentStatus | undefined): boolean {
  return status === "running" || status === "waiting";
}

/**
 * Summary of one transcript tool invocation, published by Claude's or Antigravity's transcript
 * scanner. The identity joins invocation and result records, status drives the tools widget, and
 * the timing fields retain lifecycle facts; the optional target is the compact display subject
 * derived from the call input.
 */
export interface ToolEntry {
  id: string;
  name: string;
  /** Short human-readable object of the call: a file path, a glob, a truncated command. */
  target?: string;
  status: ActivityStatus;
  startTime: Date;
  endTime?: Date;
}

/**
 * Summary of one subagent invocation published by the Claude transcript scanner or Antigravity
 * activity collector. Claude always supplies `startTime` and `background`, with `startTime`
 * falling back to scan time when the record carries none; Antigravity supplies neither.
 */
export interface AgentEntry {
  id: string;
  /** Subagent type as invoked, e.g. "Explore", "general-purpose". */
  type: string;
  model?: string;
  description?: string;
  status: AgentStatus;
  startTime?: Date;
  endTime?: Date;
  /** Background agents keep running past their tool_result, so they complete separately. */
  background?: boolean;
}

/**
 * Normalized lifecycle summary the Claude transcript scanner publishes for TaskCreate and
 * TaskUpdate records so widgets do not depend on provider-specific status spellings.
 */
export type TodoStatus = "pending" | "in_progress" | "completed";

/**
 * Summary of one retained Claude transcript todo or task published by the transcript scanner.
 * Its content and normalized status reflect the latest record the scan applied to that item.
 */
export interface TodoItem {
  content: string;
  status: TodoStatus;
}

/**
 * Provider-neutral recent-work summary published by the activity collector for tools, agents,
 * and todos widgets. Claude supplies a transcript scan; Antigravity supplies tools and todos from
 * its own transcript scan and agents from the payload's verified `subagents[]`.
 */
export interface Activity {
  /** Most recent tool calls, oldest first. Bounded when the provider has that history. */
  tools: Array<ToolEntry>;
  /** Most recent subagent entries, oldest first. */
  agents: Array<AgentEntry>;
  /** The current todo list, when reported by the provider. */
  todos: Array<TodoItem>;
}

/**
 * Cumulative token accounting published from Claude assistant-message usage records by the
 * transcript scanner. Repeated writes are de-duplicated through a bounded window of 1,024 message
 * IDs; ID-less records use a consecutive-only fallback before these totals reach session widgets.
 */
export interface SessionTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

/**
 * Transcript-derived session summary published by the session collector from each provider's
 * shared transcript scanner. Claude populates all fields; Antigravity populates skills, MCP
 * servers/errors, compactions, and cumulative token usage from `transcript.jsonl`.
 */
export interface SessionInfo {
  /** Distinct skills invoked this session. */
  skills: Array<string>;
  /** Distinct MCP servers contacted this session. */
  mcpServers: Array<string>;
  /** MCP servers whose most recent call returned an error. */
  mcpErrors: Array<string>;
  /** Number of context compactions, manual and automatic. */
  compactions: number;
  /** Cumulative token usage, de-duplicated across the transcript's repeated writes. */
  tokens: SessionTokenUsage;
  /** Output tokens per second, when it can be derived. */
  outputTokensPerSec?: number;
  /** Session slug or user-set title. Claude Code also sends this on stdin. */
  sessionName?: string;
  /**
   * Claude's current permission mode: `plan`, `acceptEdits`, `bypassPermissions`, `auto` or
   * `default`. Claude Code does not put this in the status-line payload, so the transcript is the
   * only source; Antigravity sends its equivalent as `cycle_mode` instead.
   */
  permissionMode?: string;
}

/**
 * Transcript-derived session metadata supplied by the `sessionMeta` collector (`outputTokensPerSec`,
 * `sessionName`, `permissionMode`). Only Claude Code's transcript carries these fields; keeping
 * them on a separate reading lets Antigravity skip transcript scans when a layout asks for
 * `execution_mode`, `session_name`, or `token_speed` alone.
 */
export type SessionMeta = Pick<
  SessionInfo,
  "outputTokensPerSec" | "sessionName" | "permissionMode"
>;

/**
 * Creates the no-transcript session summary used when the Claude scanner has no readable source.
 * Each call owns its mutable lists and nested token counters, so callers can populate the result
 * without sharing baseline state.
 */
export function emptySessionInfo(): SessionInfo {
  return {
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

/**
 * Creates the no-transcript activity summary used by the Claude scanner. Each call owns its tool,
 * agent, and todo lists so later collection cannot mutate another baseline.
 */
export function emptyActivity(): Activity {
  return { tools: [], agents: [], todos: [] };
}
