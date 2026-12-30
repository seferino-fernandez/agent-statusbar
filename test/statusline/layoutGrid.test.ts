import { describe, expect, test } from "bun:test";
import { strip, visibleLen } from "../../src/text/ansi";
import { defaultConfig } from "../../src/config/cascade";
import type { WidgetDescriptor } from "../../src/config/types";
import { defaultPreset } from "../../src/presets/data";
import { selectLayout } from "../../src/statusline/layout";
import { text } from "../../src/text/styled";
import { WIDGETS, assembleCatalog, renderWidget } from "../../src/widgets/catalog";
import { defineWidget } from "../../src/widgets/define";
import type { WidgetCatalog } from "../../src/widgets/define";
import type { WidgetRenderContext, WidgetRenderer } from "../../src/widgets/types";
import { hudLine, hudLines, hudPlan } from "../helpers/compose";
import { paint } from "../helpers/ansi";
import { makeWidgetCtx, withoutIcons } from "../helpers/widgetContext";

/**
 * A catalog with one widget's renderer swapped, built rather than registered.
 *
 * Nothing global moves: `assembleCatalog` produces a second frozen catalog, and the layout call
 * that wants it is handed it explicitly.
 */
function catalogWith(type: string, render: WidgetRenderer): WidgetCatalog {
  return assembleCatalog(
    Object.entries(WIDGETS).map(([name, definition]) =>
      name === type ? defineWidget({ ...definition, render }) : definition,
    ),
  );
}

