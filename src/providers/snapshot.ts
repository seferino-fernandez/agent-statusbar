/**
 * One provider-neutral plan-budget window, ordered by the adapter for direct HUD rendering.
 *
 * Percentages are finite and non-negative rather than capped: a spend limit can legitimately be
 * exceeded, while the widget caps only the picture of that value. Reset timestamps are Unix epoch
 * milliseconds so adapters erase their wire formats before widgets see them.
 */
export interface UsageWindow {
  readonly label: string;
  readonly usedPercent: number;
  readonly resetsAt?: number;
}

export interface HudSnapshot {
  /**
   * The model's display name, already sanitized, with the provider's own default substituted.
   *
   * This field, `stateLabel` and `contextPercent` are payload facts normalized like every other
   * payload fact, and the widgets that draw them read them the way they read `cost`. The
   * snapshot does not say which provider produced it, so no widget can branch on one.
   */
  readonly modelLabel?: string;
  /**
   * What the model badge shows after the model, as the adapter chose it.
   *
   * `tier` is a raw plan tier (`Google AI Pro`), which the `model` widget spells; `effort` is an
   * effort level, shown as sent. The kind belongs to the fact, not to the provider: Antigravity
   * fills a tier and never an effort, Claude Code an effort. Absent, the badge has no qualifier.
   */
  readonly modelQualifier?: { readonly kind: "tier" | "effort"; readonly value: string };
  /** The agent's activity state as a display label. Claude Code sends none, so it is empty there. */
  readonly stateLabel?: string;
  /**
   * `context_window.used_percentage`, clamped 0-100, rounded half up, set by shared wire
   * normalization; absent when the payload has no used percentage. Which window it counts against
   * is the provider's choice: see `contextWindow.usedPercentageWindowUnstated`.
   */
  readonly contextPercent?: number;
  readonly cwd?: string;
  readonly transcriptPath?: string;
  /**
   * Antigravity's `conversation_id`, which names the conversation's directory under the CLI's app
   * data `brain/`, where its transcript is kept when `transcriptPath` is not a file. Claude Code
   * sends none, and a blank id, which the docs (https://antigravity.google/docs/cli/statusline,
   * "Available JSON fields") give before the first conversation starts, is absence.
   */
  readonly conversationId?: string;
  readonly sessionName?: string;
  /**
   * The signed-in account, as the provider's payload states it.
   *
   * A provider fact: Antigravity's payload carries `email` and `plan_tier`, and Claude Code's
   * carries neither, so only the Antigravity adapter fills this and it is absent on Claude. The
   * `account` reading is where a widget gets an account from on either provider; Claude's comes
   * from its local configuration instead. `planTier` is the raw tier (`Google AI Pro`), unspelled.
   */
  readonly account?: {
    readonly email?: string;
    readonly planTier?: string;
  };
  readonly version?: string;
  readonly model?: {
    readonly id?: string;
    readonly displayName?: string;
  };
  readonly contextWindow?: {
    readonly totalInputTokens?: number;
    readonly contextWindowSize?: number;
    readonly usedPercentage?: number;
    readonly remainingPercentage?: number;
    /**
     * True when `usedPercentage` counts against a window the payload does not carry, so
     * `totalInputTokens / contextWindowSize` is not the fraction the percentage states. Set by
     * shared wire normalization; absent, the percentage counts against `contextWindowSize`.
     */
    readonly usedPercentageWindowUnstated?: boolean;
    /**
     * The size of that unstated window in tokens, where the provider's percentage is precise enough
     * to work it out. Antigravity only.
     */
    readonly derivedWindowSize?: number;
    readonly currentUsage?: {
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly cacheCreationInputTokens?: number;
      readonly cacheReadInputTokens?: number;
    };
  };
  /**
   * Claude's prompt-cache reading, as the payload reports it.
   *
   * Every field here is documented on the status-line payload, and the two timestamps are Unix
   * epoch **milliseconds**: the adapter converts them from the wire's seconds exactly as it does
   * `usage[].resetsAt`, so no widget ever has to know which unit a provider chose.
   */
  readonly promptCache?: {
    readonly warm?: boolean;
    readonly ttl?: "5m" | "1h";
    readonly expiresAt?: number;
    readonly hitRatio?: number;
    readonly lastMissAt?: number;
    /**
     * `last_miss_cause.causes`: Claude's raw cause names for the most recent miss (e.g.
     * `tools_changed`). Absent until the first miss, when Claude identified no cause, or when the
     * list is empty; the label a reader sees is the widget's choice, not the snapshot's.
     */
    readonly lastMissCauses?: ReadonlyArray<string>;
  };
  readonly usage?: ReadonlyArray<UsageWindow>;
  readonly terminalWidth?: number;
  readonly workspace?: {
    readonly currentDir?: string;
    readonly projectDir?: string;
    readonly gitWorktree?: string;
    readonly addedDirs?: ReadonlyArray<string>;
    readonly repo?: {
      readonly host?: string;
      readonly owner?: string;
      readonly name?: string;
    };
  };
  readonly agent?: { readonly name?: string };
  readonly sandbox?: {
    readonly enabled?: boolean;
  };
  readonly subagents?: ReadonlyArray<{
    readonly name?: string;
    readonly role?: string;
    readonly status?: string;
  }>;
  /**
   * The scalar counts, and only the scalar counts.
   *
   * The docs give scalar counts (`artifact_count`, `pending_input_count`, `task_count`, each
   * omitted when 0) and no element arrays, so `counters` has nothing to fall back on.
   * `subagents[]` is here because the docs list it.
   */
  readonly artifactCount?: number;
  readonly pendingInputCount?: number;
  readonly taskCount?: number;
  readonly toolConfirmationPending?: boolean;
  readonly executionMode?: string;
  readonly exceeds200kTokens?: boolean;
  readonly cost?: {
    readonly totalCostUsd?: number;
    readonly totalDurationMs?: number;
    readonly totalApiDurationMs?: number;
    readonly totalLinesAdded?: number;
    readonly totalLinesRemoved?: number;
  };
  readonly effort?: { readonly level?: string };
  readonly fastMode?: boolean;
  readonly thinking?: { readonly enabled?: boolean };
  readonly vim?: { readonly mode?: string };
  readonly outputStyle?: { readonly name?: string };
  readonly pr?: {
    readonly number?: number;
    readonly url?: string;
    readonly reviewState?: string;
    readonly kind?: string;
  };
  readonly worktree?: {
    readonly name?: string;
    readonly branch?: string;
    readonly originalBranch?: string;
  };
}
