/*
 * An authored `fg` colours every widget's main text, and `icon = false` removes
 * every declaring widget's glyph, because precedence and glyph gating are decided once.
 *
 * The three colour levels (the widget's declared default, a state tone the renderer
 * chooses, the descriptor's `fg`) are asserted here against every widget, across the states that
 * paint a state or level colour. The detail tier is not one of the three: it answers to
 * `detail_fg`, so a span that takes `detail_fg` is the detail tier and keeps the theme's detail
 * colour while `detail_fg` is unset.
 */

import { describe, expect, test } from "bun:test";
import { parseColor, sameColor } from "../../src/text/color";
import type { Color } from "../../src/text/color";
import { defaultConfig } from "../../src/config/cascade";
import type { Config, WidgetDescriptor } from "../../src/config/types";
import type { FileStat } from "../../src/platform/platformRuntime";
import { memoizeReadingStore } from "../../src/readings/store";
import { emptySessionInfo } from "../../src/session/types";
import type { Activity, SessionInfo } from "../../src/session/types";
import type { HudSnapshot } from "../../src/providers/snapshot";
import { withBase } from "../../src/text/styled";
import type { StyledText } from "../../src/text/styled";
import { renderWidgetSpans } from "../../src/widgets/catalog";
import type { WidgetRenderContext } from "../../src/widgets/types";
import { commandReading } from "../../src/widgets/commandRunner";
import { TASK_VOCABULARY } from "../../src/widgets/taskWidgets";
import type { SubagentTask, TaskRenderContext } from "../../src/widgets/taskWidgets";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { plain } from "../helpers/ansi";
import { makeWidgetCtx } from "../helpers/widgetContext";

/** The authored colours. No built-in theme or palette uses either. */
const FG = "#0d1e2f";
const DETAIL_FG = "#2f1e0d";
/** The same colours as the values a span carries. */
const FG_COLOR = parseColor(FG);
const DETAIL_COLOR = parseColor(DETAIL_FG);

const NOW = new Date("2026-08-08T12:00:00.000Z");
const config: Config = { ...defaultConfig(), color: true };
const { theme, palette } = config;

/** Where the reading store keeps command readings for the mock account. */
const COMMAND_READING_DIR = "/mock/home/.cache/agent-statusbar/command";

/**
 * A runtime whose store answers every command reading with `value`, so `battery`, `command` and
 * `script` render without running anything.
 */
function runtimeWithCommandReading(value: string): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime();
  runtime.setNow(NOW);
  runtime.readdirSync = (directoryPath: string): Array<string> =>
    directoryPath.startsWith(COMMAND_READING_DIR)
      ? ["1.00000000-0000-4000-8000-000000000000.result.json"]
      : [];
  runtime.statSync = (filePath: string): FileStat | null =>
    filePath.startsWith(COMMAND_READING_DIR)
      ? {
          isFile: () => true,
          isDirectory: () => false,
          isSymbolicLink: () => false,
          mtimeMs: NOW.getTime(),
          size: 1,
        }
      : null;
  runtime.readFileSync = (filePath: string): string => {
    if (!filePath.startsWith(COMMAND_READING_DIR)) {
      throw new Error(`unexpected read: ${filePath}`);
    }
    return JSON.stringify({ v: commandReading().version, at: NOW.getTime(), value });
  };
  return runtime;
}

const activity: Activity = {
  tools: [
    {
      id: "run",
      name: "Bash",
      target: "bun test",
      status: "running",
      startTime: new Date("2026-08-08T11:59:00.000Z"),
    },
    {
      id: "err",
      name: "Edit",
      status: "error",
      startTime: new Date("2026-08-08T11:58:00.000Z"),
      endTime: new Date("2026-08-08T11:58:01.000Z"),
    },
    {
      id: "done",
      name: "Read",
      status: "completed",
      startTime: new Date("2026-08-08T11:57:00.000Z"),
      endTime: new Date("2026-08-08T11:57:01.000Z"),
    },
  ],
  agents: [
    {
      id: "a1",
      type: "Explore",
      model: "claude-opus-4-6",
      description: "Find every caller",
      status: "running",
      startTime: new Date("2026-08-08T11:58:00.000Z"),
    },
    {
      id: "a2",
      type: "Plan",
      status: "completed",
      startTime: new Date("2026-08-08T11:50:00.000Z"),
      endTime: new Date("2026-08-08T11:55:00.000Z"),
    },
  ],
  todos: [
    { content: "Write the test", status: "completed" },
    { content: "Make it pass", status: "in_progress" },
  ],
};