describe("LayoutEngine with Declarative Grid and Flex Spacers", () => {
  const mockContext: WidgetRenderContext = makeWidgetCtx({
    snapshot: {
      cwd: "/Users/dev/my-project",
      model: { id: "gemini-3.5-flash", displayName: "Gemini 3.5 Flash" },
      modelLabel: "Gemini 3.5 Flash",
      stateLabel: "Idle",
      contextPercent: 20,
      usage: [{ label: "5h", usedPercent: 15 }],
      contextWindow: { usedPercentage: 20 },
      exceeds200kTokens: true,
      executionMode: "plan",
    },
    config: defaultConfig(),
    readings: { gitBranch: "main" },
    cwd: "/Users/dev/my-project",
    now: new Date(),
  });

  test("keeps empty runs from turning into separator fields after degradation", () => {
    const row: Array<WidgetDescriptor> = [
      { type: "text", template: "AAAA", priority: 100 },
      { type: "spacer", flex: true },
      { type: "text", template: "BBBB", priority: 1 },
      { type: "spacer", flex: true },
      { type: "text", template: "CCCC", priority: 100 },
    ];

    const rendered = strip(hudLine(row, mockContext, 12, " │ "));

    expect(rendered).toBe("AAAA  CCCC …");
    expect(rendered).not.toContain("│  │");
    expect(visibleLen(rendered)).toBe(12);
  });

  test("degrades by each widget's own registered priority when no descriptor overrides it", () => {
    // context (90) > git (70) > cwd (65) in their catalog entries (src/widgets/catalog/), with no
    // `priority` field on any of these descriptors: this proves layout.ts reads the catalog's
    // default rather than restating it, and that a mis-registered priority changes what survives.
    const context = { ...mockContext, config: withoutIcons({ ...mockContext.config }) };
    const row: Array<WidgetDescriptor> = [
      { type: "context", style: "compact" },
      { type: "git" },
      { type: "cwd", depth: 1, icon: false },
    ];

    expect(strip(hudLine(row, context, 80, " | "))).toBe("Context 20% | main | my-project");
    // cwd (65, lowest) drops first.
    expect(strip(hudLine(row, context, 30, " | "))).toBe("Context 20% | main …");
    // git (70) drops next, ahead of context (90).
    expect(strip(hudLine(row, context, 15, " | "))).toBe("Context 20% …");
  });

  test("keeps the default meter row ordered by usage and context priorities under pressure", () => {
    // The shared usage meter retains priority 60 while context stays at 90, so a constrained
    // default meter row drops usage first without any provider-specific descriptor override.
    const config = withoutIcons({ ...defaultConfig(), color: false });
    const context = makeWidgetCtx({
      snapshot: {
        usage: [
          { label: "5h", usedPercent: 15 },
          { label: "7d", usedPercent: 40 },
        ],
        contextPercent: 46,
      },
      config,
      readings: { gitBranch: "main" },
      cwd: "/work",
      now: new Date(),
    });
    const at80 = defaultPreset.layout?.breakpoints?.find(
      (breakpoint) => breakpoint.min_width === 80,
    );
    const usageRow = at80?.lines[1];
    if (!usageRow) {
      throw new Error("default preset is missing its usage row");
    }

    expect(strip(hudLine(usageRow, context, 100, " │ "))).toBe(
      "Context █████░░░░░ 46% │ 5h ██░░░░░░░░ 15% │ 7d: 40%",
    );
    // The 80-column row authors the bar, and the widget draws it at any width it is given.
    expect(strip(hudLine(usageRow, context, 30, " │ "))).toBe("Context █████░░░░░ 46% …");
  });

  test("retains an expandable deferred need when powerline caps exceed its multiline width", () => {
    let renders = 0;
    const catalog = assembleCatalog(
      Object.entries(WIDGETS).map(([name, definition]) =>
        name === "text"
          ? defineWidget({
              ...definition,
              needs: ["gitStatus"],
              render: () => {
                renders++;
                return [text("A\nB")];
              },
            })
          : definition,
      ),
    );

    {
      const config = {
        ...mockContext.config,
        color: true,
        powerline: { enabled: true, fallback: "never" as const },
      };
      const context = { ...mockContext, config };
      const plan = hudPlan(
        [[{ type: "text", bg: "red" }]],
        context,
        1,
        "",
        new Set(["gitStatus"]),
        catalog,
      );

      expect(renders).toBe(0);
      expect([...plan.needs]).toEqual(["gitStatus"]);
      expect(strip(plan.finish({ ...context, readings: { gitStatus: null } }))).toBe("A\nB");
      expect(renders).toBe(1);
    }
  });

  test("preserves equal-priority descriptor identity through authoritative degradation", () => {
    const config = { ...mockContext.config, color: false };
    const gitStatus = {
      isDirty: true,
      ahead: 0,
      behind: 0,
      stats: { modified: 1, added: 0, deleted: 0, untracked: 0 },
    };
    const readings = { gitBranch: "main", gitStatus };
    const gitDescriptor = { type: "git", dirty: false, stats: "both", priority: 70 } as const;
    // The dropped-AAAAA scenario at exactly the surviving pair's width, computed from the real
    // render rather than a hand-typed literal, whatever `git` spells its branch text as.
    const gitCell = renderWidget(gitDescriptor, { ...mockContext, config, readings });
    const width = `${gitCell} | BBBBB`.length + 2;
    const lines: Array<Array<WidgetDescriptor>> = [
      [
        { type: "text", template: "AAAAA", priority: 70 },
        gitDescriptor,
        { type: "text", template: "BBBBB", priority: 70 },
      ],
    ];
    const authoritativeContext = { ...mockContext, config, readings };
    const expected = hudLines(lines, authoritativeContext, width, " | ");
    const plan = hudPlan(
      lines,
      { ...authoritativeContext, readings: { gitBranch: "main", gitStatus: undefined } },
      width,
      " | ",
      new Set(["gitStatus"]),
    );

    expect([...plan.needs]).toEqual(["gitStatus"]);
    expect(expected).toBe(`${gitCell} | BBBBB …`);
    expect(plan.finish(authoritativeContext)).toBe(expected);
  });

  test("paints a multiline text widget's base colour when a line is truncated", () => {
    const catalog = catalogWith("text", () => [text("abc\nb")]);
    const context = { ...mockContext, config: { ...mockContext.config, color: true } };
    const rendered = hudLine([{ type: "text", fg: "cyan" }], context, 2, " │ ", catalog);

    expect(strip(rendered)).toBe("a…\nb");
    expect(
      paint(rendered)
        .filter((cell) => cell.ch === "a" || cell.ch === "…" || cell.ch === "b")
        .map((cell) => cell.fg),
    ).toEqual(["\x1b[36m", "\x1b[36m", "\x1b[36m"]);
  });
});

const rowsOf = (breakpoint: { lines: Array<Array<WidgetDescriptor>> }) => breakpoint.lines;

describe("LayoutEngine responsive breakpoints", () => {
  const base = [[{ type: "model" }]];
  const medium = [[{ type: "model" }, { type: "cwd" }]];
  const wide = [[{ type: "model" }, { type: "cwd" }, { type: "git" }]];
  const breakpoints = [
    { min_width: 180, lines: wide },
    { min_width: 100, lines: medium },
  ];

  test("selects the greatest eligible minimum width independent of declaration order", () => {
    expect(selectLayout(base, breakpoints, 99, rowsOf)).toBe(base);
    expect(selectLayout(base, breakpoints, 100, rowsOf)).toBe(medium);
    expect(selectLayout(base, breakpoints, 179, rowsOf)).toBe(medium);
    expect(selectLayout(base, breakpoints, 180, rowsOf)).toBe(wide);
  });
});
