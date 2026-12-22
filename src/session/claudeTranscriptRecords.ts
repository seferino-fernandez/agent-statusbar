/**
 * Claude Code's transcript records: the wire shapes the fold reads and their normalization.
 *
 * Transcript content is untrusted and lands directly in a terminal. Display text goes through
 * `activityText.ts`, which Antigravity's interpreter shares.
 */

import { clipCommandTarget, normalizeActivityName } from "./activityText";
import type { TodoStatus } from "./types";

const MCP_TOOL_NAME_PATTERN = /^mcp__(.+?)__(.+)$/;
const MESSAGE_ID_MAX_LEN = 128;

export interface ContentBlock {
  type?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
}

export interface TranscriptLine {
  timestamp?: string;
  type?: string;
  subtype?: string;
  operation?: string;
  content?: string;
  slug?: string;
  customTitle?: string;
  permissionMode?: string;
  message?: {
    id?: unknown;
    /** Usually content blocks, but slash-command records store a raw string. */
    content?: Array<ContentBlock> | string;
    model?: unknown;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
  toolUseResult?: {
    /** An Agent call's result: `true` when the agent was launched in the background. */
    isAsync?: unknown;
    resolvedModel?: unknown;
    /** TaskCreate's result: the id Claude Code assigned, which every later TaskUpdate names. */
    task?: { id?: unknown };
  };
  compactMetadata?: {
    postTokens?: number;
  };
}

export function normalizeTokenCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.trunc(value));
}

export function normalizeMessageId(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= MESSAGE_ID_MAX_LEN
    ? value
    : null;
}

export function normalizeModel(value: unknown): string | undefined {
  return normalizeActivityName(value);
}

export function extractMcpServerName(toolName: string): string | undefined {
  if (!toolName.startsWith("mcp__")) {
    return undefined;
  }
  const match = MCP_TOOL_NAME_PATTERN.exec(toolName);
  return match ? normalizeActivityName(match[1]) : undefined;
}

function extractTarget(toolName: string, input?: Record<string, unknown>): string | undefined {
  if (!input) {
    return undefined;
  }
  switch (toolName) {
    case "Read":
    case "Write":
    case "Edit":
      return normalizeActivityName(input.file_path ?? input.path);
    case "Glob":
    case "Grep":
      return normalizeActivityName(input.pattern);
    case "Skill":
      return normalizeActivityName(input.skill);
    case "Bash": {
      if (typeof input.command !== "string") {
        return undefined;
      }
      return normalizeActivityName(clipCommandTarget(input.command));
    }
    default:
      return undefined;
  }
}

export { extractTarget };

export function normalizeTaskStatus(status: unknown): TodoStatus | null {
  if (typeof status !== "string") {
    return null;
  }
  switch (status) {
    case "pending":
    case "not_started":
      return "pending";
    case "in_progress":
    case "running":
      return "in_progress";
    case "completed":
    case "complete":
    case "done":
      return "completed";
    default:
      return null;
  }
}

/** A task id as the task map keys it, or null when the record's value cannot be one. */
export function taskIdKey(value: unknown): string | null {
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

/**
 * The display text a task record carries: its subject when it has one, else its description.
 *
 * TaskCreate and TaskUpdate name a task the same way, and both treat an empty subject as absent
 * rather than as an empty title.
 */
export function taskContentText(input: Record<string, unknown>): string | undefined {
  const subject = typeof input.subject === "string" ? input.subject : "";
  const description = typeof input.description === "string" ? input.description : "";
  return normalizeActivityName(subject || description);
}

/** Parse one JSONL record, or null when it is malformed or is not a JSON object. */
export function parseTranscriptRecord(line: string): TranscriptLine | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value;
}

/** The record's own timestamp, or null when it carries none the scanner can use. */
export function entryTimestamp(entry: TranscriptLine): Date | null {
  const parsed = entry.timestamp ? new Date(entry.timestamp) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
}

/**
 * The record type Claude Code writes to replay an API request body. Its `message.content` re-sends
 * earlier `tool_use` and `tool_result` blocks, so a fold that read them would reopen calls whose
 * results it has already seen. It carries no usage and no timestamp.
 */
export const API_REQUEST_BLOB = "api-request-blob";
