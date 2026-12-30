import { describe, expect, test } from "bun:test";
import type { ProviderAdapter } from "../../src/providers/adapter";
import { antigravityProvider } from "../../src/providers/antigravity";
import { claudeProvider } from "../../src/providers/claude";
import type { HudSnapshot } from "../../src/providers/snapshot";
import { renderHud } from "../helpers/providerRegistry";
import { documentedPayload } from "../helpers/fixtures";
import { defaultConfig } from "../../src/config/cascade";

/**
 * Wire conformance: every leaf a provider documents, tracked to where it lands.
 *
 * The gap this closes is silent. An adapter that never reads a documented field compiles, passes
 * every widget test, and renders a HUD that is missing something. No widget test can see it,
 * because a snapshot field that does not exist looks identical to a payload field that was absent.
 *
 * Each provider's payload is the one its docs publish (`test/helpers/fixtures.ts`). Every
 * leaf of it is either carried, with the exact value it must land as, or named on an `UNREAD`
 * list with the reason the snapshot does not take it.
 */

/** The render clock every fixture here is normalized on. */
const NOW = new Date("2026-08-08T12:00:00.000Z");

type Wire = Readonly<Record<string, unknown>>;

/**
 * The snapshot an adapter makes of a payload it must accept.
 *
 * `createSnapshot` may decline (that is how an inadmissible payload reaches the registry's
 * fallback), so declining one of these fixtures is itself a conformance failure, and saying so
 * here keeps every assertion below about the fields rather than about the null.
 */
async function normalized(provider: ProviderAdapter, payload: Wire): Promise<HudSnapshot> {
  const snapshot = provider.createSnapshot(payload, NOW);
  expect(snapshot, "the adapter declined a fixture it is required to accept").not.toBeNull();
  return snapshot as HudSnapshot;
}

/** Resolves a dotted path, array indices included, over a payload or a snapshot. */
function at(root: unknown, dotted: string): unknown {
  return dotted.split(".").reduce<unknown>((current, key) => {
    if (current === null || current === undefined) {
      return undefined;
    }
    return (current as Record<string, unknown>)[key];
  }, root);
}

/**
 * Object keys that are payload *data*, not payload *schema*.
 *
 * Antigravity's `quota` is keyed by bucket ids (`gemini-weekly`, ...) that name a quota family and
 * a window, not a field; `quotaFamily` in `src/providers/antigravity.ts` says the same thing
 * about them. Walking them as distinct leaves would make the table a list of one account's bucket
 * names, so they collapse to `*` the way array elements do, and the leaf is the field inside the
 * bucket.
 * Claude's `prompt_cache.miss_causes` is keyed the same way, by cause name (`tools_changed`, ...),
 * an open vocabulary Claude extends without a schema change.
 */
const DYNAMIC_KEY_PATHS = new Set(["quota", "prompt_cache.miss_causes"]);

/** Every leaf path in a payload, with array indices and dynamic keys collapsed to `*`. */
function wireLeaves(value: unknown, prefix: string, into: Set<string>): void {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      into.add(prefix);
    } else {
      for (const entry of value) {
        wireLeaves(entry, `${prefix}.*`, into);
      }
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Wire);
    if (entries.length === 0) {
      into.add(prefix);
    } else {
      const dynamic = DYNAMIC_KEY_PATHS.has(prefix);
      for (const [key, child] of entries) {
        wireLeaves(child, prefix ? `${prefix}.${dynamic ? "*" : key}` : key, into);
      }
    }
    return;
  }
  into.add(prefix);
}

function leavesOf(payload: Wire): Set<string> {
  const leaves = new Set<string>();
  wireLeaves(payload, "", leaves);
  return leaves;
}

/** A leaf the snapshot carries, and the exact value it must carry. */
interface CarriedRow {
  readonly wire: string;
  readonly snapshot: string;
  readonly expect: unknown;
}

/** Each row's leaf is in the payload, and the snapshot carries the row's value for it. */
async function expectCarried(
  provider: ProviderAdapter,
  payload: Wire,
  rows: ReadonlyArray<CarriedRow>,
): Promise<void> {
  const leaves = leavesOf(payload);
  const snapshot = await normalized(provider, payload);
  for (const row of rows) {
    expect(leaves.has(row.wire), `${row.wire} is not a leaf of the documented payload`).toBe(true);
    expect(at(snapshot, row.snapshot), `${row.wire} → snapshot.${row.snapshot}`).toEqual(
      row.expect,
    );
  }
}