const session: SessionInfo = {
  ...emptySessionInfo(),
  skills: ["tdd", "grilling"],
  mcpServers: ["github", "postgres"],
  mcpErrors: [],
  compactions: 2,
  outputTokensPerSec: 41.5,
  sessionName: "fg precedence",
  permissionMode: "acceptEdits",
  tokens: { inputTokens: 1000, outputTokens: 200, cacheCreationTokens: 300, cacheReadTokens: 700 },
};

const snapshot: HudSnapshot = {
  modelLabel: "Opus 4.6",
  modelQualifier: { kind: "effort", value: "high" },
  stateLabel: "Idle",
  contextPercent: 42,
  version: "2.1.0",
  sessionName: "fg precedence",
  contextWindow: {
    totalInputTokens: 418_000,
    contextWindowSize: 1_000_000,
    currentUsage: {
      inputTokens: 1000,
      cacheCreationInputTokens: 300,
      cacheReadInputTokens: 700,
    },
  },
  usage: [
    { label: "5h", usedPercent: 40, resetsAt: NOW.getTime() + 7_200_000 },
    { label: "wk", usedPercent: 92, resetsAt: NOW.getTime() + 2 * 86_400_000 },
  ],
  workspace: {
    addedDirs: ["/work/shared", "/work/vendor"],
    repo: { host: "github.com", owner: "o", name: "r" },
  },
  agent: { name: "reviewer" },
  subagents: [{ name: "one" }, { name: "two" }],
  taskCount: 3,
  pendingInputCount: 0,
  artifactCount: 4,
  executionMode: "plan",
  exceeds200kTokens: true,
  cost: { totalCostUsd: 1.25, totalDurationMs: 510_000, totalLinesAdded: 12, totalLinesRemoved: 3 },
  fastMode: true,
  thinking: { enabled: true },
  outputStyle: { name: "Explanatory" },
  vim: { mode: "NORMAL" },
  worktree: { name: "feat-293", originalBranch: "main" },
  pr: { number: 293 },
  sandbox: { enabled: true },
  toolConfirmationPending: true,
};

function hudContext(overrides: Partial<WidgetRenderContext> = {}): WidgetRenderContext {
  const runtime = runtimeWithCommandReading("42%");
  return makeWidgetCtx({
    config,
    snapshot,
    now: NOW,
    cwd: "/work/agent-statusbar",
    runtime,
    readingStore: memoizeReadingStore(runtime, NOW),
    readings: {
      activity,
      session,
      sessionMeta: session,
      workspace: { memoryFile: "CLAUDE.md", rulesCount: 2, mcpCount: 3, hooksCount: 1 },
      gitBranch: "feat-293",
      gitStatus: {
        isDirty: true,
        ahead: 1,
        behind: 2,
        stats: { modified: 1, added: 1, deleted: 0, untracked: 0 },
      },
      account: { method: "API Key", plan: "Claude Max" },
    },
    ...overrides,
  });
}

/** One HUD widget in one state. `tone` is the state colour the state paints when `fg` is unset. */
interface HudCase {
  readonly name: string;
  readonly widget: WidgetDescriptor;
  readonly snapshot?: Partial<HudSnapshot>;
  readonly readings?: Partial<WidgetRenderContext["readings"]>;
  readonly tone?: Color;
}

