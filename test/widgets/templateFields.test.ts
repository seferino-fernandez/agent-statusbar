import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../../src/config/cascade";
import { claudeProvider } from "../../src/providers/claude";
import type { HudSnapshot } from "../../src/providers/snapshot";
import {
  TEMPLATE_FIELD_NAMES,
  parseTemplate,
  renderTemplate,
  templateNeeds,
} from "../../src/widgets/templateFields";
import type { ParsedTemplate } from "../../src/widgets/templateFields";
import { renderWidget } from "../../src/widgets/catalog";
import type { WidgetRenderContext } from "../../src/widgets/types";
import { makeWidgetCtx, WIDGET_CTX_NOW } from "../helpers/widgetContext";
import { documentedPayload } from "../helpers/fixtures";

/** One snapshot that carries every fact the vocabulary can name. */
const FULL_SNAPSHOT: HudSnapshot = {
  modelLabel: "Claude Sonnet 4.5",
  model: { id: "claude-sonnet-4-5-20250929" },
  contextPercent: 46,
  contextWindow: {
    totalInputTokens: 92_000,
    contextWindowSize: 200_000,
    remainingPercentage: 54,
  },
  cost: {
    totalCostUsd: 1.234,
    totalDurationMs: 3_723_000,
    totalLinesAdded: 120,
    totalLinesRemoved: 34,
  },
  workspace: { currentDir: "/repo/agent-statusbar", projectDir: "/repo" },
  usage: [
    { label: "5h", usedPercent: 15.4, resetsAt: Date.parse("2026-08-08T14:00:00.000Z") },
    { label: "7d", usedPercent: 40, resetsAt: Date.parse("2026-08-11T12:00:00.000Z") },
    { label: "opus", usedPercent: 4, resetsAt: Date.parse("2026-08-11T12:00:00.000Z") },
  ],
  agent: { name: "reviewer" },
  stateLabel: "Working",
  version: "v2.1.225",
  account: { planTier: "Google AI Pro" },
  sessionName: "text-widget",
  effort: { level: "high" },
  outputStyle: { name: "verbose" },
};

const FULL_READINGS: WidgetRenderContext["readings"] = {
  gitBranch: "feat-text-widget",
  gitStatus: {
    isDirty: true,
    ahead: 2,
    behind: 1,
    stats: { modified: 1, added: 0, deleted: 0, untracked: 0 },
  },
  activity: {
    tools: [
      { id: "1", name: "Read", status: "running", startTime: new Date() },
      { id: "2", name: "Edit", status: "completed", startTime: new Date() },
    ],
    agents: [{ id: "a", type: "Explore", status: "running" }],
    todos: [
      { content: "write the parser", status: "in_progress" },
      { content: "write the docs", status: "pending" },
    ],
  },
};

function fullContext(): WidgetRenderContext {
  const config = defaultConfig();
  config.color = false;
  return makeWidgetCtx({
    config,
    snapshot: FULL_SNAPSHOT,
    readings: FULL_READINGS,
    cwd: "/repo/agent-statusbar",
  });
}

/** Parses and renders in one step, for the cases where the parse is not what is under test. */
function render(template: string, ctx: WidgetRenderContext = fullContext()): string {
  const parsed = parseTemplate(template);
  if (!parsed.ok) {
    throw new Error(`template did not parse: ${parsed.error}`);
  }
  return renderTemplate(parsed, ctx);
}

function parsed(template: string): ParsedTemplate {
  const result = parseTemplate(template);
  if (!result.ok) {
    throw new Error(`template did not parse: ${result.error}`);
  }
  return result;
}

/** The error a template is refused with; fails the test when it parses. */
function refusal(template: string): string {
  const result = parseTemplate(template);
  if (result.ok) {
    throw new Error(`template parsed: ${template}`);
  }
  return result.error;
}

const named = (sessionName: string) => makeWidgetCtx({ snapshot: { sessionName } });