const claudePayload = documentedPayload("claude");

/**
 * Every leaf of the documented Claude payload that the snapshot carries, and where it lands.
 *
 * The `resets_at`, `expires_at` and `last_miss_at` rows expect a number a thousand times the
 * wire's, and that is the assertion, not an accident of transcription: the payload states epoch
 * *seconds* and `HudSnapshot` states epoch *milliseconds*, so the unit conversion happens once at
 * the adapter seam and every widget downstream can subtract two instants without asking which
 * provider produced them.
 */
const CLAUDE_CARRIED: ReadonlyArray<CarriedRow> = [
  { wire: "cwd", snapshot: "cwd", expect: "/current/working/directory" },
  { wire: "session_name", snapshot: "sessionName", expect: "my-session" },
  { wire: "transcript_path", snapshot: "transcriptPath", expect: "/path/to/transcript.jsonl" },
  { wire: "model.id", snapshot: "model.id", expect: "claude-opus-5-5" },
  { wire: "model.display_name", snapshot: "model.displayName", expect: "Opus" },
  {
    wire: "workspace.current_dir",
    snapshot: "workspace.currentDir",
    expect: "/current/working/directory",
  },
  {
    wire: "workspace.project_dir",
    snapshot: "workspace.projectDir",
    expect: "/original/project/directory",
  },
  { wire: "workspace.added_dirs", snapshot: "workspace.addedDirs", expect: [] },
  { wire: "workspace.git_worktree", snapshot: "workspace.gitWorktree", expect: "feature-xyz" },
  { wire: "workspace.repo.host", snapshot: "workspace.repo.host", expect: "github.com" },
  { wire: "workspace.repo.owner", snapshot: "workspace.repo.owner", expect: "anthropics" },
  { wire: "workspace.repo.name", snapshot: "workspace.repo.name", expect: "claude-code" },
  { wire: "version", snapshot: "version", expect: "2.1.90" },
  { wire: "output_style.name", snapshot: "outputStyle.name", expect: "default" },
  { wire: "cost.total_cost_usd", snapshot: "cost.totalCostUsd", expect: 0.01234 },
  { wire: "cost.total_duration_ms", snapshot: "cost.totalDurationMs", expect: 45_000 },
  { wire: "cost.total_api_duration_ms", snapshot: "cost.totalApiDurationMs", expect: 2300 },
  { wire: "cost.total_lines_added", snapshot: "cost.totalLinesAdded", expect: 156 },
  { wire: "cost.total_lines_removed", snapshot: "cost.totalLinesRemoved", expect: 23 },
  {
    wire: "context_window.total_input_tokens",
    snapshot: "contextWindow.totalInputTokens",
    expect: 15_500,
  },
  {
    wire: "context_window.context_window_size",
    snapshot: "contextWindow.contextWindowSize",
    expect: 200_000,
  },
  { wire: "context_window.used_percentage", snapshot: "contextWindow.usedPercentage", expect: 8 },
  {
    wire: "context_window.remaining_percentage",
    snapshot: "contextWindow.remainingPercentage",
    expect: 92,
  },
  {
    wire: "context_window.current_usage.input_tokens",
    snapshot: "contextWindow.currentUsage.inputTokens",
    expect: 8500,
  },
  {
    wire: "context_window.current_usage.output_tokens",
    snapshot: "contextWindow.currentUsage.outputTokens",
    expect: 1200,
  },
  {
    wire: "context_window.current_usage.cache_creation_input_tokens",
    snapshot: "contextWindow.currentUsage.cacheCreationInputTokens",
    expect: 5000,
  },
  {
    wire: "context_window.current_usage.cache_read_input_tokens",
    snapshot: "contextWindow.currentUsage.cacheReadInputTokens",
    expect: 2000,
  },
  { wire: "exceeds_200k_tokens", snapshot: "exceeds200kTokens", expect: false },
  { wire: "prompt_cache.warm", snapshot: "promptCache.warm", expect: true },
  { wire: "prompt_cache.ttl", snapshot: "promptCache.ttl", expect: "1h" },
  // 1738429200 seconds -> milliseconds.
  { wire: "prompt_cache.expires_at", snapshot: "promptCache.expiresAt", expect: 1_738_429_200_000 },
  { wire: "prompt_cache.hit_ratio", snapshot: "promptCache.hitRatio", expect: 0.91 },
  // 1738425230 seconds -> milliseconds.
  {
    wire: "prompt_cache.last_miss_at",
    snapshot: "promptCache.lastMissAt",
    expect: 1_738_425_230_000,
  },
  // Raw cause names; the `cache` widget owns the short labels it shows for them.
  {
    wire: "prompt_cache.last_miss_cause.causes.*",
    snapshot: "promptCache.lastMissCauses",
    expect: ["tools_changed"],
  },
  { wire: "fast_mode", snapshot: "fastMode", expect: false },
  { wire: "effort.level", snapshot: "effort.level", expect: "high" },
  { wire: "thinking.enabled", snapshot: "thinking.enabled", expect: true },
  {
    wire: "rate_limits.five_hour.used_percentage",
    snapshot: "usage.0.usedPercent",
    expect: 23.5,
  },
  // 1738425600 seconds -> milliseconds.
  {
    wire: "rate_limits.five_hour.resets_at",
    snapshot: "usage.0.resetsAt",
    expect: 1_738_425_600_000,
  },
  {
    wire: "rate_limits.seven_day.used_percentage",
    snapshot: "usage.1.usedPercent",
    expect: 41.2,
  },
  {
    wire: "rate_limits.seven_day.resets_at",
    snapshot: "usage.1.resetsAt",
    expect: 1_738_857_600_000,
  },
  {
    wire: "rate_limits.spend_limit.used_percentage",
    snapshot: "usage.2.usedPercent",
    expect: 62.8,
  },
  {
    wire: "rate_limits.spend_limit.resets_at",
    snapshot: "usage.2.resetsAt",
    expect: 1_740_787_200_000,
  },
  { wire: "vim.mode", snapshot: "vim.mode", expect: "NORMAL" },
  { wire: "agent.name", snapshot: "agent.name", expect: "security-reviewer" },
  { wire: "pr.number", snapshot: "pr.number", expect: 1234 },
  {
    wire: "pr.url",
    snapshot: "pr.url",
    expect: "https://github.com/anthropics/claude-code/pull/1234",
  },
  { wire: "pr.review_state", snapshot: "pr.reviewState", expect: "pending" },
  { wire: "worktree.name", snapshot: "worktree.name", expect: "my-feature" },
  { wire: "worktree.branch", snapshot: "worktree.branch", expect: "worktree-my-feature" },
  { wire: "worktree.original_branch", snapshot: "worktree.originalBranch", expect: "main" },
];