const HUD_CASES: ReadonlyArray<HudCase> = [
  { name: "added_dirs", widget: { type: "added_dirs" } },
  { name: "agent_name", widget: { type: "agent_name" } },
  ...(
    [
      ["Idle", theme.state_idle],
      ["Reviewing", theme.state_busy],
      ["Working", theme.state_busy],
      ["Auth", theme.state_auth],
      ["Error", theme.state_error],
      ["Compiling", theme.state_unknown],
    ] as const
  ).map(([stateLabel, tone]): HudCase => ({
    name: `agent_state ${stateLabel}`,
    widget: { type: "agent_state" },
    snapshot: { stateLabel, toolConfirmationPending: false, pendingInputCount: 0 },
    tone,
  })),
  {
    name: "agent_state needs input (confirmation)",
    widget: { type: "agent_state" },
    tone: theme.state_needs_input,
  },
  {
    name: "agent_state needs input (pending input)",
    widget: { type: "agent_state" },
    snapshot: { toolConfirmationPending: false, pendingInputCount: 1 },
    tone: theme.state_needs_input,
  },
  { name: "agents stacked", widget: { type: "agents" } },
  { name: "agents inline", widget: { type: "agents", style: "inline" } },
  { name: "auth", widget: { type: "auth" } },
  { name: "battery", widget: { type: "battery" } },
  { name: "cache summary", widget: { type: "cache", format: "summary" } },
  {
    name: "cache state HOT with a miss cause",
    widget: { type: "cache", format: "state" },
    snapshot: {
      promptCache: {
        warm: true,
        ttl: "5m",
        expiresAt: NOW.getTime() + 180_000,
        lastMissAt: NOW.getTime() - 120_000,
        lastMissCauses: ["tools_changed"],
      },
    },
    tone: theme.progress_low,
  },
  {
    name: "cache state COLD",
    widget: { type: "cache", format: "state" },
    snapshot: { promptCache: { warm: false } },
  },
  {
    name: "cache state COLD with a miss cause",
    widget: { type: "cache", format: "state" },
    snapshot: {
      promptCache: {
        warm: false,
        ttl: "5m",
        expiresAt: NOW.getTime() - 60_000,
        lastMissAt: NOW.getTime() - 360_000,
        lastMissCauses: ["system_prompt_changed"],
      },
    },
  },
  { name: "command", widget: { type: "command", command: "date" } },
  { name: "compactions", widget: { type: "compactions" } },
  ...(
    [
      [12, theme.progress_low],
      [60, theme.progress_medium],
      [80, theme.progress_medium_high],
      [95, theme.progress_high],
    ] as const
  ).flatMap(([contextPercent, tone]): Array<HudCase> => [
    {
      name: `context bar at ${contextPercent}%`,
      widget: { type: "context", style: "bar", format: "both" },
      snapshot: { contextPercent },
      tone,
    },
    {
      name: `context compact at ${contextPercent}%`,
      widget: { type: "context", style: "compact" },
      snapshot: { contextPercent },
      tone,
    },
  ]),
  { name: "context tokens", widget: { type: "context", style: "tokens", format: "tokens" } },
  { name: "cost", widget: { type: "cost" } },
  ...(
    [
      ["memory", theme.counter_memory],
      ["rules", theme.counter_rules],
      ["mcp", theme.counter_mcps],
      ["hooks", theme.counter_hooks],
      ["subagents", theme.counter_subagents],
      ["tasks", theme.counter_tasks],
      ["pending_input", theme.counter_pending_input],
      ["artifacts", theme.counter_artifacts],
    ] as const
  ).map(([counter, tone]): HudCase => ({
    name: `counters ${counter}`,
    widget: { type: "counters", include: [counter] },
    snapshot: { pendingInputCount: 2 },
    tone,
  })),
  { name: "counters, the whole row", widget: { type: "counters" } },
  { name: "cwd", widget: { type: "cwd" } },
  { name: "execution_mode", widget: { type: "execution_mode" } },
  { name: "flags", widget: { type: "flags" } },
  { name: "git", widget: { type: "git", stats: "both" } },
  { name: "host_info", widget: { type: "host_info" } },
  { name: "lines_changed", widget: { type: "lines_changed" } },
  { name: "mcp", widget: { type: "mcp" } },
  {
    name: "mcp with an error",
    widget: { type: "mcp" },
    readings: { session: { ...session, mcpErrors: ["github"] } },
    tone: theme.tool_confirm,
  },
  { name: "model", widget: { type: "model" } },
  { name: "output_style", widget: { type: "output_style" } },
  { name: "pr without a review state", widget: { type: "pr" } },
  ...(
    [
      ["approved", palette.success],
      ["pending", palette.warning],
      ["changes_requested", palette.danger],
      ["draft", palette.muted],
    ] as const
  ).map(([reviewState, tone]): HudCase => ({
    name: `pr ${reviewState}`,
    widget: { type: "pr" },
    snapshot: { pr: { number: 293, reviewState } },
    tone,
  })),
  { name: "repo", widget: { type: "repo" } },
  { name: "sandbox", widget: { type: "sandbox" }, tone: theme.sandbox },
  { name: "script", widget: { type: "script", script: "date" } },
  { name: "separator", widget: { type: "separator" } },
  { name: "session_name", widget: { type: "session_name" } },
  { name: "skills", widget: { type: "skills" } },
  { name: "system_load", widget: { type: "system_load" } },
  { name: "text", widget: { type: "text", template: "on {git.branch}" } },
  { name: "time", widget: { type: "time" } },
  { name: "todos in progress", widget: { type: "todos" } },
  { name: "token_speed", widget: { type: "token_speed" } },
  { name: "tool_confirmation", widget: { type: "tool_confirmation" } },
  { name: "tools", widget: { type: "tools" }, tone: theme.tool_confirm },
  {
    name: "usage bar at 40%",
    widget: { type: "usage" },
    snapshot: { usage: [{ label: "5h", usedPercent: 40, resetsAt: NOW.getTime() + 7_200_000 }] },
  },
  {
    name: "usage bar at 92%",
    widget: { type: "usage" },
    snapshot: { usage: [{ label: "5h", usedPercent: 92, resetsAt: NOW.getTime() + 7_200_000 }] },
    tone: theme.progress_high,
  },
  { name: "usage, two windows", widget: { type: "usage" } },
  { name: "usage as text", widget: { type: "usage", style: "text" } },
  { name: "version", widget: { type: "version" } },
  { name: "vim", widget: { type: "vim" } },
  { name: "worktree", widget: { type: "worktree", format: "long" } },
];

