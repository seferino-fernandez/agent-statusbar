import { describe, expect, test } from "bun:test";
import { visibleLen } from "../../src/text/ansi";
import { parseColor } from "../../src/text/color";
import { defaultConfig } from "../../src/config/cascade";
import type { WidgetDescriptor } from "../../src/config/types";
import { defaultPreset } from "../../src/presets/data";
import { BUILTIN_PALETTES } from "../../src/themes";
import { detailSpanner } from "../../src/widgets/emphasis";
import { renderWidgetSpans } from "../../src/widgets/catalog";
import type { WidgetRenderContext } from "../../src/widgets/types";
import { hudLine, hudLines } from "../helpers/compose";
import { paint, plain, spanStyles } from "../helpers/ansi";
import { makeWidgetCtx } from "../helpers/widgetContext";
import { resolvedConfig } from "../helpers/config";

function ctxWith(overrides: Partial<WidgetRenderContext> = {}): WidgetRenderContext {
  return makeWidgetCtx({ config: { ...defaultConfig(), color: true }, ...overrides });
}

describe("detail tier", () => {
  const widget: WidgetDescriptor = { type: "todos" };

  test("paints the detail run in the theme's detail colour by default", () => {
    const ctx = ctxWith();
    const detail = detailSpanner(widget, ctx.config)("(1/3)");

    expect(detail).toEqual({
      kind: "text",
      text: "(1/3)",
      style: { fg: ctx.config.theme.detail },
    });
  });

  test("collapses to one tier when the widget opts out", () => {
    expect(detailSpanner({ ...widget, detail: false }, ctxWith().config)("(1/3)")).toEqual({
      kind: "text",
      text: "(1/3)",
    });
  });

  test("returns a plain span when colour is off", () => {
    const mono = ctxWith({ config: { ...defaultConfig(), color: false } });
    expect(detailSpanner(widget, mono.config)("(1/3)")).toEqual({
      kind: "text",
      text: "(1/3)",
    });
  });

  test("honours an explicit detail_fg over the theme default", () => {
    const custom = detailSpanner({ ...widget, detail_fg: "#ff0000" }, ctxWith().config)("(1/3)");
    const themed = detailSpanner(widget, ctxWith().config)("(1/3)");

    expect(custom).not.toEqual(themed);
    expect(custom).toEqual({ kind: "text", text: "(1/3)", style: { fg: parseColor("#ff0000") } });
  });

  test("accepts a semantic token in detail_fg, resolved like fg and bg", async () => {
    // The two features have to compose: a token is only usable in `detail_fg` if the
    // descriptor normalizer resolves that field too.
    const config = await resolvedConfig({
      theme: { name: "tokyo-night" },
      layout: { lines: [[{ type: "todos", detail_fg: "palette.muted" }]] },
    });
    const resolved = config.lines[0]![0]!;
    const detail = detailSpanner(resolved, config)("(1/3)");
    const fg = detail.kind === "raw" ? undefined : detail.style?.fg;

    expect(fg).toEqual(BUILTIN_PALETTES["tokyo-night"]!.muted);
    expect(fg).not.toEqual(config.theme.detail);
  });
});

