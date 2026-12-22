import { countdown, tokens } from "../../text/format";
import { text as textSpan } from "../../text/styled";
import type { StyledText } from "../../text/styled";
import { defineWidget } from "../define";
import type { WidgetCellContext } from "../types";
import type { HudSnapshot } from "../../providers/snapshot";

type PromptCache = NonNullable<HudSnapshot["promptCache"]>;

/** The two documented prompt-cache lifetimes, in the milliseconds every snapshot instant uses. */
const TTL_MS: Readonly<Record<NonNullable<PromptCache["ttl"]>, number>> = {
  "5m": 300_000,
  "1h": 3_600_000,
};

/**
 * Slack for comparing two instants the wire states in whole epoch seconds. `last_miss_at` and
 * `expires_at` are each truncated independently, so a miss and the TTL refresh it caused can land
 * a second apart either way; two seconds absorbs that without reaching back to an earlier event.
 */
const STAMP_TOLERANCE_MS = 2000;

/**
 * Whether the most recent prompt-cache event was the miss `lastMissAt` records, not a later hit.
 *
 * This is an inference from the documented fields. Any response that reports cache tokens, hit or
 * miss, restarts the cached prefix's TTL, so `expiresAt - ttl` is when the last such response
 * arrived.
 * If the miss is that response, the two instants agree (within {@link STAMP_TOLERANCE_MS}); a hit
 * after the miss moves `expiresAt` on and leaves `lastMissAt` behind. Missing any of the three
 * fields means there is nothing to infer from, so the answer is no.
 */
function lastEventWasMiss(promptCache: PromptCache): boolean {
  const { lastMissAt, expiresAt, ttl } = promptCache;
  if (lastMissAt === undefined || expiresAt === undefined || ttl === undefined) {
    return false;
  }
  return lastMissAt >= expiresAt - TTL_MS[ttl] - STAMP_TOLERANCE_MS;
}

/**
 * The causes a user can recognise as something they or Claude did, by the names Claude Code's mod
 * types give them (`PromptCacheMissCause`). The rest of that union (`betas_changed`,
 * `extra_body_changed` and the like) is the harness's own request plumbing, and stays hidden.
 */
const MISS_CAUSE_LABELS: ReadonlyMap<string, string> = new Map([
  ["tools_changed", "tools"],
  ["system_prompt_changed", "system"],
  ["model_changed", "model"],
  ["effort_changed", "effort"],
  ["fast_mode_changed", "fast mode"],
  ["messages_rewritten", "history"],
  ["likely_server_side", "server"],
]);

/**
 * agent-statusbar's short label for one of Claude's miss-cause names, or `undefined` for a name it has
 * none for. Such a name is hidden rather than echoed: the enum is Claude's and open-ended, and the
 * badge only promises words it chose.
 */
function missCauseLabel(cause: string): string | undefined {
  return cause.startsWith("ttl_expired_") ? "ttl" : MISS_CAUSE_LABELS.get(cause);
}

/**
 * The ` miss: ...` suffix for the badge: the known causes of the last miss, in the order Claude
 * listed them and de-duplicated, while that miss is still the latest cache event. An empty string
 * when there is no known cause or a hit has come since.
 */
function missSuffix(promptCache: PromptCache): string {
  if (!promptCache.lastMissCauses || !lastEventWasMiss(promptCache)) {
    return "";
  }
  const labels = new Set<string>();
  for (const cause of promptCache.lastMissCauses) {
    const label = missCauseLabel(cause);
    if (label) {
      labels.add(label);
    }
  }
  return labels.size > 0 ? ` miss: ${[...labels].join("+")}` : "";
}

/**
 * Prompt-cache warmth, read straight off the payload.
 *
 * It is a `cache` format rather than a widget of its own because it answers the same question
 * the other four formats do (how is the prompt cache doing) from the same provider fact. Claude
 * states warmth and its expiry outright.
 *
 * A payload that carries no `prompt_cache`, and one that carries the object without saying
 * whether it is `warm`, both render nothing: the widget reports the provider's reading and has no
 * reading of its own to fall back on.
 *
 * While the latest cache event is a miss Claude found a cause for, the badge gains a ` miss: ...`
 * span in the detail colour naming it (`HOT (3m) miss: tools`); the next hit takes it away.
 *
 * COLD draws in the widget's declared colour; HOT is a state tone over it.
 */
