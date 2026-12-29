import { deepFreeze } from "../platform/primitives";
import type { HudSnapshot, UsageWindow } from "./snapshot";
import { title } from "../text/format";
import type { ProviderAdapter } from "./adapter";
import { PROVIDER_DEFAULT_PRESETS } from "./defaults";
import {
  boolean,
  modelLabel,
  normalizeSharedSnapshot,
  number,
  object,
  string,
} from "./wireNormalization";

interface AntigravityWirePayload extends Record<string, unknown> {
  product?: unknown;
  agent_state?: unknown;
  plan_tier?: unknown;
  quota?: unknown;
  model?: unknown;
  cost?: unknown;
}

type WireObject = Readonly<Record<string, unknown>>;

/** The two families observed; {@link governingFamily} may name one Antigravity adds later. */
type QuotaFamily = "gemini" | "3p" | (string & {});

/** The first version that sends `model.quota_bucket` (its changelog). */
const QUOTA_BUCKET_VERSIONS = ">=1.6.5";

/**
 * The quota family the selected model draws on, or none.
 *
 * Since 1.6.5 `model.quota_bucket` is the `quota` key of the tightest enabled bucket that governs the
 * model (https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md, 1.6.5). It
 * names one window, so its family is taken and both of that family's windows are drawn. It follows
 * Orchestrator's planner, which the model's name does not: 1.6.5 with a Claude planner was observed
 * to send `Orchestrator (Carbon)` with `3p-weekly`.
 *
 * In every 1.6.5 payload captured, `quota` and the field arrive together. The changelog says it is
 * omitted for a custom model and when no bucket applies, so from 1.6.5 its absence means no family.
 * Older versions, and a key that ends in neither window, leave the choice to {@link quotaFamily}.
 */
function governingFamily(
  wireModel: WireObject | undefined,
  model: Parameters<typeof quotaFamily>[0],
  version: string | undefined,
): QuotaFamily | undefined {
  const bucket = string(wireModel?.quota_bucket);
  if (
    bucket === undefined &&
    version !== undefined &&
    Bun.semver.satisfies(version, QUOTA_BUCKET_VERSIONS)
  ) {
    return undefined;
  }
  return bucket?.match(/^(.+)-(?:5h|weekly)$/)?.[1] ?? quotaFamily(model);
}

/**
 * Antigravity meters Gemini models and every other ("third-party") model in separate quota
 * families, each with its own 5-hour and weekly bucket. Where the payload does not name the bucket
 * ({@link governingFamily}), the family is guessed from the running model: a model whose id or display name says `gemini` or `orchestrator` draws on the `gemini-*`
 * buckets, and any other model on the `3p-*` buckets. A model whose id and display name are both
 * empty or only whitespace is unknown and binds no family: there is no evidence which buckets it
 * draws on, so it draws on none. Kept private because bucket ids are an Antigravity wire concern,
 * not a domain vocabulary.
 */
function quotaFamily(
  model: { readonly id?: string; readonly displayName?: string } | undefined,
): QuotaFamily | undefined {
  const names = [model?.id, model?.displayName].filter(
    (name): name is string => name !== undefined && name.trim() !== "",
  );
  if (names.length === 0) {
    return undefined;
  }
  return names.some((name) => {
    const lower = name.toLowerCase();
    return lower.includes("gemini") || lower.includes("orchestrator");
  })
    ? "gemini"
    : "3p";
}

function resetTimestamp(bucket: WireObject, nowMs: number): number | undefined {
  const resetTime = string(bucket.reset_time);
  if (resetTime !== undefined) {
    const parsed = Date.parse(resetTime);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  const resetInSeconds = number(bucket.reset_in_seconds);
  return resetInSeconds === undefined ? undefined : nowMs + resetInSeconds * 1000;
}

/**
 * One quota bucket's window, or none. The docs (https://antigravity.google/docs/cli/statusline,
 * "Available JSON fields") give a bucket `remaining_fraction` or `remaining_amount`, `reset_time`,
 * `reset_in_seconds`, and an optional `disabled`.
 *
 * A bucket marked `disabled: true` is no window, even beside a valid `remaining_fraction`: the CLI
 * says the quota is off, so a meter for it would be wrong. A non-boolean `disabled` is absence,
 * not truthiness. This read rests on the docs alone, which is acceptable because it can only
 * withhold a window.
 *
 * A bucket with `remaining_amount` and no `remaining_fraction` is no window either. The docs give
 * no total beside `remaining_amount`, so no used percentage can be derived from it, and it stays
 * unread.
 */
function usageWindow(label: string, bucket: WireObject, nowMs: number): UsageWindow | undefined {
  if (boolean(bucket.disabled) === true) {
    return undefined;
  }
  const remaining = number(bucket.remaining_fraction);
  if (remaining === undefined) {
    return undefined;
  }
  // The wire fraction is remaining while the HUD's one meter vocabulary is used; round once at
  // the seam and clamp impossible payload values before they reach presentation.
  const usedPercent = Math.min(100, Math.max(0, Math.round((1 - remaining) * 100)));
  return { label, usedPercent, resetsAt: resetTimestamp(bucket, nowMs) };
}

/**
 * The running model's family binds its `5h` window, then its `wk` window. A bucket the family
 * lacks, or one marked `disabled: true`, is an absent window: the other family's buckets meter a
 * different model, so borrowing one would print a quota the running model does not draw on.
 *
 * The docs say only that `quota` maps bucket ids to their status, and their example shows
 * `gemini-weekly`. The ids `gemini-5h`, `3p-5h` and `3p-weekly`, and the split into a Gemini and a
 * third-party family, are observed: every Antigravity payload that carried `quota`, from 1.1.23 to
 * 1.5.18, sent all four.
 */
function normalizeUsage(
  value: unknown,
  family: QuotaFamily | undefined,
  nowMs: number,
): ReadonlyArray<UsageWindow> | undefined {
  if (family === undefined) {
    return undefined;
  }
  const quota = object(value);
  if (!quota) {
    return undefined;
  }

  const windows: Array<UsageWindow> = [];
  for (const [suffix, label] of [
    ["5h", "5h"],
    ["weekly", "wk"],
  ] as const) {
    const bucket = object(quota[`${family}-${suffix}`]);
    const normalized = bucket && usageWindow(label, bucket, nowMs);
    if (normalized) {
      windows.push(normalized);
    }
  }
  return windows.length > 0 ? windows : undefined;
}

function normalizeEntries(value: unknown): ReadonlyArray<WireObject> | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.map(object).filter((entry): entry is WireObject => entry !== undefined);
}