describe("multi-line widgets", () => {
  const threeAgents = {
    agents: [1, 2, 3].map((n) => ({
      id: `agent-${n}`,
      type: `worker-${n}`,
      status: "running" as const,
      startTime: new Date("2026-08-07T12:00:00.000Z"),
    })),
    tools: [],
    todos: [],
  };

  function ctx(): WidgetRenderContext {
    return makeWidgetCtx({
      config: { ...defaultConfig(), color: false },
      readings: { activity: threeAgents },
    });
  }

  test("gives a lone widget one grid line per line it returns", () => {
    const rendered = hudLine([{ type: "agents" }], ctx(), 120);
    expect(rendered.split("\n")).toHaveLength(3);
  });

  test("fits each expanded line to the width independently", () => {
    const rendered = hudLine([{ type: "agents" }], ctx(), 20);
    for (const line of rendered.split("\n")) {
      // Columns, not code units: the category glyph is a surrogate pair.
      expect(visibleLen(line)).toBeLessThanOrEqual(20);
    }
  });

  test("keeps each collapsed line's colour when the row has other widgets", () => {
    // An authored row can share one line between tools, agents and todos, so with colour on this
    // is such a row on a wide terminal.
    const agents = threeAgents.agents.slice(0, 2);
    const ctx = makeWidgetCtx({
      config: { ...defaultConfig(), color: true },
      readings: { activity: { ...threeAgents, agents } },
    });
    const rendered = hudLine([{ type: "agents" }, { type: "model" }], ctx, 200, " │ ");
    const cells = paint(rendered);
    const colourOf = (label: string): Array<string> => {
      const start = cells.findIndex((_, index) =>
        label.split("").every((ch, offset) => cells[index + offset]?.ch === ch),
      );
      expect(start).toBeGreaterThanOrEqual(0);
      return cells.slice(start, start + label.length).map((cell) => cell.fg);
    };
    const cyan = "\x1b[36m";

    expect(rendered).not.toContain("\n");
    // Each agent's name in the agents widget's colour, its duration in the detail colour, and the
    // delimiter the newline became in the colour of the span it came from.
    for (const name of ["worker-1", "worker-2"]) {
      expect(colourOf(name)).toEqual(Array(name.length).fill(cyan));
    }
    expect(colourOf("(1d)")).toEqual(Array(4).fill("\x1b[90m"));
    expect(colourOf(") │ ")).toEqual(["\x1b[90m", cyan, cyan, cyan]);
  });

  test("still expands when the row's only other member is a spacer", () => {
    const rendered = hudLine([{ type: "agents" }, { type: "spacer", flex: true }], ctx(), 120);
    expect(rendered.split("\n")).toHaveLength(3);
  });

  test("keeps the agents' +n more whole on the default preset at 80 columns", () => {
    // An agent row this long nearly fills 80 columns, so the count would be cut if it ended the
    // last agent's row; it has a row of its own instead.
    const agents = [1, 2, 3, 4, 5].map((n) => ({
      id: `agent-${n}`,
      type: "general-purpose",
      model: "claude-sonnet-4-5",
      description: `Investigate the flaky render path, run ${n}`,
      status: "running" as const,
      startTime: new Date("2026-08-07T12:00:00.000Z"),
    }));
    const at80 = defaultPreset.layout?.breakpoints?.find(
      (breakpoint) => breakpoint.min_width === 80,
    );
    if (!at80) {
      throw new Error("default preset is missing its 80-column breakpoint");
    }
    const rendered = hudLines(
      at80.lines,
      makeWidgetCtx({
        config: { ...defaultConfig(), color: false },
        readings: { activity: { agents, tools: [], todos: [] } },
      }),
      80,
      defaultPreset.separator,
    );
    const agentRows = rendered.split("\n").filter((row) => row.includes("general-purpose"));

    expect(agentRows).toHaveLength(3);
    expect(rendered).toContain("+2 more");
  });
});

describe("emphasis reaches the rendered widgets", () => {
  test("mutes the tally but not the name on the tools line", () => {
    const activity = {
      tools: [
        {
          id: "t1",
          name: "Bash",
          status: "completed" as const,
          startTime: new Date("2026-08-07T12:00:00.000Z"),
          endTime: new Date("2026-08-07T12:00:01.000Z"),
        },
      ],
      agents: [],
      todos: [],
    };
    const ctx = ctxWith({ readings: { activity } });
    const spans = renderWidgetSpans({ type: "tools" }, ctx);

    expect(plain(spans)).toContain("Bash ×1");
    expect(spans.map((span) => span.text)).toContain(" ×1");
    expect(spanStyles(spans).find((_, index) => spans[index]?.text === " ×1")?.fg).toBe(
      ctx.config.theme.detail,
    );
  });

  test("mutes the agents' +n more in both styles", () => {
    const agents = [1, 2, 3, 4, 5].map((n) => ({
      id: `agent-${n}`,
      type: `worker-${n}`,
      status: "running" as const,
      startTime: new Date("2026-08-07T12:00:00.000Z"),
    }));
    const ctx = ctxWith({ readings: { activity: { agents, tools: [], todos: [] } } });

    for (const widget of [{ type: "agents" }, { type: "agents", style: "inline" }]) {
      const spans = renderWidgetSpans(widget, ctx);

      expect(spans.at(-1)?.text).toBe("+2 more");
      expect(spanStyles(spans).at(-1)?.fg).toBe(ctx.config.theme.detail);
      if (widget.style === "inline") {
        expect(spans.at(-2)?.kind).toBe("join");
      }
    }
  });
});