describe("the template grammar", () => {
  test("emits a template with no holes verbatim, and declares no reading for it", () => {
    expect(render("hello")).toBe("hello");
    expect(templateNeeds(parsed("hello"))).toEqual([]);
  });

  test("renders '{{' and '}}' as literal braces rather than as a hole", () => {
    expect(render("{{model.short}}")).toBe("{model.short}");
    expect(render("{{}} {model.short}")).toBe("{} Sonnet 4.5");
  });

  test("refuses a hole containing whitespace instead of guessing at the field", () => {
    expect(refusal("{model short}")).toContain("model short");
    expect(parseTemplate("{ model.short }").ok).toBe(false);
  });

  test("refuses an unterminated hole and a bare closing brace", () => {
    expect(refusal("a {model.short")).toContain("{model.short");
    expect(refusal("a } b")).toContain("'}'");
  });

  test("names an unknown field and, when one is close, the field that was probably meant", () => {
    const misspelt = refusal("{model.shrot}");
    expect(misspelt).toContain("'model.shrot'");
    expect(misspelt).toContain("'model.short'");
    // Nothing in the vocabulary is within the suggestion distance, so no suggestion is invented.
    const unknown = refusal("{weather}");
    expect(unknown).toContain("'weather'");
    expect(TEMPLATE_FIELD_NAMES.filter((name) => unknown.includes(`'${name}'`))).toEqual([]);
  });

  test("names an unknown formatter, and an argument on one that takes none", () => {
    expect(refusal("{model.short|bogus}")).toContain("'bogus'");
    expect(refusal("{model.short|upper:3}")).toContain("'upper:3'");
  });

  test("names a 'trunc' whose column count is missing", () => {
    expect(refusal("{cwd.name|trunc}")).toContain("'trunc'");
  });

  /**
   * The formatter grammar is the gate, not `Number`.
   *
   * `Number` reads `1e3`, `0x4`, `+4` and a leading space as column counts: four spellings the
   * grammar never promised and `docs/configuration.md` never documents, each of which would have
   * to keep working the day the argument means something other than a column count.
   * `[1-9][0-9]*` refuses them, and refuses `0` and leading zeros without a second runtime check.
   */
  test.each([
    "trunc: 4",
    "trunc:1e3",
    "trunc:0x4",
    "trunc:+4",
    "trunc:04",
    "trunc:0",
    "trunc:-2",
    "trunc:2.5",
    "trunc:x",
    "TRUNC:4",
  ])("rejects the formatter spelling '%s' outright", (spelling: string) => {
    expect(parseTemplate(`{cwd.name|${spelling}}`).ok).toBe(false);
  });

  test("applies each of the three formatters to the field's value alone", () => {
    expect(render("{model.short|upper}")).toBe("SONNET 4.5");
    expect(render("{model.short|lower}")).toBe("sonnet 4.5");
    expect(render("[{cwd.name|trunc:4}]")).toBe("[age…]");
  });

  /**
   * A formatter measures what the line will show. Five BELs ahead of `release` are five
   * characters `trunc` would otherwise spend, leaving `[…]` where `[relea…]` belongs, and an
   * escape sequence cut by `trunc` would leave its own fragment behind.
   */
  test("sanitizes a field's value before its formatter measures or folds it", () => {
    const esc = String.fromCharCode(27);
    const bel = String.fromCharCode(7);

    expect(render("[{session.name|trunc:6}]", named(`${bel.repeat(5)}release`))).toBe("[relea…]");
    expect(render("[{session.name|trunc:6}]", named(`${esc}[31mrelease${esc}[0m`))).toBe(
      "[relea…]",
    );
    expect(
      render("[{session.name|trunc:6}]", named(`${esc}]8;;https://example.test${bel}release`)),
    ).toBe("[relea…]");
    expect(render("{session.name|upper}", named(`${esc}[1mrel${esc}[0m`))).toBe("REL");
    expect(render("{session.name}", named(`rel${bel}ease`))).toBe("release");
  });

  test("lists each named field once, in first-appearance order", () => {
    expect(parsed("{git.branch}{git.dirty} {git.branch}").fields).toEqual([
      "git.branch",
      "git.dirty",
    ]);
  });

  test("costs the union of its fields' readings, and nothing for a template with no holes", () => {
    expect(templateNeeds(parsed("{git.ahead}"))).toEqual(["gitStatus"]);
    expect([...templateNeeds(parsed("{git.branch} {git.dirty} {activity.tools}"))].sort()).toEqual([
      "activity",
      "gitBranch",
      "gitStatus",
    ]);
    expect(templateNeeds(parsed("{model.short}"))).toEqual([]);
  });

  test("renders a field the snapshot has no value for as nothing at all", () => {
    const empty = makeWidgetCtx({ snapshot: {}, readings: {} });
    expect(render("{model.short}{context.percent}{git.branch}", empty)).toBe("");
    // A zero reading is a reading: only absence is empty.
    expect(render("{context.percent}", makeWidgetCtx({ snapshot: { contextPercent: 0 } }))).toBe(
      "0",
    );
  });
});

const remaining = (remainingPercentage: number) =>
  render(
    "{context.remaining_percent}",
    makeWidgetCtx({ snapshot: { contextWindow: { remainingPercentage } } }),
  );