/**
 * The first version whose `used_percentage` is `total_input_tokens` over the auto-compaction limit
 * (its changelog). Before it, a disagreement with `context_window_size` has another cause.
 */
const COMPACTION_PERCENTAGE_VERSIONS = ">=1.5.30";

/**
 * Below this percentage a value sent to two decimals, as the docs' example is, moves the derived
 * limit by enough to change the figure drawn from one render to the next.
 */
const MIN_PERCENTAGE_FOR_LIMIT = 10;

/**
 * Add the auto-compaction limit the percentage counts against. The payload does not state it
 * (https://github.com/google-antigravity/antigravity-cli/issues/1586), but Antigravity sends the
 * percentage unrounded, so the token count divided by it is the limit.
 */
function withCompactionLimit(
  contextWindow: HudSnapshot["contextWindow"],
  version: string | undefined,
): HudSnapshot["contextWindow"] {
  const { totalInputTokens, usedPercentage, usedPercentageWindowUnstated } = contextWindow ?? {};
  if (
    !usedPercentageWindowUnstated ||
    totalInputTokens === undefined ||
    usedPercentage === undefined ||
    usedPercentage < MIN_PERCENTAGE_FOR_LIMIT ||
    version === undefined ||
    !Bun.semver.satisfies(version, COMPACTION_PERCENTAGE_VERSIONS)
  ) {
    return contextWindow;
  }
  return {
    ...contextWindow,
    derivedWindowSize: Math.round((totalInputTokens / usedPercentage) * 100),
  };
}

