import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../../src/config/cascade";
import type { HudSnapshot } from "../../src/providers/snapshot";
import { renderWidget, renderWidgetSpans } from "../../src/widgets/catalog";
import { makeWidgetCtx } from "../helpers/widgetContext";
import { spanStyles } from "../helpers/ansi";

const config = { ...defaultConfig(), color: false };

function render(cost: HudSnapshot["cost"]): string {
  return renderWidget({ type: "lines_changed" }, makeWidgetCtx({ snapshot: { cost }, config }));
}

describe("lines_changed", () => {
  test("renders +<added> -<removed> with an ASCII hyphen", () => {
    expect(render({ totalLinesAdded: 156, totalLinesRemoved: 23 })).toBe("+156 -23");
  });

  test("a count absent from the payload reads as zero once the other count is present", () => {
    expect(render({ totalLinesAdded: 5 })).toBe("+5 -0");
    expect(render({ totalLinesRemoved: 5 })).toBe("+0 -5");
  });

  test("renders nothing when both counts are zero", () => {
    expect(render({ totalLinesAdded: 0, totalLinesRemoved: 0 })).toBe("");
  });

  test("renders nothing when both counts are absent, including no cost object at all", () => {
    expect(render({})).toBe("");
    expect(render(undefined)).toBe("");
  });

  test("colours from the theme's detail slot by default, like its cost and compactions neighbours", () => {
    const colorConfig = { ...defaultConfig(), color: true };
    const spans = renderWidgetSpans(
      { type: "lines_changed" },
      makeWidgetCtx({
        snapshot: { cost: { totalLinesAdded: 1, totalLinesRemoved: 1 } },
        config: colorConfig,
      }),
    );
    expect(spanStyles(spans)[0]?.fg).toBe(colorConfig.theme.detail);
  });
});
