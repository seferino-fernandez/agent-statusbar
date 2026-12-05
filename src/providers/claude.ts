import { deepFreeze } from "../platform/primitives";
import type { HudSnapshot, UsageWindow } from "./snapshot";
import type { ProviderAdapter } from "./adapter";
import { PROVIDER_DEFAULT_PRESETS } from "./defaults";
import {
  boolean,
  modelLabel,
  normalizeSharedSnapshot,
  number,
  object,
  string,
  stringArray,
} from "./wireNormalization";

interface ClaudeWirePayload extends Record<string, unknown> {
  cost?: unknown;
  fast_mode?: unknown;
  effort?: unknown;
  rate_limits?: unknown;
  output_style?: unknown;
  prompt_cache?: unknown;
}

function usagePercentage(value: unknown, allowOverage: boolean): number | undefined {
  const parsed = number(value);
  if (parsed === undefined) {
    return undefined;
  }
  // Time windows are fractions and stop at full; spend can exceed its limit, so that one keeps
  // debt visible while both forms reject negative nonsense.
  return allowOverage ? Math.max(0, parsed) : Math.min(100, Math.max(0, parsed));
}

/**
 * Erases Claude's provider-specific window names and seconds-based timestamps at the adapter seam.
 * Empty or malformed objects become absence so the widget never has to understand wire validity.
 */
function normalizeUsage(value: unknown): ReadonlyArray<UsageWindow> | undefined {
  const rateLimits = object(value);
  if (!rateLimits) {
    return undefined;
  }

  const windows: Array<UsageWindow> = [];
  for (const [wireName, label] of [
    ["five_hour", "5h"],
    ["seven_day", "7d"],
    ["spend_limit", "$"],
  ] as const) {
    const wire = object(rateLimits[wireName]);
    const usedPercent = usagePercentage(wire?.used_percentage, wireName === "spend_limit");
    if (usedPercent === undefined) {
      continue;
    }
    const resetsAtSeconds = number(wire?.resets_at);
    windows.push({
      label,
      usedPercent,
      resetsAt: resetsAtSeconds === undefined ? undefined : resetsAtSeconds * 1000,
    });
  }
  return windows.length > 0 ? windows : undefined;
}

/**
 * The documented `ttl` vocabulary. Anthropic ships exactly two prompt-cache lifetimes, so an
 * unrecognized spelling is dropped rather than passed through: a widget that switched on it would
 * otherwise have to re-decide what a third value means.
 */
function cacheTtl(value: unknown): "5m" | "1h" | undefined {
  const parsed = string(value);
  return parsed === "5m" || parsed === "1h" ? parsed : undefined;
}

/**
 * Erases the wire's seconds and its `null`s from Claude's `prompt_cache` object.
 *
 * Three rules, all of them the seam's job rather than a widget's. A wire `null` (which
 * `expires_at`, `hit_ratio`, `last_miss_at` and `last_miss_cause` all send while there is
 * nothing to report) becomes absence, because "no value" is one idea and the HUD spells it
 * `undefined`. The two timestamps are multiplied to milliseconds, the same conversion
 * {@link normalizeUsage} applies to `resets_at`, because the payload states both in the same unit
 * and `HudSnapshot` states every instant in milliseconds. And a value of the wrong type is
 * dropped, never coerced: a string `"1738429200"` for `expires_at` is a payload bug, and rendering
 * an expiry from it would hide the bug behind a plausible instant.
 */
function normalizePromptCache(value: unknown): HudSnapshot["promptCache"] {
  const wire = object(value);
  if (!wire) {
    return undefined;
  }

  const expiresAtSeconds = number(wire.expires_at);
  const lastMissAtSeconds = number(wire.last_miss_at);
  // An empty `causes` list says what a `null` `last_miss_cause` says (no identified cause), so it
  // becomes absence too.
  const lastMissCauses = stringArray(object(wire.last_miss_cause)?.causes);
  return {
    warm: boolean(wire.warm),
    ttl: cacheTtl(wire.ttl),
    expiresAt: expiresAtSeconds === undefined ? undefined : expiresAtSeconds * 1000,
    hitRatio: number(wire.hit_ratio),
    lastMissAt: lastMissAtSeconds === undefined ? undefined : lastMissAtSeconds * 1000,
    lastMissCauses: lastMissCauses && lastMissCauses.length > 0 ? lastMissCauses : undefined,
  };
}

/** Half a point: what rounding to a whole percentage can move a ratio by. */
const WHOLE_PERCENT_ROUNDING = 0.5;

/**
 * Marks a `used_percentage` that counts against a window other than `context_window_size`.
 *
 * Since Claude Code 2.1.336 the percentage counts against the auto-compact window, which the
 * payload does not carry, while `context_window_size` stays the model's full window. Claude Code
 * computes the percentage as `total_input_tokens` over that window, rounded and clamped to 0-100,
 * so the two windows are the same one exactly when the percentage is within rounding of
 * `total_input_tokens / context_window_size`. A payload missing any of the three makes no claim.
 */