const withCause = async (lastMissCause: unknown) =>
  (
    await normalized(claudeProvider, {
      ...claudePayload,
      prompt_cache: {
        ...(claudePayload.prompt_cache as Wire),
        last_miss_cause: lastMissCause,
      },
    })
  ).promptCache;

describe("Claude Code wire conformance", () => {
  test("the snapshot carries every documented leaf, timestamps converted to milliseconds", async () => {
    await expectCarried(claudeProvider, claudePayload, CLAUDE_CARRIED);
  });

  test("a GitLab merge request's pr.kind lands beside its URL", async () => {
    // `kind` is `"mr"` for a GitLab merge request and absent for a GitHub pull request, which is
    // what the documented example is.
    const url = "https://gitlab.com/anthropics/claude-code/-/merge_requests/1234";
    const snapshot = await normalized(claudeProvider, {
      ...claudePayload,
      pr: { ...(claudePayload.pr as Wire), url, kind: "mr" },
    });

    expect(snapshot.pr?.kind).toBe("mr");
    expect(snapshot.pr?.url).toBe(url);
    expect((await normalized(claudeProvider, claudePayload)).pr?.kind).toBeUndefined();
  });

  test("an absent prompt_cache object gives an absent promptCache, not an empty one", async () => {
    const { prompt_cache: _omitted, ...withoutCache } = claudePayload;
    const snapshot = await normalized(claudeProvider, withoutCache);

    expect(snapshot.promptCache).toBeUndefined();
  });

  test("a prompt_cache null becomes undefined rather than a rendered zero or epoch", async () => {
    // The payload documents `null` for `expires_at` when the last response reported no cache
    // tokens, for `hit_ratio` while every count is zero, and for `last_miss_at` when there is
    // nothing to report. `null * 1000` is `0`, which is a real instant in 1970 and a real ratio of
    // nothing; absence has to survive the seam.
    const snapshot = await normalized(claudeProvider, {
      ...claudePayload,
      prompt_cache: {
        ...(claudePayload.prompt_cache as Wire),
        expires_at: null,
        hit_ratio: null,
        last_miss_at: null,
      },
    });

    expect(snapshot.promptCache?.expiresAt).toBeUndefined();
    expect(snapshot.promptCache?.hitRatio).toBeUndefined();
    expect(snapshot.promptCache?.lastMissAt).toBeUndefined();
    // The neighbours in the same object still land, so this is dropping a value, not the object.
    expect(snapshot.promptCache?.warm).toBe(true);
  });

  test("a null or causeless last_miss_cause gives absent lastMissCauses", async () => {
    // The payload documents `last_miss_cause: null` until the session's first miss and whenever
    // Claude could not identify a cause; an empty `causes` list says the same thing.

    const nulled = await withCause(null);
    expect(nulled?.lastMissCauses).toBeUndefined();
    expect(nulled?.lastMissAt).toBe(1_738_425_230_000);
    expect((await withCause({ causes: [] }))?.lastMissCauses).toBeUndefined();
  });

  test("a prompt_cache value of the wrong type is dropped, never coerced", async () => {
    const snapshot = await normalized(claudeProvider, {
      ...claudePayload,
      prompt_cache: {
        warm: "yes",
        ttl: "30m",
        expires_at: "1738429200",
        hit_ratio: Number.NaN,
        last_miss_cause: { causes: "tools_changed" },
      },
    });

    // A string `"1738429200"` rendered as an expiry would hide a payload bug behind a plausible
    // instant, and `"30m"` is not one of the two lifetimes Anthropic ships.
    expect(snapshot.promptCache?.warm).toBeUndefined();
    expect(snapshot.promptCache?.ttl).toBeUndefined();
    expect(snapshot.promptCache?.expiresAt).toBeUndefined();
    expect(snapshot.promptCache?.hitRatio).toBeUndefined();
    // A bare string where the list belongs is not a list of one.
    expect(snapshot.promptCache?.lastMissCauses).toBeUndefined();
  });
});