function renderCase(entry: HudCase, extra: Partial<WidgetDescriptor> = {}): StyledText {
  const base = hudContext();
  const ctx = {
    ...base,
    snapshot: { ...base.snapshot, ...entry.snapshot },
    readings: { ...base.readings, ...entry.readings },
  };
  return renderWidgetSpans({ ...entry.widget, ...extra }, ctx);
}

/** Spans that carry characters and whose style the HUD owns. */
function painted(spans: StyledText): StyledText {
  return spans.filter((span) => span.kind !== "raw" && span.text !== "");
}

function foregrounds(spans: StyledText): Array<Color | undefined> {
  return painted(spans).map((span) => (span.kind === "raw" ? undefined : span.style?.fg));
}

/** Each case as a `[name, case]` row, so the case's name titles its tests. */
function named<T extends { readonly name: string }>(
  cases: ReadonlyArray<T>,
): Array<readonly [string, T]> {
  return cases.map((entry) => [entry.name, entry] as const);
}

/** The cases whose `tone` the state paints while `fg` is unset. */
const HUD_STATE_COLOUR_CASES = HUD_CASES.filter((entry) => entry.tone !== undefined);

const HUD_FG_CASES = HUD_CASES.filter(
  (entry) =>
    ![
      "agent_state Reviewing",
      "agent_state Working",
      "agent_state Auth",
      "agent_state Error",
      "agent_state Compiling",
      "agent_state needs input (pending input)",
      "context bar at 60%",
      "context compact at 60%",
      "context bar at 80%",
      "context compact at 80%",
      "context compact at 95%",
      "pr pending",
      "pr changes_requested",
      "pr draft",
      "usage bar at 92%",
    ].includes(entry.name),
);

