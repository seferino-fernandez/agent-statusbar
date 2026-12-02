/**
 * Activity display text shared by every transcript interpreter.
 *
 * Transcript content is untrusted and lands directly in a terminal, so each interpreter passes the
 * names and targets it publishes through the same normalization and the same bounds. Sanitization
 * is `src/text/sanitize.ts`'s; this module only chooses its mode and the column budgets. Claude's
 * interpreter (`claudeTranscript.ts`) and Antigravity's (`antigravityTranscript.ts`) both import
 * from here, and neither imports the other.
 */

import { columns, truncateColumns } from "../text/ansi";
import { sanitizeDisplayText } from "../text/sanitize";

/** Tool calls surfaced to widgets. */
export const TOOLS_DISPLAY_MAX = 20;

const ACTIVITY_NAME_MAX_COLUMNS = 64;
/** Columns a command activity preview may take: 30 of command text and the `…` that marks a cut. */
const COMMAND_TARGET_MAX_COLUMNS = 31;

/**
 * Display text for an activity's name, target or label: width-preserving `space` sanitization,
 * trimmed, clipped to 64 columns. Undefined for a non-string or for text that sanitizes to nothing.
 */
export function normalizeActivityName(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const sanitized = sanitizeDisplayText(value, { mode: "space" }).trim();
  if (!sanitized) {
    return undefined;
  }
  return truncateColumns(sanitized, ACTIVITY_NAME_MAX_COLUMNS, "…");
}

/** A tool's display name: `strip` sanitization, trimmed, clipped to 64 columns, `tool` when empty. */
export function normalizeToolName(value: string): string {
  const sanitized = sanitizeDisplayText(value, { mode: "strip" }).trim();
  if (!sanitized) {
    return "tool";
  }
  return truncateColumns(sanitized, ACTIVITY_NAME_MAX_COLUMNS, "…");
}

/**
 * A shell command as a tool's target: every whitespace run collapsed to one space, trimmed, and
 * clipped to 30 columns of command text plus `…` when it is longer. Undefined when nothing is left.
 * The result still goes through {@link normalizeActivityName} before it is published.
 */
export function clipCommandTarget(command: string): string | undefined {
  const cmd = command.replaceAll(/\s+/g, " ").trim();
  if (!cmd) {
    return undefined;
  }
  return columns(cmd) > COMMAND_TARGET_MAX_COLUMNS
    ? `${truncateColumns(cmd, COMMAND_TARGET_MAX_COLUMNS - columns("…")).trimEnd()}…`
    : cmd;
}
