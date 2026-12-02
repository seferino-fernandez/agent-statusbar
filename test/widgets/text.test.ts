import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../../src/config/cascade";
import { antigravityProvider } from "../../src/providers/antigravity";
import { serialize } from "../../src/text/styled";
import { TASK_VOCABULARY } from "../../src/widgets/taskWidgets";
import type { WidgetDescriptor } from "../../src/config/types";
import type { HudSnapshot } from "../../src/providers/snapshot";
import {
  WIDGETS,
  renderWidget,
  renderWidgetSpans,
  widgetDataNeeds,
} from "../../src/widgets/catalog";
import type { WidgetRenderContext } from "../../src/widgets/types";
import { plain } from "../helpers/ansi";
import { makeWidgetCtx, WIDGET_CTX_NOW, withoutIcons } from "../helpers/widgetContext";
import { documentedPayload } from "../helpers/fixtures";

const SNAPSHOT: HudSnapshot = {
  modelLabel: "Claude Sonnet 4.5",
  contextPercent: 46,
  contextWindow: { totalInputTokens: 92_000, contextWindowSize: 200_000 },
};

function context(overrides: Partial<WidgetRenderContext> = {}): WidgetRenderContext {
  const config = withoutIcons(defaultConfig());
  config.color = false;
  return makeWidgetCtx({
    config,
    snapshot: SNAPSHOT,
    cwd: "/repo/agent-statusbar",
    ...overrides,
  });
}

/** The widget's own `check`, which is what `config validate` calls for a cross-field rule. */
function check(descriptor: WidgetDescriptor): { path: string; message: string } | null {
  return WIDGETS.text!.check!(descriptor);
}

describe("the text widget renders a template", () => {
  /**
   * The claim that makes a closed vocabulary worth having: a template says the same thing about a
   * snapshot as the widgets whose spellings it reuses. If these drift, `{model.short}` becomes a
   * second, quieter answer to "what model is this", and there is no gate that would notice.
   */

  test("declares the reading its fields name, so the grid pays only for what it draws", () => {
    expect(widgetDataNeeds({ type: "text", template: "↑{git.ahead}" })).toEqual(["gitStatus"]);
    expect(widgetDataNeeds({ type: "text" })).toEqual([]);
    // A template that cannot parse draws nothing, so it must not open a reading on the way there.
    expect(widgetDataNeeds({ type: "text", template: "{model.shrot}" })).toEqual([]);
  });

  test("renders nothing when every field it names is absent from this snapshot", () => {
    const empty = context({ snapshot: {}, readings: {} });

    expect(renderWidget({ type: "text", template: "{git.branch}" }, empty)).toBe("");
    expect(renderWidget({ type: "text", template: "{cost.usd}{cost.duration}" }, empty)).toBe("");
    expect(renderWidget({ type: "text", template: "   " }, empty)).toBe("");
  });

  /**
   * The collapse rule is "empty or whitespace-only", and it stops exactly there.
   *
   * Punctuation an author typed between two absent fields survives, because dropping it would mean
   * the widget deciding which of the author's characters were only scaffolding: a judgement it has
   * no way to make correctly, and one that would render a different sentence than was written.
   */
  test("keeps literal punctuation between two absent fields rather than guessing it away", () => {
    const empty = context({ snapshot: {}, readings: {} });

    expect(renderWidget({ type: "text", template: "{cost.usd} · {cost.duration}" }, empty)).toBe(
      "·",
    );
  });

  /**
   * A branch name is repository-controlled text, so it is exactly the string an attacker gets to
   * choose. The compositor does not sanitize (widgets do), so this is the widget's own obligation.
   */
  test("strips an escape sequence a branch name carried into the template", () => {
    const ctx = context({
      readings: { gitBranch: `ma${String.fromCharCode(27)}[31min` },
    });
    const rendered = renderWidgetSpans({ type: "text", template: "on {git.branch}" }, ctx);

    expect(plain(rendered)).toBe("on main");
  });

  /** The documented Antigravity payload: `used_percentage` 14.24, `remaining_percentage` 85.76. */
  test("rounds the used and remaining context figures of one Antigravity payload alike", async () => {
    const snapshot = antigravityProvider.createSnapshot(
      documentedPayload("antigravity"),
      WIDGET_CTX_NOW,
    );
    if (snapshot === null) {
      throw new Error("the documented Antigravity payload did not normalize");
    }

    expect(
      renderWidget(
        {
          type: "text",
          template: "{context.percent}% used, {context.remaining_percent}% left",
        },
        context({ snapshot }),
      ),
    ).toBe("14% used, 86% left");
  });
});

