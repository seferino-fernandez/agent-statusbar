/**
 * `COLLECTORS`: one entry per reading a widget can ask for.
 *
 * Each entry answers three questions itself (how the reading is read, whether a provider can
 * supply it, and whether it must wait for conservative planning), and the registry does nothing
 * but iterate: it never names a reading. Adding one is one entry plus one key on
 * `WidgetReadings`.
 */

import { authInfoFromAccount, getAuthInfo } from "./auth";
import { branchOf } from "../workspace/gitInfo";
import { readGitStatus } from "../workspace/gitStatus";
import type { PlatformRuntime } from "../platform/platformRuntime";
import type { ReadingStore } from "../readings/registry";
import type { ChosenRepository } from "../workspace/repository";
import { sanitizeDisplayText } from "../text/sanitize";
import { scanAntigravityTranscript } from "../session/antigravityTranscript";
import { scanClaudeTranscript } from "../session/claudeTranscript";
import type { ClaudeTranscriptScan } from "../session/claudeTranscript";
import { emptyActivity, emptySessionInfo } from "../session/types";
import type { Activity } from "../session/types";
import type { HudSnapshot } from "./snapshot";
import { WIDGET_DATA_NEEDS } from "../widgets/define";
import type { WidgetDataNeed, WidgetReadings } from "../widgets/define";
import type { WorkspaceContextEngine } from "../workspace/workspaceContext";
import type { AgentType } from "./types";

/** Everything a collector may read. Deliberately narrow: no config, and no other reading. */
export interface CollectorContext {
  readonly provider: AgentType;
  readonly snapshot: HudSnapshot;
  /** The render's working directory: the payload's current directory, else its `cwd`. */
  readonly cwd: string;
  readonly now: Date;
  readonly runtime: PlatformRuntime;
  /**
   * This render's one repository, chosen by `chooseRepository` on first call and shared by every
   * collector that reads a repository, so none of them chooses a directory of its own. A function
   * rather than an answer so that a render reading nothing from a repository stats no candidate.
   */
  readonly repository: () => ChosenRepository | null;
  /**
   * This render's one `ReadingStore`, on the render clock, built on first call. A function rather
   * than a store so that a collector which takes no persistent reading never builds one.
   */
  readonly readingStore: () => ReadingStore;
  readonly workspaceEngine: WorkspaceContextEngine;
}

interface Collector<K extends WidgetDataNeed> {
  readonly need: K;
  /**
   * True when this reading may only be taken after the layout has been planned conservatively.
   *
   * `gitStatus` is the expensive one, and a row that would drop the widget needing it
   * must not pay for it. Deferral is a property of the reading, so it is stated here rather than
   * as a set the registry keeps beside the chain.
   */
  readonly deferred: boolean;
  /**
   * Whether this reading can be taken at all in this context.
   *
   * A collector that cannot run for a provider says so itself, rather than a provider describing
   * collectors it has never heard of.
   */
  readonly available: (context: CollectorContext) => boolean;
  readonly collect: (context: CollectorContext) => WidgetReadings[K];
  /** What the reading becomes when `collect` throws. Fail-soft is the rule. */
  readonly onFailure: WidgetReadings[K];
}

const claudeTranscriptScans = new WeakMap<CollectorContext, ClaudeTranscriptScan>();

/**
 * Share one transcript scan between the two Claude collectors in a collection pass.
 *
 * This is a private implementation detail of collectors that adapt one source into two readings,
 * not one collector reading another collector's result. ProviderRegistry creates one context per
 * eager pass, both readings are eager, and CollectorContext stays narrow and reading-free.
 *
 * Both collectors yield their empty readings until the scan has caught up. A cold
 * cursor reads one budget from byte zero per render, and its head-of-file readings would show the
 * session as it was hours ago; empty is the same fail-soft outcome as a missing transcript.
 */
function claudeTranscriptScan(context: CollectorContext): ClaudeTranscriptScan {
  const cached = claudeTranscriptScans.get(context);
  if (cached) {
    return cached;
  }
  const scan = scanClaudeTranscript(context.snapshot.transcriptPath, {
    runtime: context.runtime,
    now: context.now,
    readingStore: context.readingStore,
    apiDurationMs: context.snapshot.cost?.totalApiDurationMs,
  });
  claudeTranscriptScans.set(context, scan);
  return scan;
}