const antigravityPayload = documentedPayload("antigravity");

/** The documented payload with `patch` spread over it, each `undefined` in it a deleted key. */
function antigravityWith(patch: Record<string, unknown>): Wire {
  return Object.fromEntries(
    Object.entries({ ...antigravityPayload, ...patch }).filter(([, value]) => value !== undefined),
  );
}

/**
 * Every leaf of the documented Antigravity payload that the snapshot carries, and where it lands.
 * A value the documented payload does not have (a `null`, another `agent_state`, an omitted
 * key) is an inline case in the describe below.
 */
const ANTIGRAVITY_CARRIED: ReadonlyArray<CarriedRow> = [
  { wire: "cwd", snapshot: "cwd", expect: "/home/user/my-project" },
  {
    wire: "transcript_path",
    snapshot: "transcriptPath",
    expect:
      "/home/user/.gemini/antigravity/brain/12345678-abcd-ef01-2345-6789abcdef01/.system_generated/logs/transcript.jsonl",
  },
  {
    wire: "conversation_id",
    snapshot: "conversationId",
    expect: "12345678-abcd-ef01-2345-6789abcdef01",
  },
  { wire: "conversation_title", snapshot: "sessionName", expect: "Explain the factorial function" },
  { wire: "email", snapshot: "account.email", expect: "developer@example.com" },
  { wire: "plan_tier", snapshot: "account.planTier", expect: "Pro" },
  { wire: "version", snapshot: "version", expect: "1.6.1" },
  { wire: "terminal_width", snapshot: "terminalWidth", expect: 111 },
  { wire: "model.id", snapshot: "model.id", expect: "Gemini Neon (Medium)" },
  { wire: "model.display_name", snapshot: "model.displayName", expect: "Gemini Neon (Medium)" },
  // Carried onto the same field Claude fills from its own `effort.level`. The badge does not show
  // it; `normalizeAntigravity` in `src/providers/antigravity.ts` says why.
  { wire: "model.effort", snapshot: "effort.level", expect: "medium" },
  {
    wire: "workspace.current_dir",
    snapshot: "workspace.currentDir",
    expect: "/home/user/my-project",
  },
  {
    wire: "workspace.project_dir",
    snapshot: "workspace.projectDir",
    expect: "/home/user/my-project",
  },
  { wire: "sandbox.enabled", snapshot: "sandbox.enabled", expect: false },
  { wire: "cycle_mode", snapshot: "executionMode", expect: "plan" },
  { wire: "agent.name", snapshot: "agent.name", expect: "reviewer" },
  { wire: "vim.mode", snapshot: "vim.mode", expect: "NORMAL" },
  { wire: "artifact_count", snapshot: "artifactCount", expect: 2 },
  { wire: "pending_input_count", snapshot: "pendingInputCount", expect: 1 },
  { wire: "tool_confirmation_pending", snapshot: "toolConfirmationPending", expect: true },
  { wire: "task_count", snapshot: "taskCount", expect: 1 },
  { wire: "cost.total_usd", snapshot: "cost.totalCostUsd", expect: 0.4213 },
  {
    wire: "context_window.total_input_tokens",
    snapshot: "contextWindow.totalInputTokens",
    expect: 88_244,
  },
  {
    wire: "context_window.context_window_size",
    snapshot: "contextWindow.contextWindowSize",
    expect: 1_048_576,
  },
  {
    wire: "context_window.used_percentage",
    snapshot: "contextWindow.usedPercentage",
    expect: 14.24,
  },
  {
    wire: "context_window.remaining_percentage",
    snapshot: "contextWindow.remainingPercentage",
    expect: 85.76,
  },
  {
    wire: "context_window.current_usage.input_tokens",
    snapshot: "contextWindow.currentUsage.inputTokens",
    expect: 63_382,
  },
  {
    wire: "context_window.current_usage.output_tokens",
    snapshot: "contextWindow.currentUsage.outputTokens",
    expect: 346,
  },
  {
    wire: "context_window.current_usage.cache_creation_input_tokens",
    snapshot: "contextWindow.currentUsage.cacheCreationInputTokens",
    expect: 0,
  },
  {
    wire: "context_window.current_usage.cache_read_input_tokens",
    snapshot: "contextWindow.currentUsage.cacheReadInputTokens",
    expect: 20_857,
  },
  { wire: "exceeds_200k_tokens", snapshot: "exceeds200kTokens", expect: false },
  // The one element array the docs list, so the one the snapshot carries. The documented payload
  // has one entry, so element zero is the whole array.
  { wire: "subagents.*.name", snapshot: "subagents.0.name", expect: "research" },
  {
    wire: "subagents.*.role",
    snapshot: "subagents.0.role",
    expect: "Summarize the factorial function's callers",
  },
  { wire: "subagents.*.status", snapshot: "subagents.0.status", expect: "running" },
  /*
   * The documented quota has one bucket, `gemini-weekly`, and a Gemini model, so `quotaFamily` in
   * `src/providers/antigravity.ts` picks `gemini` and, with no `gemini-5h` for `normalizeUsage` to
   * bind first, the bucket binds as `usage.0` (`wk`). The bucket ids collapse to one `*`, so each
   * leaf gets one row. The `5h` binding and the family split are covered by the inline quota cases
   * in `test/providers/registry.test.ts`, "Antigravity leaves usage absent for missing and garbage
   * quota wire fields" and its neighbours.
   */
  { wire: "quota.*.remaining_fraction", snapshot: "usage.0.usedPercent", expect: 6 },
  {
    wire: "quota.*.reset_time",
    snapshot: "usage.0.resetsAt",
    expect: Date.parse("2026-07-06T07:50:32Z"),
  },
  // Carried only as its display label: the snapshot keeps no raw copy, because no widget reads
  // one. Each documented value has its own case below.
  { wire: "agent_state", snapshot: "stateLabel", expect: "Idle" },
];

