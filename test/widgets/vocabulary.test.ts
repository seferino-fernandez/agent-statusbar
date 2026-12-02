import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../../src/config/cascade";
import { serialize } from "../../src/text/styled";
import { renderSeparator } from "../../src/widgets/catalog/separator";
import { TASK_VOCABULARY } from "../../src/widgets/taskWidgets";
import type { TaskRenderContext } from "../../src/widgets/taskWidgets";
import { DEFAULT_WIDGET_PRIORITY } from "../../src/widgets/define";
import { hudWidgets, WIDGETS, widgetDataNeeds } from "../../src/widgets/catalog";
import { makeWidgetCtx } from "../helpers/widgetContext";

const now = new Date("2026-08-12T12:00:30.000Z");

function taskContext(): TaskRenderContext {
  return { task: { id: "t", name: "Review" }, config: defaultConfig(), now };
}

/**
 * Both vocabularies come from `buildVocabulary` (`src/widgets/vocabulary.ts`). These are the
 * statements that builder makes for each of them: the same lookup, and each its own default.
 */
describe("the one vocabulary builder", () => {
  // `constructor` is inherited from `Object.prototype`, so an unguarded lookup finds a function
  // with no `render` and no `needs`.
  const inherited = { type: "constructor" };

  test("renders nothing for an inherited property name through the HUD vocabulary", () => {
    expect(hudWidgets().render(inherited, makeWidgetCtx()).text).toEqual([]);
  });

  test("needs nothing for an inherited property name on the HUD", () => {
    expect(widgetDataNeeds(inherited)).toEqual([]);
    expect(hudWidgets(WIDGETS, new Set(["activity"])).defer?.(inherited, makeWidgetCtx())).toEqual(
      [],
    );
  });

  test("renders nothing for an inherited property name on a task row", () => {
    expect(TASK_VOCABULARY.render({ type: "constructor" }, taskContext()).text).toEqual([]);
  });

  test("folds case on both vocabularies", () => {
    expect(
      serialize(TASK_VOCABULARY.render({ type: " Identity " }, taskContext()).text, false),
    ).toBe("Review");
    expect(hudWidgets().priority({ type: "MODEL" })).toBe(WIDGETS.model!.priority);
  });

  test("gives a silent descriptor 50 on the HUD and 30 on a task row", () => {
    expect(DEFAULT_WIDGET_PRIORITY).toBe(50);
    // `agents` and `separator` declare no priority of their own, and `constructor` is not a widget.
    expect(hudWidgets().priority({ type: "agents" })).toBe(50);
    expect(hudWidgets().priority({ type: "constructor" })).toBe(50);
    expect(TASK_VOCABULARY.priority({ type: "separator" })).toBe(30);
    expect(TASK_VOCABULARY.priority({ type: "constructor" })).toBe(30);
  });

  test("weighs a descriptor's own priority over the entry's on both", () => {
    expect(hudWidgets().priority({ type: "model", priority: 7 })).toBe(7);
    expect(TASK_VOCABULARY.priority({ type: "status", priority: 7 })).toBe(7);
  });

  test("passes `defer` through only when the HUD has a reading outstanding", () => {
    expect(hudWidgets().defer).toBeUndefined();
    expect(hudWidgets(WIDGETS, new Set(["activity"])).defer).toBeDefined();
    expect(TASK_VOCABULARY.defer).toBeUndefined();
  });
});

const run = (widget: Record<string, unknown>, separator?: string) => {
  const config = defaultConfig();
  if (separator === undefined) {
    delete config.separator;
  } else {
    config.separator = separator;
  }
  return serialize(renderSeparator({ type: "separator", ...widget }, { config }), false);
};

/**
 * The HUD's `separator` draws authored text, so it strips control and bidi code points as the
 * `text` widget does, while keeping every space: padding is what makes a run a separator.
 */
describe("the separator widget's glyph run", () => {
  test("drops an OSC sequence from its text", () => {
    expect(run({ text: "|\u001b]0;SEP\u0007|" })).toBe("||");
  });

  test("drops a bidi override from its text and keeps the spaces around it", () => {
    expect(run({ text: " \u202e| " })).toBe(" | ");
  });

  test("keeps authored padding", () => {
    expect(run({ text: "  ·  " })).toBe("  ·  ");
  });

  test("draws the layout's separator, or ' │ ', when it has no text", () => {
    expect(run({}, " / ")).toBe(" / ");
    expect(run({})).toBe(" │ ");
  });
});