function template(ctx: WidgetRenderContext, source: string): string {
  return renderWidget({ type: "text", template: source }, ctx);
}

/** The badge's two halves: the model text, and the qualifier after its delimiter. */
function badge(ctx: WidgetRenderContext) {
  const [model = "", qualifier = ""] = renderWidget({ type: "model" }, ctx).split(" · ");
  return { model, qualifier };
}

/**
 * The documented Antigravity payload, `Gemini 4 Argon (Medium)` on its `plan_tier`, with `patch`
 * spread over it. The dollar pair is given its own spend on the same snapshot.
 */
async function documented(patch: Record<string, unknown> = {}): Promise<WidgetRenderContext> {
  const snapshot = antigravityProvider.createSnapshot(
    { ...documentedPayload("antigravity"), ...patch },
    WIDGET_CTX_NOW,
  );
  if (snapshot === null) {
    throw new Error("the documented Antigravity payload did not normalize");
  }
  return context({
    snapshot: { ...snapshot, cost: { totalCostUsd: 12.345 } },
    cwd: "/home/dev/projects/agent-statusbar",
  });
}

/**
 * The template fields that restate a widget's fact, each against the widget on one snapshot. A
 * field and its widget call one shared function, and this is what holds them to it: a field that
 * grew its own spelling would agree with the widget only by accident.
 */
describe("a template field and its widget print the same text", () => {
  test("`{model.short}` and the badge's model text", async () => {
    const ctx = await documented();
    expect(template(ctx, "{model.short}")).toBe(badge(ctx).model);
  });

  test('`{cost.usd}` and `cost` with `format = "money"`', async () => {
    const ctx = await documented();
    expect(template(ctx, "{cost.usd}")).toBe(renderWidget({ type: "cost", format: "money" }, ctx));
  });

  test("`{cwd}` and `cwd` at its default depth", async () => {
    const ctx = await documented();
    expect(template(ctx, "{cwd}")).toBe(renderWidget({ type: "cwd" }, ctx));
  });

  test("`{agent.plan}` and the badge's plan qualifier", async () => {
    // The documented tier is `Pro`, which `formatPlanTier` in `src/text/format.ts` returns as it
    // is. It strips the `Google AI ` prefix from this one, so the two surfaces agree only if both
    // spell the tier through it.
    const ctx = await documented({ plan_tier: "Google AI Pro" });
    expect(template(ctx, "{agent.plan}")).toBe(badge(ctx).qualifier);
    expect(template(ctx, "{agent.plan}")).not.toBe("");
  });
});

describe("one model spelling on every surface", () => {
  test("the badge, the agent panel and the task row all spell a model as Format does", () => {
    for (const model of ["claude-opus-4-6", "claude-opus-4-6[1m]", "Claude Opus 4.6"]) {
      const short = "Opus 4.6";
      const ctx = context({
        snapshot: { ...SNAPSHOT, modelLabel: model },
        readings: {
          activity: {
            tools: [],
            agents: [{ id: "a", type: "Explore", status: "running", model }],
            todos: [],
          },
        },
      });
      const task = TASK_VOCABULARY.render(
        { type: "model" },
        { task: { id: "t", model }, config: ctx.config, now: ctx.now },
      );

      expect(renderWidget({ type: "model" }, ctx), model).toBe(short);
      expect(renderWidget({ type: "agents" }, ctx), model).toBe(`Explore [${short}]`);
      expect(serialize(task.text, false), model).toBe(short);
    }
  });
});

describe("the text widget's config-validate check", () => {
  test("requires a template, since a widget with none can only ever draw a blank", () => {
    const blanks: Array<WidgetDescriptor> = [
      { type: "text" },
      { type: "text", template: "" },
      { type: "text", template: "   " },
    ];
    for (const descriptor of blanks) {
      expect(check(descriptor)?.path, JSON.stringify(descriptor)).toBe("template");
    }
  });

  test("names an unknown field against the key that carries it, with the likely spelling", () => {
    const finding = check({ type: "text", template: "{model.shrot}" });
    expect(finding?.path).toBe("template");
    expect(finding?.message).toContain("'model.shrot'");
    expect(finding?.message).toContain("'model.short'");
  });

  test("passes a template that parses", () => {
    expect(check({ type: "text", template: "{git.branch}{git.dirty}" })).toBeNull();
  });
});
