import { isPlainObject } from "../platform/primitives";
import { sanitizeDisplayText } from "../text/sanitize";
import type { HudSnapshot } from "./snapshot";

type WireObject = Readonly<Record<string, unknown>>;

export function object(value: unknown): WireObject | undefined {
  return isPlainObject(value) ? value : undefined;
}

export function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function boolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function stringArray(value: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((entry): entry is string => typeof entry === "string");
}

/** Half a point: what rounding to a whole percentage (Claude) can move a ratio by. */
const WHOLE_PERCENT_ROUNDING = 0.5;
/** Tighter tolerance for fractional percentages (Antigravity sends unrounded/2-decimal floats). */
const FLOAT_PERCENT_ROUNDING = 0.05;

/**
 * True when `usedPercentage` counts against a window other than `contextWindowSize`.
 *
 * Both Claude Code (since 2.1.336) and Antigravity CLI (observed in 1.5.30) can count
 * `used_percentage` against a smaller auto-compact / effective window that the payload does not
 * carry, while `context_window_size` stays the model's full window. Both compute the percentage
 * from `total_input_tokens` over that window (clamped to 0-100; whole-rounded on Claude,
 * fractional on Antigravity), so the two windows are the same one when `usedPercentage` is within
 * rounding of `totalInputTokens / contextWindowSize`. Using a tighter tolerance for non-integer
 * percentages avoids an early-session `/1M` flicker on Antigravity's 512K / custom compaction
 * ceilings. A payload missing any of the three makes no claim.
 */
function isPercentageWindowUnstated(
  totalInputTokens: number | undefined,
  contextWindowSize: number | undefined,
  usedPercentage: number | undefined,
): boolean {
  if (
    totalInputTokens === undefined ||
    usedPercentage === undefined ||
    contextWindowSize === undefined ||
    contextWindowSize <= 0
  ) {
    return false;
  }
  const ofFullWindow = Math.min(100, Math.max(0, (totalInputTokens / contextWindowSize) * 100));
  const tolerance = Number.isInteger(usedPercentage)
    ? WHOLE_PERCENT_ROUNDING
    : FLOAT_PERCENT_ROUNDING;
  return Math.abs(usedPercentage - ofFullWindow) > tolerance;
}

function normalizeContextWindow(value: unknown): HudSnapshot["contextWindow"] {
  const wire = object(value);
  if (!wire) {
    return undefined;
  }
  const totalInputTokens = number(wire.total_input_tokens);
  const contextWindowSize = number(wire.context_window_size);
  const usedPercentage = number(wire.used_percentage);
  const usage = object(wire.current_usage);
  const usedPercentageWindowUnstated = isPercentageWindowUnstated(
    totalInputTokens,
    contextWindowSize,
    usedPercentage,
  );
  return {
    totalInputTokens,
    contextWindowSize,
    usedPercentage,
    remainingPercentage: number(wire.remaining_percentage),
    ...(usedPercentageWindowUnstated ? { usedPercentageWindowUnstated: true } : {}),
    currentUsage: usage
      ? {
          inputTokens: number(usage.input_tokens),
          outputTokens: number(usage.output_tokens),
          cacheCreationInputTokens: number(usage.cache_creation_input_tokens),
          cacheReadInputTokens: number(usage.cache_read_input_tokens),
        }
      : undefined,
  };
}

/**
 * `context_window.used_percentage` as a whole percentage: clamped to 0-100, then rounded half up.
 *
 * Claude Code is observed to send a whole number (the docs' "Full JSON schema" example sends `8`);
 * Antigravity's value, which its docs' example sends as `14.24`, is held to the same rule. Token
 * counts alone give no percentage: without a finite `used_percentage` the field is absent, and `0`
 * is a value. Nor do they check one: the window the percentage counts against is each provider's
 * own, and both providers can count against an unstated auto-compact / effective window (see
 * {@link isPercentageWindowUnstated}).
 */
function wholeUsedPercentage(usedPercentage: number | undefined): number | undefined {
  if (usedPercentage === undefined) {
    return undefined;
  }
  return Math.round(Math.min(100, Math.max(0, usedPercentage)));
}

/** Normalizes only fields shared by both built-in provider wire formats. */
export function normalizeSharedSnapshot(payload: WireObject): HudSnapshot {
  const model = object(payload.model);
  const workspace = object(payload.workspace);
  const repo = object(workspace?.repo);
  const sandbox = object(payload.sandbox);
  const agent = object(payload.agent);
  const vim = object(payload.vim);
  const contextWindow = normalizeContextWindow(payload.context_window);

  return {
    // Both CLIs report Vim state as `{ mode }`, so the badge is shared rather than Claude-only.
    vim: vim ? { mode: string(vim.mode) } : undefined,
    cwd: string(payload.cwd),
    transcriptPath: string(payload.transcript_path),
    sessionName: string(payload.session_name),
    version: string(payload.version),
    model: model ? { id: string(model.id), displayName: string(model.display_name) } : undefined,
    contextWindow,
    contextPercent: wholeUsedPercentage(contextWindow?.usedPercentage),
    workspace: workspace
      ? {
          currentDir: string(workspace.current_dir),
          projectDir: string(workspace.project_dir),
          gitWorktree: string(workspace.git_worktree),
          addedDirs: stringArray(workspace.added_dirs),
          repo: repo
            ? { host: string(repo.host), owner: string(repo.owner), name: string(repo.name) }
            : undefined,
        }
      : undefined,
    agent: agent ? { name: string(agent.name) } : undefined,
    sandbox: sandbox ? { enabled: boolean(sandbox.enabled) } : undefined,
  };
}

/**
 * The model badge's label: the display name, else the id, else the provider's product name.
 *
 * Each candidate is sanitized before it is judged, so a name that is blank or only control
 * characters (`"  "`, `"\u001b[0m"`) counts as absent and the next one is consulted. Judging the raw
 * string instead would let such a name win and then sanitize to `""`, leaving the badge an icon
 * with no name.
 */
export function modelLabel(model: HudSnapshot["model"], fallback: string): string {
  for (const candidate of [model?.displayName, model?.id]) {
    const label = candidate === undefined ? "" : sanitizeDisplayText(candidate, { mode: "strip" });
    if (label !== "") {
      return label;
    }
  }
  return fallback;
}