function renderState(ctx: WidgetCellContext): StyledText {
  const promptCache = ctx.snapshot.promptCache;
  if (!promptCache || promptCache.warm === undefined) {
    return [];
  }

  const suffix = missSuffix(promptCache);
  // The cause is a detail-tier qualifier, so it goes through the widget's detail lookup (theme
  // `detail` by default, honouring `detail` and `detail_fg`), whatever colour the badge is in.
  const cause = suffix ? [ctx.detail(suffix)] : [];
  if (!promptCache.warm) {
    return [textSpan("COLD"), ...cause];
  }
  // `expires_at` is null once the last response reported no cache tokens, and an already-elapsed
  // expiry counts down to "". Both leave the badge as a bare HOT rather than an empty bracket.
  const remaining = countdown(promptCache.expiresAt, ctx.now);
  return [
    textSpan(remaining ? `HOT (${remaining})` : "HOT", ctx.tone(ctx.config.theme.progress_low)),
    ...cause,
  ];
}

export default defineWidget({
  type: "cache",
  color: "detail",
  options: {
    scope: {
      kind: "enum",
      members: ["request", "session"],
      default: "request",
      doc: "Whether the reading covers this request or the whole transcript.",
      message: "Cache widget 'scope' must be 'request' or 'session'.",
    },
    format: {
      kind: "enum",
      members: ["summary", "hit_rate", "read", "write", "state"],
      default: "summary",
      doc: "Which figure the widget leads with. The hit rate (`hit_rate`, `summary`) is cache reads as a share of all input tokens (cache reads, cache writes and uncached input), the definition of Claude's `prompt_cache.hit_ratio`, which `scope = \"session\"` on Claude shows as sent. `state` is Claude's prompt-cache warmth and the cause of its last miss.",
      message: "Cache widget 'format' must be 'summary', 'hit_rate', 'read', 'write', or 'state'.",
    },
  },
  /**
   * Only an explicit session scope reaches past the payload, so only that scope pays for a scan,
   * and `state` never does, whatever `scope` says, because warmth is a payload fact. A descriptor
   * that names both is asking for a reading nothing would read. Nor does `hit_rate` when the
   * payload states the session's ratio, which is all it draws.
   */
  needs: (widget, snapshot) => {
    const stated = widget.format === "hit_rate" && snapshot?.promptCache?.hitRatio !== undefined;
    return widget.scope === "session" && widget.format !== "state" && !stated ? ["session"] : [];
  },
  /**
   * The hit rate is Claude's: cache reads as a share of every input token, read, written or
   * uncached. Where Claude states that figure itself (`prompt_cache.hit_ratio`, a session total),
   * session scope shows it as sent rather than recomputing it from the transcript, so the HUD never
   * disagrees with Claude. `hit_rate` needs nothing else and renders from it before the transcript
   * scan catches up; `summary` still waits for the scan's token counts. Request scope never reads
   * it, because it covers the session, not this request.
   */
  render: (widget, ctx) => {
    if (widget.format === "state") {
      return renderState(ctx);
    }
    const scope = widget.scope === "session" ? "session" : "request";
    const statedRatio = scope === "session" ? ctx.snapshot.promptCache?.hitRatio : undefined;
    if (widget.format === "hit_rate" && statedRatio !== undefined) {
      return [textSpan(`Cache hit ${Math.round(statedRatio * 100)}%`)];
    }
    const tokenUsage =
      scope === "session"
        ? ctx.readings.session?.tokens
        : ctx.snapshot.contextWindow?.currentUsage
          ? {
              inputTokens: ctx.snapshot.contextWindow.currentUsage.inputTokens ?? 0,
              cacheCreationTokens:
                ctx.snapshot.contextWindow.currentUsage.cacheCreationInputTokens ?? 0,
              cacheReadTokens: ctx.snapshot.contextWindow.currentUsage.cacheReadInputTokens ?? 0,
            }
          : undefined;
    if (!tokenUsage) {
      return [];
    }

    const read = Math.max(0, tokenUsage.cacheReadTokens);
    const write = Math.max(0, tokenUsage.cacheCreationTokens);
    const input = Math.max(0, tokenUsage.inputTokens);
    // Empty only when there is no input at all, the case Claude's `hit_ratio` reports as `null`.
    const promptTotal = read + write + input;
    if (promptTotal <= 0) {
      return [];
    }
    const hitRate =
      statedRatio !== undefined
        ? Math.round(statedRatio * 100)
        : Math.round((read / promptTotal) * 100);
    const writePct = Math.round((write / promptTotal) * 100);
    let text: string;
    switch (widget.format) {
      case "hit_rate":
        text = `Cache hit ${hitRate}%`;
        break;
      case "read":
        text = `Cache read ${tokens(read)}`;
        break;
      case "write":
        text = `Cache write ${tokens(write)} (${writePct}%)`;
        break;
      default:
        text = `Cache ${hitRate}% (r ${tokens(read)}, w ${tokens(write)})`;
        break;
    }
    return [textSpan(text)];
  },
});