const HUD_DETAIL_TIER_CASES = HUD_CASES.filter((entry) =>
  [
    "agents stacked",
    "agents inline",
    "cache state HOT with a miss cause",
    "cache state COLD with a miss cause",
    "context bar at 12%",
    "context compact at 12%",
    "context bar at 95%",
    "context tokens",
    "cost",
    "flags",
    "model",
    "todos in progress",
    "tools",
    "usage bar at 40%",
    "usage, two windows",
    "usage as text",
  ].includes(entry.name),
);

describe("an authored fg colours every widget's main text", () => {
  describe.each(named(HUD_STATE_COLOUR_CASES))("%s", (_name, entry) => {
    test("renders text, and the state's own colour while fg is unset", () => {
      const spans = renderCase(entry);
      expect(plain(spans).trim()).not.toBe("");
      if (entry.tone !== undefined) {
        expect(foregrounds(spans)).toContainEqual(entry.tone);
      }
    });
  });

  describe.each(named(HUD_FG_CASES))("%s", (_name, entry) => {
    test("paints every non-detail span in the authored fg", () => {
      // `detail_fg` marks the detail tier: every span is either the authored `fg` or that.
      const spans = renderCase(entry, { fg: FG, detail_fg: DETAIL_FG });
      const colours = foregrounds(spans);
      expect(colours).toContainEqual(FG_COLOR);
      for (const colour of colours) {
        expect([FG_COLOR, DETAIL_COLOR]).toContainEqual(colour!);
      }
    });
  });

  describe.each(named(HUD_DETAIL_TIER_CASES))("%s", (_name, entry) => {
    test("keeps the detail tier in the theme's detail colour while detail_fg is unset", () => {
      const marked = foregrounds(renderCase(entry, { fg: FG, detail_fg: DETAIL_FG }));
      const spans = renderCase(entry, { fg: FG });
      expect(foregrounds(spans)).toEqual(
        marked.map((colour) =>
          colour !== undefined && sameColor(colour, DETAIL_COLOR) ? theme.detail : FG_COLOR,
        ),
      );
    });
  });

  test("leaves a raw command's own bytes alone", () => {
    const runtime = runtimeWithCommandReading("\x1b[35mraw\x1b[0m");
    const spans = renderWidgetSpans(
      { type: "command", command: "date", raw: true, fg: FG },
      hudContext({ runtime, readingStore: memoizeReadingStore(runtime, NOW) }),
    );
    expect(spans).toEqual([{ kind: "raw", text: "\x1b[35mraw\x1b[0m" }]);
  });
});

/** One task in one state, on the agent panel's row. */
interface TaskCase {
  readonly name: string;
  readonly widget: WidgetDescriptor;
  readonly task?: Partial<SubagentTask>;
  readonly tone?: Color;
}

const TASK: SubagentTask = {
  id: "task-1",
  name: "reviewer",
  type: "general-purpose",
  status: "running",
  description: "Review the change",
  label: "Review",
  startTime: NOW.getTime() / 1000 - 90,
  model: "anthropic/claude-opus-5",
  effort: "high",
  contextWindowSize: 100_000,
  tokenCount: 50_000,
  cwd: "/work/project",
};

const TASK_CASES: ReadonlyArray<TaskCase> = [
  ...(
    [
      ["running", theme.state_busy],
      ["completed", palette.success],
      ["failed", palette.danger],
      ["pending", palette.warning],
      ["killed", theme.muted],
      ["paused-new-state", theme.muted],
    ] as const
  ).flatMap(([status, tone]): Array<TaskCase> => [
    { name: `status ${status}`, widget: { type: "status" }, task: { status }, tone },
  ]),
  { name: "identity", widget: { type: "identity" } },
  { name: "description", widget: { type: "description" } },
  { name: "model", widget: { type: "model" } },
  { name: "effort", widget: { type: "effort" } },
  ...(
    [
      [10_000, theme.progress_low],
      [95_000, theme.progress_high],
    ] as const
  ).flatMap(([tokenCount, tone]): Array<TaskCase> => [
    {
      name: `context bar at ${tokenCount / 1000}%`,
      widget: { type: "context", style: "bar" },
      task: { tokenCount },
      tone,
    },
    {
      name: `context percent at ${tokenCount / 1000}%`,
      widget: { type: "context" },
      task: { tokenCount },
      tone,
    },
  ]),
  { name: "tokens", widget: { type: "tokens" } },
  { name: "elapsed", widget: { type: "elapsed" } },
  { name: "cwd", widget: { type: "cwd" } },
  { name: "separator", widget: { type: "separator" } },
];