/**
 * Antigravity's activity: agents from the payload, tools from the transcript, and no todos.
 *
 * Agents adapt only the documented `subagents[]` shape (`name`, `role`, `status`). The docs give a
 * `task_count` but no task entries, so no task list is rendered. The shared display sanitizer
 * strips ANSI, terminal controls, and bidi controls before payload text can reach a widget. Agents
 * render from the first frame; only the transcript-derived tools wait for the scan to catch up, as
 * Claude's readings do. Antigravity has no todo list: its `manage_task` tool only manages
 * background commands.
 */
function antigravityActivity(context: CollectorContext): Activity {
  const agents: Activity["agents"] = [];
  for (const [index, subagent] of (context.snapshot.subagents ?? []).entries()) {
    if (subagent.status !== "running" && subagent.status !== "completed") {
      continue;
    }
    const type = sanitizeDisplayText(subagent.name ?? "", { mode: "strip" });
    if (!type) {
      continue;
    }
    const description = sanitizeDisplayText(subagent.role ?? "", { mode: "strip" });
    agents.push({
      id: `subagent:${index}`,
      type,
      ...(description ? { description } : {}),
      status: subagent.status,
    });
  }
  const scan = scanAntigravityTranscript(context.snapshot, {
    runtime: context.runtime,
    now: context.now,
    readingStore: context.readingStore,
  });
  return { tools: scan.caughtUp ? scan.tools : [], agents, todos: [] };
}

const activity: Collector<"activity"> = {
  need: "activity",
  deferred: false,
  available: (context) =>
    context.provider === "antigravity" ||
    (context.provider === "claude" && Boolean(context.snapshot.transcriptPath)),
  onFailure: undefined,
  collect(context) {
    if (context.provider === "antigravity") {
      return antigravityActivity(context);
    }
    const scan = claudeTranscriptScan(context);
    return scan.caughtUp ? scan.activity : emptyActivity();
  },
};

const session: Collector<"session"> = {
  need: "session",
  deferred: false,
  // The transcript is Claude Code's, and there is nothing to scan without a path to one.
  available: (context) => context.provider === "claude" && Boolean(context.snapshot.transcriptPath),
  onFailure: undefined,
  collect(context) {
    const scan = claudeTranscriptScan(context);
    return scan.caughtUp ? scan.session : emptySessionInfo();
  },
};

const workspace: Collector<"workspace"> = {
  need: "workspace",
  deferred: false,
  available: () => true,
  onFailure: undefined,
  collect(context) {
    return context.workspaceEngine.inspect(context.cwd, context.provider, context.repository());
  },
};

const gitBranch: Collector<"gitBranch"> = {
  need: "gitBranch",
  deferred: false,
  available: () => true,
  onFailure: "",
  collect(context) {
    return branchOf(context.repository(), context.runtime);
  },
};

const gitStatus: Collector<"gitStatus"> = {
  need: "gitStatus",
  deferred: true,
  available: () => true,
  onFailure: null,
  collect(context) {
    return readGitStatus(context.repository(), context.runtime, context.readingStore);
  },
};

/**
 * The signed-in account, from the provider that is rendering.
 *
 * Claude Code's payload states no account, so its branch reads Claude's local configuration
 * (`getAuthInfo`: OAuth account, `ANTHROPIC_API_KEY` precedence, fail-silent). Antigravity's
 * payload states its own, so its branch maps `snapshot.account` and never reads Claude's
 * configuration or environment: an Antigravity render showing Claude's account, or `API Key`,
 * would be a different agent's identity. Only a placed `auth` widget asks for it, so a render
 * without one never opens Claude's configuration file.
 */
const account: Collector<"account"> = {
  need: "account",
  deferred: false,
  available: () => true,
  onFailure: null,
  collect(context) {
    if (context.provider === "antigravity") {
      return authInfoFromAccount(context.snapshot.account);
    }
    return getAuthInfo(context.runtime);
  },
};

/**
 * The table, keyed by need.
 *
 * Typed as a total map over `WidgetDataNeed`, so a need a widget can declare and a collector that
 * can supply it are the same list by construction: that is the check `assembleCatalog` performs
 * against `WIDGET_DATA_NEEDS`, made structural.
 */
export type CollectorTable = { readonly [K in WidgetDataNeed]: Collector<K> };

export const COLLECTORS: CollectorTable = Object.freeze({
  activity,
  session,
  workspace,
  gitBranch,
  gitStatus,
  account,
});

/** Needs whose collector waits for conservative planning, derived rather than restated. */
export function deferredNeeds(table: CollectorTable = COLLECTORS): ReadonlySet<WidgetDataNeed> {
  return new Set(WIDGET_DATA_NEEDS.filter((need) => table[need].deferred));
}