describe("the template field vocabulary", () => {
  test.each(["model.id"])("field '%s' renders a value when the fact is present", (name: string) => {
    expect(render(`{${name}}`)).not.toBe("");
  });

  /**
   * Fields rendered against a context that carries no fact at all.
   *
   * `docs/configuration.md` promises that a field the snapshot has no value for renders empty. A
   * payload without `rate_limits`, `context_window`, `agent` or `effort`, or a render outside a
   * repo, is ordinary, and a field that reached through a missing object would throw into
   * `ProviderRegistry.render`'s catch-all and replace the whole HUD with the fallback. A fallback
   * spelt as anything but `""` would print `NaN`, a placeholder, or a `*` claiming a dirty tree.
   */
  test.each(TEMPLATE_FIELD_NAMES.filter((name) => !/^usage\.[23]\./.test(name)))(
    "field '%s' renders empty when the fact is absent",
    (name: string) => {
      expect(render(`{${name}}`, makeWidgetCtx({ snapshot: {}, readings: {} }))).toBe("");
    },
  );

  test("renders '{git.dirty}' empty on a clean tree, not only when there is no reading", () => {
    const clean = makeWidgetCtx({
      readings: {
        gitStatus: {
          isDirty: false,
          ahead: 0,
          behind: 0,
          stats: { modified: 0, added: 0, deleted: 0, untracked: 0 },
        },
      },
    });
    expect(render("{git.dirty}", clean)).toBe("");
  });

  test("spells each fact the way the catalog widget that draws it spells it", () => {
    expect(render("{model.name}")).toBe("Claude Sonnet 4.5");
    expect(render("{model.short}")).toBe("Sonnet 4.5");
    expect(render("{context.percent}")).toBe("46");
    expect(render("{context.tokens}/{context.size}")).toBe("92k/200k");
    expect(render("{context.remaining_percent}")).toBe("54");
    expect(render("{cost.usd}")).toBe("$1.23");
    expect(render("{cost.duration}")).toBe("1h 2m");
    expect(render("{cost.lines_added}/{cost.lines_removed}")).toBe("120/34");
    expect(render("{cwd}")).toBe("agent-statusbar");
    expect(render("{cwd.name}")).toBe("agent-statusbar");
    expect(render("{project.dir}")).toBe("/repo");
    expect(render("{git.branch}{git.dirty}")).toBe("feat-text-widget*");
    expect(render("{git.ahead}/{git.behind}")).toBe("2/1");
    expect(render("{usage.1.label} {usage.1.percent}%")).toBe("5h 15%");
    expect(render("{usage.2.label} {usage.3.label}")).toBe("7d opus");
    expect(render("{agent.name} {agent.state} {agent.version} {agent.plan}")).toBe(
      "reviewer Working v2.1.225 Pro",
    );
    expect(render("{session.name} {effort} {output_style}")).toBe("text-widget high verbose");
    expect(render("{activity.tools}/{activity.agents}/{activity.todos}")).toBe("1/1/1");
  });

  // `path.basename("/")` is empty, so `[{cwd.name}]` rendered `[]` at the root while
  // `{cwd}` rendered `/`.
  test("names the filesystem root as / in '{cwd.name}', as '{cwd}' does", () => {
    const atRoot = makeWidgetCtx({ ...fullContext(), cwd: "/" });
    expect(render("[{cwd.name}]", atRoot)).toBe("[/]");
    expect(render("[{cwd}]", atRoot)).toBe("[/]");

    const inProject = makeWidgetCtx({ ...fullContext(), cwd: "/Users/dev/my-project" });
    expect(render("[{cwd.name}]", inProject)).toBe("[my-project]");
  });

  // Since Claude Code 2.1.132, `context_window.total_input_tokens` and `total_output_tokens` are
  // the counts in the current context window, not session totals: `total_input_tokens` is the
  // latest response's input plus cache writes plus cache reads. The payload below states that sum
  // outright, and both `{context.tokens}` and the `context` widget draw it against the window.
  test("2.1.132: context.tokens is the context window's current input count, never a session total", async () => {
    const snapshot = claudeProvider.createSnapshot(
      {
        ...documentedPayload("claude"),
        context_window: {
          total_input_tokens: 82_310 + 4096 + 331_410,
          context_window_size: 1_000_000,
          used_percentage: 42,
          current_usage: {
            input_tokens: 82_310,
            cache_creation_input_tokens: 4096,
            cache_read_input_tokens: 331_410,
          },
        },
      },
      WIDGET_CTX_NOW,
    );
    if (!snapshot) {
      throw new Error("the fixture did not normalize to a Claude snapshot");
    }
    const ctx = makeWidgetCtx({ snapshot, config: { ...defaultConfig(), color: false } });

    expect(render("{context.tokens}/{context.size}", ctx)).toBe("418k/1M");
    expect(renderWidget({ type: "context", style: "tokens", format: "tokens" }, ctx)).toBe(
      "Context 418k/1M",
    );
  });

  /**
   * `context.remaining_percent` rounds and clamps as `context.percent` does, so the two figures of
   * one payload agree: `8.23` used and `91.77` left read `8` and `92`, not `91`.
   */
  test("holds 'context.remaining_percent' to the clamp and rounding of 'context.percent'", () => {
    expect(remaining(91.77083969116211)).toBe("92");
    expect(remaining(91.5)).toBe("92");
    expect(remaining(91.49)).toBe("91");
    expect(remaining(104.6)).toBe("100");
    expect(remaining(-3.2)).toBe("0");
    expect(remaining(0)).toBe("0");
  });

  test("counts a reset as a countdown from the render's own clock", () => {
    // `makeWidgetCtx` freezes `now` at 2026-08-08T12:00:00Z; the first window resets two hours on.
    expect(render("{usage.1.resets}")).toBe("2h");
  });
});