function normalizeAntigravity(payload: AntigravityWirePayload, now: Date): HudSnapshot {
  const shared = normalizeSharedSnapshot(payload);
  // Antigravity nests the reasoning effort under `model` while Claude sends it at the top level;
  // both land on `HudSnapshot.effort`, so the `text` widget's `{effort}` field names one fact
  // whichever provider is running. A non-string is absence, not a coercion.
  //
  // The model badge stays out of it, and this is the one place that says why: the shared HUD spells
  // the badge as a model plus *either* an effort or a tier, and Antigravity's display name is
  // already `Gemini 3.7 Flash (High)`, so `modelQualifier` below carries the tier, and an effort
  // there would state the same fact twice. Reverse that decision here, not in the tests that cite
  // this.
  const effortLevel = string(object(payload.model)?.effort);

  // Antigravity's status line model carries a `cost` object. It is a different spelling of the
  // same fact Claude sends: Antigravity's `cost.total_usd` and Claude's `cost.total_cost_usd` are
  // both the session's estimated spend, so both land on `HudSnapshot.cost.totalCostUsd` and the
  // `cost` widget and `{cost.usd}` field read one fact whichever provider is running.
  //
  // The docs name the shape (https://antigravity.google/docs/cli/statusline, "Available JSON
  // fields"): `cost` is an object of `total_usd` (including subagents), `subagent_usd`, and
  // `estimated`, list-price estimates rather than billed amounts, omitted until a cost is reported.
  //
  // `subagent_usd` is deliberately unread. `HudSnapshot.cost` spells one session total, Claude
  // sends no subagent split, and a field carried for no reader is a field invented ahead of its
  // need. A non-object `cost` or a non-number total is absence, not a coercion, which is also
  // what the HUD does if the shape above turns out to be wrong.
  const totalCostUsd = number(object(payload.cost)?.total_usd);

  // `conversation_title` (documented as the active conversation's title, omitted until it has
  // one) and Claude's `session_name` both name the user-visible session and land on
  // `HudSnapshot.sessionName`, so the `session_name` widget and `{session.name}` field read one
  // fact whichever provider is running. A trimmed-non-blank value is the session name; a
  // non-string, absent, or whitespace-only value is absence. The widget trims and sanitizes the
  // original string, so keep it untrimmed here.
  const title = string(payload.conversation_title);
  const sessionName = title?.trim() ? title : undefined;

  // `conversation_id` names the conversation's directory under Antigravity's app data, where the
  // transcript collector looks when `transcript_path` is not a file. The docs
  // (https://antigravity.google/docs/cli/statusline, "Available JSON fields") give it empty before
  // the first conversation starts; a non-string or blank value is absence.
  const conversation = string(payload.conversation_id);
  const conversationId = conversation?.trim() ? conversation : undefined;

  // `email` and `plan_tier` (both in the docs' field table; `plan_tier` is optional) are
  // the signed-in account, and only Antigravity's payload states one. They land on one `account`
  // fact that the `account` reading maps for the `auth` widget, so an Antigravity render never
  // falls back to Claude Code's account. A non-string is absence; with neither field a string,
  // there is no account at all rather than an empty one.
  const email = string(payload.email);
  const planTier = string(payload.plan_tier);
  const account = email === undefined && planTier === undefined ? undefined : { email, planTier };

  return {
    ...shared,
    contextWindow: withCompactionLimit(shared.contextWindow, shared.version),
    modelLabel: modelLabel(shared.model, "Gemini"),
    // The raw tier, never the effort: see the note on `effortLevel` above.
    modelQualifier: planTier === undefined ? undefined : { kind: "tier", value: planTier },
    sessionName,
    conversationId,
    terminalWidth: number(payload.terminal_width),
    stateLabel: state(string(payload.agent_state) ?? ""),
    usage: normalizeUsage(
      payload.quota,
      governingFamily(object(payload.model), shared.model, shared.version),
      now.getTime(),
    ),
    account,
    subagents: normalizeEntries(payload.subagents)?.map((entry) => ({
      name: string(entry.name),
      role: string(entry.role),
      status: string(entry.status),
    })),
    artifactCount: number(payload.artifact_count),
    pendingInputCount: number(payload.pending_input_count),
    taskCount: number(payload.task_count),
    toolConfirmationPending: boolean(payload.tool_confirmation_pending),
    // Antigravity's statusline docs name `cycle_mode` (https://antigravity.google/docs/cli/statusline,
    // "Available JSON fields"): the mode selected with Shift + Tab, `accept-edits`, `auto`, or `plan`,
    // omitted in the default mode.
    executionMode: string(payload.cycle_mode),
    // Documented as a bool, `null` before the first model response. Same rule as Claude's: a
    // non-boolean is absence, not a truthiness test.
    exceeds200kTokens: boolean(payload.exceeds_200k_tokens),
    effort: effortLevel === undefined ? undefined : { level: effortLevel },
    cost: totalCostUsd === undefined ? undefined : { totalCostUsd },
  };
}

/**
 * Maps Antigravity's raw `agent_state` value to a display label. Antigravity is the only
 * provider that sends this field (Claude Code's state comes through with no mapping needed:
 * `stateLabel: ""` in claude.ts), so this stays local rather than shared segment formatting.
 */
function state(raw: string): string {
  switch (raw.toLowerCase()) {
    case "":
    case "idle":
      return "Idle";
    case "working":
      return "Working";
    case "tool_use":
      return "Tool Use";
    case "reviewing":
      return "Reviewing";
    case "authenticating":
      return "Auth";
    case "initializing":
      return "Init";
    case "error":
      return "Error";
    default:
      // A state Antigravity adds after these is shown title-cased rather than dropped.
      return title(raw.replaceAll("_", " "));
  }
}

export const antigravityProvider: ProviderAdapter = Object.freeze({
  metadata: Object.freeze({
    id: "antigravity",
    displayName: "Antigravity CLI",
    defaultPreset: PROVIDER_DEFAULT_PRESETS.antigravity,
    matches(payload: Readonly<Record<string, unknown>>): boolean {
      const wire = payload as AntigravityWirePayload;
      return (
        wire.product === "antigravity" ||
        string(wire.agent_state) !== undefined ||
        string(wire.plan_tier) !== undefined ||
        object(wire.quota) !== undefined
      );
    },
    matchesByPresence(payload: Readonly<Record<string, unknown>>): boolean {
      const wire = payload as AntigravityWirePayload;
      // `product` keeps its value check in both passes. A present `product` naming something else
      // is evidence *against* Antigravity, so mere presence of the key must not claim the payload.
      return (
        wire.product === "antigravity" ||
        "agent_state" in payload ||
        "plan_tier" in payload ||
        "quota" in payload
      );
    },
  }),

  createSnapshot(payload: Readonly<Record<string, unknown>>, now: Date): HudSnapshot {
    return deepFreeze(normalizeAntigravity(payload as AntigravityWirePayload, now));
  },
});