const { icons } = defaultConfig().theme;

const badge = (payload: Wire, agent: "antigravity" | "claude") =>
  renderHud(payload, { ...defaultConfig(), color: false, lines: [[{ type: "model" }]] }, { agent });

describe("Antigravity CLI wire conformance", () => {
  test("the snapshot carries every documented leaf", async () => {
    await expectCarried(antigravityProvider, antigravityPayload, ANTIGRAVITY_CARRIED);
  });

  test("a null current_usage gives an absent currentUsage, not an empty one", async () => {
    // The docs send `current_usage: null` before the first model response, which is the same
    // statement as omitting it; a `{}` on the snapshot would make every token count read zero.
    const snapshot = await normalized(
      antigravityProvider,
      antigravityWith({
        context_window: { ...(antigravityPayload.context_window as Wire), current_usage: null },
      }),
    );

    expect(snapshot.contextWindow?.currentUsage).toBeUndefined();
    expect(snapshot.contextWindow?.totalInputTokens).toBe(88_244);
  });

  test("a null exceeds_200k_tokens is absence", async () => {
    // Documented as a bool, `null` before the first model response.
    const snapshot = await normalized(
      antigravityProvider,
      antigravityWith({ exceeds_200k_tokens: null }),
    );

    expect(snapshot.exceeds200kTokens).toBeUndefined();
  });

  test("email and plan_tier land on one account fact, and only Antigravity's adapter fills it", async () => {
    expect((await normalized(antigravityProvider, antigravityPayload)).account).toEqual({
      email: "developer@example.com",
      planTier: "Pro",
    });

    // Neither fact a string: no account at all, not an empty one.
    const absent = await normalized(
      antigravityProvider,
      antigravityWith({ email: 7, plan_tier: null }),
    );
    expect(absent.account).toBeUndefined();

    // Claude's wire states no account; the shared normalizer does not read `email` for it, and
    // the Claude adapter ignores a `plan_tier` it never documented.
    const claude = await normalized(claudeProvider, {
      ...claudePayload,
      email: "wire@example.test",
      plan_tier: "Google AI Pro",
    });
    expect(claude.account).toBeUndefined();
    expect(claude as Record<string, unknown>).not.toHaveProperty("email");
  });

  describe("the model badge's qualifier is a fact each adapter supplies", () => {
    test("Antigravity carries the tier and never the effort, even with model.effort on the wire", async () => {
      // The documented payload sends both `model.effort` and `plan_tier`; Antigravity keeps the
      // tier.
      expect(at(antigravityPayload, "model.effort")).toBe("medium");
      expect((await normalized(antigravityProvider, antigravityPayload)).modelQualifier).toEqual({
        kind: "tier",
        value: "Pro",
      });
      expect(await badge(antigravityPayload, "antigravity")).toBe(
        `${icons.model}Neon Med · ${icons.pro}Pro`,
      );
    });

    test("an Antigravity tier other than Pro gets no Pro icon", async () => {
      expect(await badge(antigravityWith({ plan_tier: "Enterprise" }), "antigravity")).toBe(
        `${icons.model}Neon Med · Enterprise`,
      );
    });

    test("Claude carries its effort level, which the badge shows as sent", async () => {
      expect((await normalized(claudeProvider, claudePayload)).modelQualifier).toEqual({
        kind: "effort",
        value: "high",
      });
      expect(await badge(claudePayload, "claude")).toBe(`${icons.model}Opus · high`);
    });
  });

  test("conversation_title edge cases: empty, whitespace, non-string, null all leave sessionName undefined", async () => {
    const testCases = [
      { input: "", desc: "empty string" },
      { input: "   ", desc: "whitespace only" },
      { input: 42, desc: "number" },
      { input: null, desc: "null" },
    ];

    for (const { input, desc } of testCases) {
      const snapshot = await normalized(
        antigravityProvider,
        antigravityWith({ conversation_title: input }),
      );
      expect(snapshot.sessionName, `conversation_title: ${desc}`).toBeUndefined();
    }
  });

  test("conversation_id lands on conversationId, and a blank or non-string value is absence", async () => {
    expect(
      (await normalized(antigravityProvider, antigravityWith({ conversation_id: "conv-1" })))
        .conversationId,
    ).toBe("conv-1");
    for (const input of ["", "   ", 42, null]) {
      expect(
        (await normalized(antigravityProvider, antigravityWith({ conversation_id: input })))
          .conversationId,
        `conversation_id: ${JSON.stringify(input)}`,
      ).toBeUndefined();
    }
  });
});