function renderTask(entry: TaskCase, extra: Partial<WidgetDescriptor> = {}): StyledText {
  const ctx: TaskRenderContext = { task: { ...TASK, ...entry.task }, config, now: NOW };
  const cell = TASK_VOCABULARY.render({ ...entry.widget, ...extra }, ctx);
  return withBase(cell.text, cell.base);
}

const TASK_FG_CASES = TASK_CASES.filter(
  (entry) =>
    ![
      "status completed",
      "status failed",
      "status pending",
      "status killed",
      "status paused-new-state",
      "context bar at 95%",
      "context percent at 95%",
    ].includes(entry.name),
);

describe("an authored fg colours every task row widget's text", () => {
  describe.each(named(TASK_CASES.filter((entry) => entry.tone !== undefined)))(
    "%s",
    (_name, entry) => {
      test("renders text, and the state's own colour while fg is unset", () => {
        const spans = renderTask(entry);
        expect(plain(spans).trim()).not.toBe("");
        if (entry.tone !== undefined) {
          expect(foregrounds(spans)).toContainEqual(entry.tone);
        }
      });
    },
  );

  describe.each(named(TASK_FG_CASES))("%s", (_name, entry) => {
    test("paints every span in the authored fg", () => {
      const colours = foregrounds(renderTask(entry, { fg: FG }));
      expect(colours.length).toBeGreaterThan(0);
      for (const colour of colours) {
        expect(colour).toEqual(FG_COLOR);
      }
    });
  });
});

/** Every widget that declares the `icon` option, the glyph it draws, and text it draws beside it. */
const ICON_CASES: ReadonlyArray<readonly [WidgetDescriptor, string, string]> = [
  [{ type: "host_info" }, theme.icons.host, "mock-host"],
  [{ type: "battery" }, theme.icons.battery, "42%"],
  [{ type: "cwd" }, theme.icons.cwd, "agent-statusbar"],
  [{ type: "mcp" }, theme.icons.mcps, "MCPs (2): github, postgres"],
  [{ type: "skills" }, theme.icons.rules, "Skills (2): tdd, grilling"],
  [{ type: "tools" }, theme.icons.tasks, "Bash: bun test"],
  [{ type: "agents" }, theme.icons.subagents, "Explore [Opus 4.6]: Find every caller"],
  [{ type: "todos" }, theme.icons.todos, "Make it pass"],
];

/** The literal glyph runs the status-list widgets draw beside their slot glyph. */
const GLYPH_RUNS = /[◐✓⚠▸]/;

describe("icon = false removes every declaring widget's glyph", () => {
  test.each(ICON_CASES.map(([widget, glyph, text]) => [widget.type, widget, glyph, text] as const))(
    "%s",
    (_type, widget, glyph, text) => {
      expect(glyph.trim()).not.toBe("");
      const shown = plain(renderCase({ name: widget.type, widget }));
      const hidden = plain(renderCase({ name: widget.type, widget }, { icon: false }));

      expect(shown).toContain(glyph);
      expect(shown).toContain(text);
      expect(hidden).not.toContain(glyph);
      expect(hidden).not.toMatch(GLYPH_RUNS);
      expect(hidden).toContain(text);
    },
  );

  test("removes the task row's status glyph and leaves its label", () => {
    const ctx: TaskRenderContext = { task: TASK, config, now: NOW };
    const shown = plain(TASK_VOCABULARY.render({ type: "status" }, ctx).text);
    const hidden = plain(TASK_VOCABULARY.render({ type: "status", icon: false }, ctx).text);
    expect(shown).toBe("◐");
    expect(hidden).toBe("running");
  });
});