function normalizeContextWindow(
  contextWindow: HudSnapshot["contextWindow"],
): HudSnapshot["contextWindow"] {
  const { totalInputTokens, contextWindowSize, usedPercentage } = contextWindow ?? {};
  if (
    contextWindow === undefined ||
    totalInputTokens === undefined ||
    usedPercentage === undefined ||
    contextWindowSize === undefined ||
    contextWindowSize <= 0
  ) {
    return contextWindow;
  }
  const ofFullWindow = Math.min(100, Math.max(0, (totalInputTokens / contextWindowSize) * 100));
  return Math.abs(usedPercentage - ofFullWindow) > WHOLE_PERCENT_ROUNDING
    ? { ...contextWindow, usedPercentageWindowUnstated: true }
    : contextWindow;
}

function normalizeClaude(payload: ClaudeWirePayload): HudSnapshot {
  const cost = object(payload.cost);
  const effort = object(payload.effort);
  const thinking = object(payload.thinking);
  const outputStyle = object(payload.output_style);
  const pr = object(payload.pr);
  const worktree = object(payload.worktree);

  const shared = normalizeSharedSnapshot(payload);
  // Claude Code names no plan tier, so the badge's qualifier is the effort level.
  const effortLevel = effort ? string(effort.level) : undefined;
  return {
    ...shared,
    contextWindow: normalizeContextWindow(shared.contextWindow),
    modelLabel: modelLabel(shared.model, "Claude"),
    modelQualifier: effortLevel === undefined ? undefined : { kind: "effort", value: effortLevel },
    stateLabel: "",
    cost: cost
      ? {
          totalCostUsd: number(cost.total_cost_usd),
          totalDurationMs: number(cost.total_duration_ms),
          totalApiDurationMs: number(cost.total_api_duration_ms),
          totalLinesAdded: number(cost.total_lines_added),
          totalLinesRemoved: number(cost.total_lines_removed),
        }
      : undefined,
    usage: normalizeUsage(payload.rate_limits),
    promptCache: normalizePromptCache(payload.prompt_cache),
    effort: effort ? { level: effortLevel } : undefined,
    fastMode: boolean(payload.fast_mode),
    thinking: thinking ? { enabled: boolean(thinking.enabled) } : undefined,
    outputStyle: outputStyle ? { name: string(outputStyle.name) } : undefined,
    exceeds200kTokens: boolean(payload.exceeds_200k_tokens),
    pr: pr
      ? {
          number: number(pr.number),
          url: string(pr.url),
          reviewState: string(pr.review_state),
          kind: string(pr.kind),
        }
      : undefined,
    worktree: worktree
      ? {
          name: string(worktree.name),
          branch: string(worktree.branch),
          originalBranch: string(worktree.original_branch),
        }
      : undefined,
  };
}

export const claudeProvider: ProviderAdapter = Object.freeze({
  metadata: Object.freeze({
    id: "claude",
    displayName: "Claude Code",
    defaultPreset: PROVIDER_DEFAULT_PRESETS.claude,
    matches(payload: Readonly<Record<string, unknown>>): boolean {
      const wire = payload as ClaudeWirePayload;
      // A bare `cost` object does not name a provider, because Antigravity's status line model has
      // one of its own, so the spelling decides rather than the key: Claude sends
      // `cost.total_cost_usd`, Antigravity sends `cost.total_usd` (see `normalizeAntigravity`).
      // Matching the bare key would make every Antigravity payload with real spend match both
      // adapters, and an ambiguity replaces the whole status line with the fallback string. This is
      // the only discriminator `testdata/bench/claude-minimal-payload.json` has, so it has to work
      // alone.
      return (
        number(object(wire.cost)?.total_cost_usd) !== undefined ||
        boolean(wire.fast_mode) !== undefined ||
        object(wire.effort) !== undefined ||
        object(wire.rate_limits) !== undefined ||
        object(wire.output_style) !== undefined
      );
    },
    matchesByPresence(payload: Readonly<Record<string, unknown>>): boolean {
      // The same fields matches() reads, asked the weaker question: is the key here at all? A
      // `cost: null` or a string `effort` is still Claude naming itself, badly. `cost` keeps the
      // bare key here even though matches() narrowed it: this pass runs only when the type pass
      // claimed the payload for nobody, and a payload naming `product: "antigravity"` was already
      // claimed there. Reaching this line means nothing else was recognized, and a malformed
      // `cost` is then the best evidence available.
      return (
        "cost" in payload ||
        "fast_mode" in payload ||
        "effort" in payload ||
        "rate_limits" in payload ||
        "output_style" in payload
      );
    },
  }),

  // Claude states every instant on its wire absolutely (`resets_at` is epoch seconds), so it has
  // nothing to make absolute against the render clock and leaves `now` unread.
  createSnapshot(payload: Readonly<Record<string, unknown>>, _now: Date): HudSnapshot {
    return deepFreeze(normalizeClaude(payload as ClaudeWirePayload));
  },
});
