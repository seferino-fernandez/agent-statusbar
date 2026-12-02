import { describe, expect, test } from "bun:test";
import { strip, visibleLen } from "../../src/text/ansi";
import { ansi16, NO_COLOR, parseColor } from "../../src/text/color";
import { defaultConfig } from "../../src/config/cascade";
import type { Config } from "../../src/config/types";
import { join, raw, serialize, text } from "../../src/text/styled";
import type { TextStyle } from "../../src/text/styled";
import {
  POWERLINE_CAPS,
  powerlineFallsBack,
  resolvePowerline,
} from "../../src/statusline/powerline";
import { ICON_PACKS } from "../../src/themes/icons";
import { WIDGETS, assembleCatalog } from "../../src/widgets/catalog";
import { defineWidget } from "../../src/widgets/define";
import type { WidgetRenderContext } from "../../src/widgets/types";
import { hudLine, hudLines } from "../helpers/compose";
import { paint } from "../helpers/ansi";
import type { Cell } from "../helpers/ansi";
import { makeWidgetCtx, withoutIcons } from "../helpers/widgetContext";
import { resolvedConfig } from "../helpers/config";

const HARD = POWERLINE_CAPS.rect!.hard;
const SOFT = POWERLINE_CAPS.rect!.soft;
const CLOSING_HARD = POWERLINE_CAPS.rect!.closingHard;
const CLOSING_SOFT = POWERLINE_CAPS.rect!.closingSoft;
const HARD_GLYPHS = new Set(
  Object.values(POWERLINE_CAPS).flatMap(({ hard, closingHard }) => [hard, closingHard]),
);

function powerlineConfig(overrides: Partial<Config> = {}): Config {
  return {
    ...defaultConfig(),
    color: true,
    powerline: { enabled: true },
    ...overrides,
  };
}

async function configuredRow(
  lines: Array<Array<Record<string, unknown>>>,
  powerline: Record<string, unknown> = { enabled: true },
): Promise<Config> {
  return resolvedConfig({ color: true, powerline, layout: { lines } });
}

function ctxFor(config: Config): WidgetRenderContext {
  return makeWidgetCtx({
    config,
    readings: { gitBranch: "main" },
    snapshot: {
      modelLabel: "Model",
      contextPercent: 12,
      context_window: { total_input_tokens: 125_000, context_window_size: 1_000_000 },
    } as never,
    cwd: "/workspace/agent-statusbar",
  });
}

describe("cap selection", () => {
  test("draws the hard cap between two different backgrounds", async () => {
    const config = await configuredRow([
      [
        { type: "model", bg: "blue" },
        { type: "cwd", bg: "yellow" },
      ],
    ]);
    const row = config.lines[0]!;
    const rendered = hudLine(row, ctxFor(config), 120, "");

    expect(rendered).toContain(HARD);
    expect(rendered).not.toContain(SOFT);
  });

  test("draws the thin cap between two segments sharing a background", async () => {
    // A filled cap painted in the background it sits on is invisible: exactly the powerline
    // preset's second row, where every segment is `surface`.
    const config = await configuredRow([
      [
        { type: "model", bg: "blue" },
        { type: "cwd", bg: "blue" },
      ],
    ]);
    const row = config.lines[0]!;
    const rendered = hudLine(row, ctxFor(config), 120, "");

    expect(rendered).toContain(SOFT);
  });

  test("honours the style, falling back to rect for an unknown name", async () => {
    for (const style of ["round", "slant"] as const) {
      const config = await configuredRow(
        [
          [
            { type: "model", bg: "blue" },
            { type: "cwd", bg: "yellow" },
          ],
        ],
        { enabled: true, style },
      );
      const row = config.lines[0]!;
      expect(hudLine(row, ctxFor(config), 120, "")).toContain(POWERLINE_CAPS[style]!.hard);
    }

    const unknown = {
      ...(await configuredRow([
        [
          { type: "model", bg: "blue" },
          { type: "cwd", bg: "yellow" },
        ],
      ])),
      powerline: { enabled: true, style: "diagonal-ish" },
    };
    const row = unknown.lines[0]!;
    expect(hudLine(row, ctxFor(unknown), 120, "")).toContain(HARD);
  });

  test("faces caps left for the right-aligned run after a flex spacer", async () => {
    const config = await configuredRow([
      [
        { type: "model", bg: "blue" },
        { type: "cwd", bg: "yellow" },
        { type: "spacer", flex: true },
        { type: "git", bg: "magenta" },
        { type: "context", bg: "magenta" },
      ],
    ]);
    const rendered = strip(hudLine(config.lines[0]!, ctxFor(config), 120, ""));

    expect(rendered).toContain(HARD);
    expect(rendered).toContain(CLOSING_HARD);
    expect(rendered).toContain(CLOSING_SOFT);
  });

  test("colours a reverse transition from the segment being opened", () => {
    const styler = resolvePowerline(powerlineConfig())!;
    const rendered = serialize(
      styler.join(
        [
          { text: [raw("left")], base: { bg: parseColor("blue") } },
          { text: [raw("right")], base: { bg: parseColor("yellow") } },
        ],
        "reverse",
      ),
      true,
    );

    expect(rendered).toBe(
      `\x1b[34m${CLOSING_HARD}\x1b[0mleft` + `\x1b[33m\x1b[44m${CLOSING_HARD}\x1b[0mright`,
    );
  });

  test("opens the shipped preset's right-aligned groups with its reverse cap", async () => {
    const config = await resolvedConfig({ layout: { preset: "powerline" }, color: true });
    const context = ctxFor(config);
    context.snapshot = { ...context.snapshot, stateLabel: "Idle" };
    const rendered = hudLines(config.lines, context, 120, config.separator ?? "");

    expect(rendered).toContain(POWERLINE_CAPS.slant!.closingHard);
  });

  test("draws the shipped preset's widget glyphs from the nerdfonts pack", async () => {
    const config = await resolvedConfig({ layout: { preset: "powerline" }, color: true });
    const rendered = strip(hudLines(config.lines, ctxFor(config), 120, config.separator ?? ""));

    expect(rendered).toContain(`${ICON_PACKS.nerdfonts.model}Model`);
    expect(rendered).toContain(`${ICON_PACKS.nerdfonts.cwd}agent-statusbar`);
  });

  test("caps both edges of a cluster between two flex gaps", async () => {
    const config = await configuredRow([
      [
        { type: "text", template: "A", bg: "blue" },
        { type: "spacer", flex: true },
        { type: "text", template: "B", bg: "yellow" },
        { type: "spacer", flex: true },
        { type: "text", template: "C", bg: "magenta" },
      ],
    ]);

    const rendered = strip(hudLine(config.lines[0]!, ctxFor(config), 40, ""));

    expect(rendered).toContain(`${CLOSING_HARD}B${HARD}`);
  });

  test("fills the frame and caps each cluster on its side facing the gap when two flex gaps meet with nothing between them", async () => {
    // Two adjacent spacers leave an empty bridge run between them, which draws nothing.
    const config = await configuredRow([
      [
        { type: "model", bg: "blue" },
        { type: "spacer", flex: true },
        { type: "spacer", flex: true },
        { type: "cwd", bg: "yellow" },
      ],
    ]);
    const { model, cwd } = config.theme.icons;

    const rendered = strip(hudLine(config.lines[0]!, ctxFor(config), 40, ""));

    expect(visibleLen(rendered)).toBe(40);
    expect(rendered).toStartWith(`${model}Model${HARD}`);
    expect(rendered).toEndWith(`${CLOSING_HARD}${cwd}agent-statusbar`);
  });

  test("fills the frame and caps each cluster on its side facing the gap when the widget between two flex gaps renders nothing", async () => {
    // Outside a repository `git` renders nothing, so the run between the two gaps is empty.
    const config = await configuredRow([
      [
        { type: "model", bg: "blue" },
        { type: "spacer", flex: true },
        { type: "git", bg: "magenta" },
        { type: "spacer", flex: true },
        { type: "cwd", bg: "yellow" },
      ],
    ]);
    const { model, cwd } = config.theme.icons;
    const context = ctxFor(config);
    context.readings = { ...context.readings, gitBranch: undefined };

    const rendered = strip(hudLine(config.lines[0]!, context, 40, ""));

    expect(visibleLen(rendered)).toBe(40);
    expect(rendered).toStartWith(`${model}Model${HARD}`);
    expect(rendered).toEndWith(`${CLOSING_HARD}${cwd}agent-statusbar`);
  });

  test("opens a row's first painted run with no cap, before and after its spacer collapses", async () => {
    // Both rows of the shipped preset open this way: a painted segment, then a flex spacer. The
    // first run is the line's left edge, so it is joined `forward` and draws only a closing cap.
    const config = await configuredRow([
      [
        { type: "model", bg: "blue" },
        { type: "spacer", flex: true },
        { type: "cwd", bg: "yellow" },
      ],
    ]);
    const { model, cwd } = config.theme.icons;
    const render = (width: number): string => hudLine(config.lines[0]!, ctxFor(config), width, "");

    // Wide: each run caps only the edge that faces the gap.
    const wide = render(60);
    expect(wide).toBe(
      `\x1b[34m\x1b[44m${model}Model\x1b[49m${HARD}\x1b[39m${" ".repeat(33)}` +
        `\x1b[33m${CLOSING_HARD}\x1b[43m${cwd}agent-statusbar\x1b[0m`,
    );
    expect(isCap(paint(wide)[0]!.ch)).toBe(false);

    // Twenty-seven columns leave none for the gap, so the row collapses into one run. That run is the
    // line's left edge too, and still opens with no cap, which is what lets both segments fit.
    const collapsed = render(27);
    expect(collapsed).toBe(
      `\x1b[34m\x1b[44m${model}Model\x1b[43m${HARD}\x1b[33m${cwd}agent-statusbar\x1b[49m${HARD}\x1b[0m`,
    );
    expect(isCap(paint(collapsed)[0]!.ch)).toBe(false);
  });
});

function joined(
  cells: Array<{ label: string; base: TextStyle }>,
  shape: "forward" | "reverse" | "bridge",
  config: Config = powerlineConfig(),
): string {
  const styler = resolvePowerline(config)!;
  return serialize(
    styler.join(
      cells.map(({ label, base }) => ({ text: [text(label)], base })),
      shape,
    ),
    true,
  );
}

describe("transition caps hold the segment background", () => {
  // Real cells are text spans painted with their segment's base, so the serializer arrives at a
  // cap with that background still open. The cap must keep a background open while its glyph is
  // written; an SGR 49 before an inner glyph breaks the join.
  const blue = { fg: parseColor("white"), bg: parseColor("blue") };
  const yellow = { fg: parseColor("black"), bg: parseColor("yellow") };

  test("draws a forward hard cap in the left background on the right background", () => {
    expect(
      joined(
        [
          { label: "A", base: blue },
          { label: "B", base: yellow },
        ],
        "forward",
      ),
    ).toBe(`\x1b[37m\x1b[44mA\x1b[34m\x1b[43m${HARD}\x1b[30mB\x1b[33m\x1b[49m${HARD}\x1b[0m`);
  });

  test("draws a reverse hard cap in the right background on the left background", () => {
    expect(
      joined(
        [
          { label: "A", base: blue },
          { label: "B", base: yellow },
        ],
        "reverse",
      ),
    ).toBe(
      `\x1b[34m${CLOSING_HARD}\x1b[37m\x1b[44mA\x1b[33m${CLOSING_HARD}\x1b[30m\x1b[43mB\x1b[0m`,
    );
  });

  test("strokes a thin cap on the background both segments share", () => {
    const cells = [
      { label: "A", base: blue },
      { label: "B", base: { fg: parseColor("black"), bg: parseColor("blue") } },
    ];

    // Forward strokes in the left segment's foreground, which is already open.
    expect(joined(cells, "forward")).toBe(
      `\x1b[37m\x1b[44mA${SOFT}\x1b[30mB\x1b[34m\x1b[49m${HARD}\x1b[0m`,
    );
    // Reverse strokes in the right segment's foreground, still on the shared background.
    expect(joined(cells, "reverse")).toBe(
      `\x1b[34m${CLOSING_HARD}\x1b[37m\x1b[44mA\x1b[30m${CLOSING_SOFT}B\x1b[0m`,
    );
  });

  test("compares two backgrounds as colours, not as how they were spelled", () => {
    // `blue` and ANSI colour 4 are one colour, so the two segments share a background and the
    // divider is the thin cap. `color(4)` is the 256-colour palette's entry 4, a different colour.
    const sameColour = [
      { label: "A", base: { fg: parseColor("white"), bg: parseColor("blue") } },
      { label: "B", base: { fg: parseColor("black"), bg: ansi16(4) } },
    ];
    expect(strip(joined(sameColour, "forward"))).toBe(`A${SOFT}B${HARD}`);

    const otherColour = [
      { label: "A", base: { fg: parseColor("white"), bg: parseColor("blue") } },
      { label: "B", base: { fg: parseColor("black"), bg: parseColor("color(4)") } },
    ];
    expect(joined(otherColour, "forward")).toBe(
      `\x1b[37m\x1b[44mA\x1b[34m\x1b[48;5;4m${HARD}\x1b[30mB\x1b[38;5;4m\x1b[49m${HARD}\x1b[0m`,
    );
  });

  test("holds each background across a three-segment bridge run", () => {
    expect(
      joined(
        [
          { label: "A", base: blue },
          { label: "B", base: yellow },
          { label: "C", base: { fg: parseColor("white"), bg: parseColor("magenta") } },
        ],
        "bridge",
      ),
    ).toBe(
      `\x1b[34m${CLOSING_HARD}\x1b[37m\x1b[44mA` +
        `\x1b[34m\x1b[43m${HARD}\x1b[30mB` +
        `\x1b[33m\x1b[45m${HARD}\x1b[37mC` +
        `\x1b[35m\x1b[49m${HARD}\x1b[0m`,
    );
  });

  test("follows the swapped colours under invert_bg", () => {
    // blue/white inverts to fg blue on bg white; yellow/black to fg yellow on bg black.
    const config = powerlineConfig({ powerline: { enabled: true, invert_bg: true } });
    expect(
      joined(
        [
          { label: "A", base: blue },
          { label: "B", base: yellow },
        ],
        "forward",
        config,
      ),
    ).toBe(`\x1b[34m\x1b[47mA\x1b[37m\x1b[40m${HARD}\x1b[33mB\x1b[30m\x1b[49m${HARD}\x1b[0m`);
  });

  test("fills a hard cap beside an unpainted side from the painted side, on the default background", () => {
    const unpainted = { fg: parseColor("black") };

    // Forward into an unpainted segment: the cap sits on the terminal's own background.
    expect(
      joined(
        [
          { label: "A", base: blue },
          { label: "B", base: unpainted },
        ],
        "forward",
      ),
    ).toBe(`\x1b[37m\x1b[44mA\x1b[34m\x1b[49m${HARD}\x1b[30mB\x1b[0m`);
    // Reverse out of an unpainted segment: no opening cap, and no background under the join.
    expect(
      joined(
        [
          { label: "A", base: unpainted },
          { label: "B", base: yellow },
        ],
        "reverse",
      ),
    ).toBe(`\x1b[30mA\x1b[33m${CLOSING_HARD}\x1b[30m\x1b[43mB\x1b[0m`);
    // Forward out of an unpainted segment: the left side cannot fill the cap, so the glyph faces
    // the other way, filled with the right background on the default one: the painted
    // segment's own opening cap.
    expect(
      joined(
        [
          { label: "A", base: unpainted },
          { label: "B", base: yellow },
        ],
        "forward",
      ),
    ).toBe(`\x1b[30mA\x1b[33m${CLOSING_HARD}\x1b[30m\x1b[43mB\x1b[33m\x1b[49m${HARD}\x1b[0m`);
    // Reverse into an unpainted segment: the right side cannot fill the cap, so the glyph faces
    // forward, filled with the left background on the default one: the painted segment's own
    // closing cap.
    expect(
      joined(
        [
          { label: "A", base: blue },
          { label: "B", base: unpainted },
        ],
        "reverse",
      ),
    ).toBe(`\x1b[34m${CLOSING_HARD}\x1b[37m\x1b[44mA\x1b[34m\x1b[49m${HARD}\x1b[30mB\x1b[0m`);
  });

  test("separates two unpainted segments with one plain space, in every run shape", () => {
    // No side has a background to fill a cap from, so the join is the space a plain separator
    // would draw. Without it the two segments fuse into `AB`.
    const cells = [
      { label: "A", base: { fg: parseColor("black") } },
      { label: "B", base: { fg: parseColor("white") } },
    ];

    for (const shape of ["forward", "reverse", "bridge"] as const) {
      expect({ shape, rendered: joined(cells, shape) }).toEqual({
        shape,
        rendered: `\x1b[30mA\x1b[39m \x1b[37mB\x1b[0m`,
      });
    }
  });

  test("holds the unpainted-side rule for every cap style and run shape", () => {
    const unpainted = { fg: parseColor("black") };
    const painted = { left: blue, right: yellow };

    for (const [style, styleCaps] of Object.entries(POWERLINE_CAPS)) {
      const config = powerlineConfig({ powerline: { enabled: true, style } });
      for (const shape of ["forward", "reverse", "bridge"] as const) {
        // Painted to unpainted and unpainted to painted: in either direction the cap is filled
        // from the painted side and sits on the default background.
        const rows = [
          {
            cells: [painted.left, unpainted],
            cap: { glyph: styleCaps.hard, fg: "\x1b[34m", bg: "" },
          },
          {
            cells: [unpainted, painted.right],
            cap: { glyph: styleCaps.closingHard, fg: "\x1b[33m", bg: "" },
          },
        ];
        for (const { cells, cap } of rows) {
          const rendered = joined(
            [
              { label: "A", base: cells[0]! },
              { label: "B", base: cells[1]! },
            ],
            shape,
            config,
          );
          const label = `${style}/${shape}/${JSON.stringify(cells)}`;

          expect({ label, caps: capsBetweenLabels(rendered) }).toEqual({ label, caps: [cap] });
          for (const emitted of capsIn(rendered)) {
            expect({ label, fg: emitted.fg }).not.toEqual({ label, fg: "" });
          }
        }
      }
    }
  });

  test("reads the effective backgrounds under invert_bg", () => {
    // Inverted, a cell with only `fg` paints that colour as its background, and a cell with
    // neither stays unpainted, so the rule applies to the swapped bases.
    const config = powerlineConfig({ powerline: { enabled: true, invert_bg: true } });
    const unpainted = {};

    const forward = joined(
      [
        { label: "A", base: unpainted },
        { label: "B", base: { fg: parseColor("yellow") } },
      ],
      "forward",
      config,
    );
    expect(forward).toBe(`A\x1b[33m${CLOSING_HARD}\x1b[39m\x1b[43mB\x1b[33m\x1b[49m${HARD}\x1b[0m`);
    expect(capsBetweenLabels(forward)).toEqual([{ glyph: CLOSING_HARD, fg: "\x1b[33m", bg: "" }]);

    const reverse = joined(
      [
        { label: "A", base: { fg: parseColor("blue") } },
        { label: "B", base: unpainted },
      ],
      "reverse",
      config,
    );
    expect(reverse).toBe(
      `\x1b[34m${CLOSING_HARD}\x1b[39m\x1b[44mA\x1b[34m\x1b[49m${HARD}\x1b[39mB`,
    );
    expect(capsBetweenLabels(reverse)).toEqual([{ glyph: HARD, fg: "\x1b[34m", bg: "" }]);

    for (const rendered of [forward, reverse]) {
      for (const emitted of capsIn(rendered)) {
        expect(emitted.fg).not.toBe("");
      }
    }
  });

  test("caps a painted segment beside an unpainted one in a composed layout", async () => {
    const config = await configuredRow([
      [{ type: "cwd" }, { type: "model", bg: "blue" }],
      [{ type: "spacer", flex: true }, { type: "model", bg: "blue" }, { type: "cwd" }],
    ]);
    const [forward, reverse] = hudLines(config.lines, ctxFor(config), 120, "").split("\n");

    // Forward: the closing-hard cap in blue on the default background opens `model`.
    expect(forward).toContain(`agent-statusbar\x1b[34m${CLOSING_HARD}\x1b[44m`);
    expect(capsIn(forward!)).toContainEqual({ glyph: CLOSING_HARD, fg: "\x1b[34m", bg: "" });
    // Reverse: the hard cap in blue on the default background closes `model`.
    expect(reverse).toContain(`Model\x1b[49m${HARD}\x1b[33m`);
    expect(capsIn(reverse!)).toContainEqual({ glyph: HARD, fg: "\x1b[34m", bg: "" });
    for (const line of [forward!, reverse!]) {
      for (const emitted of capsIn(line)) {
        expect(emitted.fg).not.toBe("");
      }
    }
  });
});

interface DrawnCap {
  readonly glyph: string;
  readonly fg: string;
  readonly bg: string;
}

const isCap = (ch: string): boolean => /[\u{E0B0}-\u{E0BF}]/u.test(ch);

/** Every Powerline cap in serialized output, with the SGR foreground and background it is drawn in. */
function capsIn(rendered: string): Array<DrawnCap> {
  return paint(rendered)
    .filter(({ ch }) => isCap(ch))
    .map(({ ch, fg, bg }) => ({ glyph: ch, fg, bg }));
}

/** The caps drawn between the `A` and `B` labels of a two-cell join. */
function capsBetweenLabels(rendered: string): Array<DrawnCap> {
  const cells = paint(rendered);
  const start = cells.findIndex(({ ch }) => ch === "A");
  const end = cells.findIndex(({ ch }) => ch === "B");
  return cells
    .slice(start + 1, end)
    .filter(({ ch }) => isCap(ch))
    .map(({ ch, fg, bg }) => ({ glyph: ch, fg, bg }));
}

describe("the fused-row regression", () => {
  // The preset empties `separator`, so the only thing between two of its widgets is what powerline
  // or its fallback puts there. Each row needs two widgets on one side of its spacer for a join to
  // be drawn at all: `context` and `usage` on row 2, `model`, `cwd` and `git` on row 1.
  const WIDTH = 120;

  function presetRows(config: Config): Array<string> {
    const context = ctxFor(config);
    context.snapshot = {
      ...context.snapshot,
      stateLabel: "Idle",
      usage: [{ label: "5h", usedPercent: 15 }],
      taskCount: 3,
    };
    return strip(hudLines(config.lines, context, WIDTH, config.separator ?? " │ ")).split("\n");
  }

  /** A row's two runs with the spacer's padding between them, as the stripped row should read. */
  function spaced(left: string, right: string): string {
    return left + " ".repeat(WIDTH - visibleLen(left) - visibleLen(right)) + right;
  }

  test("is gone with powerline rendering", async () => {
    // In the default theme `surface` is unpainted, so no row-2 segment has a background and the
    // plain space powerline draws between two unpainted segments is all that separates them.
    const config = await resolvedConfig({ layout: { preset: "powerline" }, color: true });
    const icons = config.theme.icons;

    expect(presetRows(config)[1]).toBe(
      spaced("Context █░░░░░░░░░ 12% 5h ██░░░░░░░░ 15%", `${icons.tasks}3`),
    );
  });

  test("is gone when powerline falls back to a plain separator", async () => {
    // The preset empties `separator` because caps draw the boundary. If the caps cannot be
    // drawn, that reasoning no longer holds and the space has to come back.
    const config = await resolvedConfig({
      layout: { preset: "powerline" },
      color: true,
      theme: { icons: "none" },
    });

    expect(presetRows(config)).toEqual([
      spaced("Model agent-statusbar main", "Idle"),
      spaced("Context █░░░░░░░░░ 12% 5h ██░░░░░░░░ 15%", "Tasks:3"),
    ]);
  });
});

describe("a stacked widget folded onto a shared row", () => {
  // `agents` stacks its entries one per line, and on a row with other widgets those lines fold
  // back onto one. Powerline empties `separator`, and the caps only draw between cells, so the
  // fold needs a join of its own or two entries run together.
  test("keeps a visible delimiter between the folded entries under powerline", async () => {
    const config = await resolvedConfig({
      color: true,
      separator: "",
      powerline: { enabled: true, fallback: "never" },
      layout: { lines: [[{ type: "model" }, { type: "agents" }]] },
    });
    const agents = [1, 2].map((n) => ({
      id: `agent-${n}`,
      type: `worker-${n}`,
      status: "running" as const,
      startTime: new Date("2026-08-07T12:00:00.000Z"),
    }));
    const context = makeWidgetCtx({
      config,
      readings: { activity: { agents, tools: [], todos: [] } },
    });

    expect(config.separator).toBe("");
    expect(resolvePowerline(config)).not.toBeNull();
    const rendered = strip(hudLines(config.lines, context, 200, config.separator ?? ""));
    expect(rendered).not.toContain("\n");
    expect(rendered).toMatch(/worker-1 \(1d\) │ \S* ?◐ worker-2/u);
  });
});

async function loneCell(
  width: number,
  { invert_bg = false, fg }: { invert_bg?: boolean; fg?: string } = {},
): Promise<string> {
  const config = await resolvedConfig({
    color: true,
    separator: "",
    powerline: { enabled: true, fallback: "never", invert_bg },
    layout: { lines: [[{ type: "text", template: "ABCDEFGH", bg: "blue", fg }]] },
  });
  expect(resolvePowerline(config)).not.toBeNull();
  return hudLines(config.lines, ctxFor(config), width, config.separator ?? "");
}

const backgroundsOf = (rendered: string): Array<string> =>
  paint(rendered)
    .filter(({ ch }) => !isCap(ch))
    .map(({ bg }) => bg);

describe("a lone cell too wide only for its caps", () => {
  // The last cell on a line is the one that matters most. When its text fits and only the
  // run's closing cap does not, the cap goes and the text stays whole.
  test("draws the whole text without caps at an exact fit", async () => {
    const rendered = await loneCell(8);
    expect(strip(rendered)).toBe("ABCDEFGH");
    expect(capsIn(rendered)).toEqual([]);
    // Dropping the caps keeps the segment's own paint: the text still sits on its background.
    expect(backgroundsOf(rendered)).toEqual(backgroundsOf(await loneCell(9)));
    expect(backgroundsOf(rendered)[0]).not.toBe("");
  });

  test("draws a painted cell's inverted colours at an exact fit under invert_bg", async () => {
    // Dropping the caps keeps the inversion: the text is painted as in its capped render.
    const colours = async (width: number, invert_bg: boolean) =>
      paint(await loneCell(width, { invert_bg, fg: "white" }))
        .filter(({ ch }) => !isCap(ch))
        .map(({ fg, bg }) => ({ fg, bg }));

    expect(strip(await loneCell(8, { invert_bg: true, fg: "white" }))).toBe("ABCDEFGH");
    expect(await colours(8, true)).toEqual(await colours(9, true));
    // The capped render is inverted, so the comparison above can tell the two apart.
    expect(await colours(9, true)).not.toEqual(await colours(9, false));
  });

  test("keeps the closing cap when there is a column for it", async () => {
    const rendered = await loneCell(9);
    expect(strip(rendered)).toBe(`ABCDEFGH${HARD}`);
    expect(capsIn(rendered)).toHaveLength(1);
  });

  test("cuts a cell whose text alone does not fit", async () => {
    expect(strip(await loneCell(7))).toBe("ABCDEF…");
  });
});

async function agentsRow(entries: ReadonlyArray<number>, width: number): Promise<string> {
  const config = await resolvedConfig({
    color: true,
    separator: "",
    powerline: { enabled: true, fallback: "never", invert_bg: true },
    layout: { lines: [[{ type: "agents" }]] },
  });
  expect(resolvePowerline(config)).not.toBeNull();
  const agents = entries.map((n) => ({
    id: `agent-${n}`,
    type: `worker-${n}`,
    status: "running" as const,
    startTime: new Date("2026-08-07T12:00:00.000Z"),
  }));
  const context = makeWidgetCtx({
    config,
    readings: { activity: { agents, tools: [], todos: [] } },
  });
  return hudLines(config.lines, context, width, config.separator ?? "");
}

const textBackgrounds = (line: string): Array<string> =>
  paint(line)
    .filter(({ ch }) => !isCap(ch) && ch !== " ")
    .map(({ bg }) => bg);

describe("a stacked widget alone on its line", () => {
  // `agents` stacks its entries one per line, and alone on its line it expands into one output
  // line per entry. Each of those lines is painted as the same entry alone is, on the lone-cell
  // path: inverted under `invert_bg`, with its cap when it fits, without it when only the cap
  // does not, and cut with an ellipsis when its text alone does not.
  test("paints each entry's line as that entry alone is painted, at every fit", async () => {
    const alone = await agentsRow([1], 200);
    // The text's own width: the lone render at 200 columns is the text and its closing cap.
    const textWidth = visibleLen(alone) - 1;
    expect(capsIn(alone)).toHaveLength(1);

    for (const width of [200, textWidth + 1, textWidth, textWidth - 1]) {
      // Compared as painted cells: the stacked render closes its first line's colours before the
      // newline with its own reset bytes, which is bookkeeping, not paint.
      const rendered = await agentsRow([1, 2], width);
      // No background is left open across the newline to bleed into the next terminal row.
      expect(paint(rendered).filter(({ ch }) => ch === "\n")).toEqual([
        expect.objectContaining({ bg: "" }),
      ]);
      const stacked = rendered.split("\n").map((line) => paint(line));
      expect(stacked).toEqual([
        paint(await agentsRow([1], width)),
        paint(await agentsRow([2], width)),
      ]);
    }
  });

  test("draws every line on the inverted background, capped while the cap fits", async () => {
    const wide = (await agentsRow([1, 2], 200)).split("\n");
    const textWidth = visibleLen(wide[0]!) - 1;

    expect(wide).toHaveLength(2);
    for (const line of wide) {
      expect(capsIn(line)).toHaveLength(1);
      // Inverted: the widget's colour fills the background behind every column of its text.
      const backgrounds = textBackgrounds(line);
      expect(backgrounds.length).toBeGreaterThan(0);
      expect(backgrounds.every((bg) => bg !== "")).toBe(true);
    }

    const exact = (await agentsRow([1, 2], textWidth)).split("\n");
    expect(exact.map((line) => strip(line))).toEqual(wide.map((line) => strip(line).slice(0, -1)));
    for (const line of exact) {
      expect(capsIn(line)).toEqual([]);
      expect(textBackgrounds(line)).toEqual(textBackgrounds(wide[0]!));
    }

    const cut = (await agentsRow([1, 2], textWidth - 1)).split("\n");
    for (const line of cut) {
      expect(strip(line).endsWith("…")).toBe(true);
      expect(visibleLen(line)).toBe(textWidth - 1);
    }
  });

  test("leaves a blank line blank rather than drawing a cap with nothing in it", async () => {
    // No catalog widget emits a blank stacked line, so a swapped renderer stands in for one.
    const catalog = assembleCatalog(
      Object.entries(WIDGETS).map(([name, definition]) =>
        name === "text"
          ? defineWidget({ ...definition, render: () => [text("A\n\nB")] })
          : definition,
      ),
    );
    const config = await resolvedConfig({
      color: true,
      separator: "",
      powerline: { enabled: true, fallback: "never" },
      layout: { lines: [[{ type: "text", bg: "blue" }]] },
    });
    expect(resolvePowerline(config)).not.toBeNull();

    expect(strip(hudLines(config.lines, ctxFor(config), 20, "", catalog))).toBe(
      `A${HARD}\n\nB${HARD}`,
    );
  });
});

describe("a stacked widget laid out line by line, on every arm", () => {
  // Each line of a stacked cell takes the one-line path: beside its line's spacers, cut with the
  // truncation ellipsis when it is too wide, and serialized as its own row.
  const ARMS = {
    plain: { enabled: false },
    powerline: { enabled: true, fallback: "never" },
    inverted: { enabled: true, fallback: "never", invert_bg: true },
  } as const;
  const SPACER = { type: "spacer", flex: true };
  const RESET = "\x1b[0m";

  async function configFor(
    arm: keyof typeof ARMS,
    row: Array<Record<string, unknown>>,
  ): Promise<Config> {
    const config = await resolvedConfig({
      color: true,
      separator: "",
      powerline: ARMS[arm],
      layout: { lines: [row] },
    });
    expect(resolvePowerline(config) === null).toBe(arm === "plain");
    return config;
  }

  async function agentsRow(
    arm: keyof typeof ARMS,
    entries: ReadonlyArray<number>,
    width: number,
  ): Promise<string> {
    const config = await configFor(arm, [SPACER, { type: "agents" }]);
    const agents = entries.map((n) => ({
      id: `agent-${n}`,
      type: `worker-${n}`,
      status: "running" as const,
      startTime: new Date("2026-08-07T12:00:00.000Z"),
    }));
    const context = makeWidgetCtx({
      config,
      readings: { activity: { agents, tools: [], todos: [] } },
    });
    return hudLines(config.lines, context, width, "");
  }

  /** A `text` cell on a blue background whose renderer is swapped for a stacked value. */
  async function stackedText(
    arm: keyof typeof ARMS,
    value: string,
    width: number,
    spacer = false,
  ): Promise<string> {
    const catalog = assembleCatalog(
      Object.entries(WIDGETS).map(([name, definition]) =>
        name === "text" ? defineWidget({ ...definition, render: () => [text(value)] }) : definition,
      ),
    );
    const cell = { type: "text", bg: "blue" };
    const config = await configFor(arm, spacer ? [SPACER, cell] : [cell]);
    return hudLines(config.lines, ctxFor(config), width, "", catalog);
  }

  test("places each line after a flex spacer as a one-entry widget is placed", async () => {
    for (const arm of Object.keys(ARMS) as Array<keyof typeof ARMS>) {
      for (const width of [40, 60]) {
        const rows = (await agentsRow(arm, [1, 2], width)).split("\n");
        expect(rows).toEqual([await agentsRow(arm, [1], width), await agentsRow(arm, [2], width)]);
        // Right-aligned: the spacer's padding fills each row to the frame's right edge.
        for (const row of rows) {
          expect(visibleLen(row)).toBe(width);
          expect(strip(row).startsWith(" ")).toBe(true);
        }
      }
    }
  });

  test("closes the cell's background before every newline with powerline off", async () => {
    for (const width of [6, 7, 8, 40]) {
      const rendered = await stackedText("plain", "AAAA\nBBBBBB", width);
      expect(strip(rendered)).toBe("AAAA\nBBBBBB");
      expect(paint(rendered).filter(({ ch }) => ch === "\n")).toEqual([
        expect.objectContaining({ bg: "" }),
      ]);
      for (const row of rendered.split("\n")) {
        expect(row.endsWith(RESET)).toBe(true);
      }
    }
  });

  test("cuts a stacked line too wide for the frame with an ellipsis, on every arm", async () => {
    for (const arm of Object.keys(ARMS) as Array<keyof typeof ARMS>) {
      const rows = strip(await stackedText(arm, "AAAA\nBBBBBB", 5)).split("\n");
      expect(rows[1]).toBe("BBBB…");
      expect(strip(await stackedText(arm, "AAAA\nBBBBBB", 1))).toBe("…\n…");
    }
  });

  test("prints no row wider than its frame at any width, alone or after a spacer", async () => {
    const value = `${"A".repeat(12)}\n\n${"B".repeat(45)}\nC`;
    for (const arm of Object.keys(ARMS) as Array<keyof typeof ARMS>) {
      for (const spacer of [false, true]) {
        for (let width = 1; width <= 40; width++) {
          const rows = (await stackedText(arm, value, width, spacer)).split("\n");
          expect(rows).toHaveLength(4);
          for (const row of rows) {
            expect(visibleLen(row)).toBeLessThanOrEqual(width);
          }
        }
      }
    }
  });
});

describe("fallback policy", () => {
  test("falls back when the icon set carries no glyph outside ASCII", () => {
    const ascii = powerlineConfig();
    ascii.theme.icons = { ...ascii.theme.icons, cwd: "[d] ", model: "[m] ", git: "[g] " };
    for (const key of Object.keys(ascii.theme.icons)) {
      (ascii.theme.icons as unknown as Record<string, string>)[key] = "[x] ";
    }
    expect(powerlineFallsBack(ascii)).toBe(true);
    expect(resolvePowerline(ascii)).toBeNull();
  });

  test("does not fall back for a glyph-carrying icon set", () => {
    expect(powerlineFallsBack(powerlineConfig())).toBe(false);
  });

  test("falls back when the pack renders no glyphs at all", () => {
    // Icons are off exactly when the active pack is empty; there is no second boolean that
    // could say otherwise, which is the point of reading the pack here.
    expect(powerlineFallsBack(withoutIcons(powerlineConfig()))).toBe(true);
  });

  test("never trusts the font when asked not to, and always gives up when asked to", () => {
    const never = withoutIcons(
      powerlineConfig({ powerline: { enabled: true, fallback: "never" } }),
    );
    expect(powerlineFallsBack(never)).toBe(false);

    const always = powerlineConfig({ powerline: { enabled: true, fallback: "always" } });
    expect(powerlineFallsBack(always)).toBe(true);
    expect(resolvePowerline(always)).toBeNull();
  });

  test("stays out of the way when powerline is off or colour is disabled", () => {
    expect(resolvePowerline({ ...defaultConfig(), color: true })).toBeNull();
    expect(resolvePowerline(powerlineConfig({ color: false }))).toBeNull();
  });
});

describe("invert_bg", () => {
  test("swaps the segment's two colour values between the fields", () => {
    const config = powerlineConfig({ powerline: { enabled: true, invert_bg: true } });
    const styler = resolvePowerline(config)!;
    const [segment] = styler.join(
      [{ text: [text("text")], base: { fg: parseColor("white"), bg: parseColor("#123456") } }],
      "forward",
    );

    // A colour has no channel: inverting is the same two values in each other's field.
    expect(segment).toEqual(text("text", { fg: parseColor("#123456"), bg: parseColor("white") }));
  });

  test("leaves an unpainted segment alone", () => {
    const config = powerlineConfig({ powerline: { enabled: true, invert_bg: true } });
    const styler = resolvePowerline(config)!;
    expect(serialize(styler.join([{ text: [text("text")], base: {} }], "forward"), true)).toBe(
      "text",
    );
  });
});

async function costRow(theme: string, invert_bg: boolean): Promise<string> {
  const config = await resolvedConfig({
    color: true,
    theme: { name: theme },
    powerline: { enabled: true, fallback: "never", invert_bg },
    layout: { lines: [[{ type: "model" }, { type: "cost" }]] },
  });
  const context = makeWidgetCtx({
    config,
    snapshot: {
      modelLabel: "Model",
      cost: { totalCostUsd: 0.12, totalDurationMs: 180_000 },
    },
  });
  return hudLine(config.lines[0]!, context, 120, "");
}

/** The colour an SGR foreground or background names, without its channel. */
function colourOf(sgr: string): string {
  const params = /^\x1b\[(.*)m$/.exec(sgr)?.[1] ?? "";
  if (params.startsWith("38;") || params.startsWith("48;")) {
    return params.slice(3);
  }
  const code = Number(params);
  return String(code >= 40 && code <= 49 ? code - 10 : code >= 100 ? code - 10 : code);
}

describe("invert_bg with a span in the segment's own colour", () => {
  // `cost` declares `detail` and draws its delimiter in `detail` too. Inverted, that colour is the
  // segment's background, so the delimiter takes the swapped foreground instead of vanishing.
  test.each([
    ["classic", "\x1b[100m"],
    ["catppuccin-mocha", "\x1b[48;2;166;173;200m"],
  ])("draws no cost span on its own background in %s", async (theme, detailBg) => {
    const cells = paint(await costRow(theme, true));
    const delimiter = cells.find(({ ch }) => ch === "│");
    expect(delimiter).toMatchObject({ fg: "", bg: detailBg });
    for (const ch of ["$", "3"]) {
      expect(cells.find((cell) => cell.ch === ch)).toMatchObject({ fg: "", bg: detailBg });
    }
    const painted = cells.filter(({ fg, bg }) => fg !== "" && bg !== "");
    expect(painted.length).toBeGreaterThan(0);
    for (const cell of painted) {
      expect(colourOf(cell.fg)).not.toBe(colourOf(cell.bg));
    }
  });

  test("keeps the cost cell's bytes under invert_bg = false", async () => {
    expect(await costRow("classic", false)).toContain("\x1b[90m$0.12 │ 3m\x1b[0m");
  });

  const white = parseColor("white");
  const navy = parseColor("#123456");

  test("gives a span in the swapped colour the swapped foreground and keeps the rest of it", () => {
    const styler = resolvePowerline(
      powerlineConfig({ powerline: { enabled: true, invert_bg: true } }),
    )!;
    const joined = styler.join(
      [
        {
          text: [
            text("a"),
            join({ fg: white, bold: true }),
            raw("r"),
            text("b", { fg: ansi16(1) }),
          ],
          base: { fg: white, bg: navy },
        },
      ],
      "forward",
    );
    expect(joined.slice(0, 4)).toEqual([
      text("a", { fg: navy, bg: white }),
      join({ fg: navy, bg: white, bold: true }),
      raw("r"),
      text("b", { fg: ansi16(1), bg: white }),
    ]);
  });

  test("leaves a span alone on an inverted segment that paints no background", () => {
    const styler = resolvePowerline(
      powerlineConfig({ powerline: { enabled: true, invert_bg: true } }),
    )!;
    const [segment] = styler.join(
      [{ text: [text("a", { fg: NO_COLOR })], base: { bg: navy } }],
      "forward",
    );
    expect(segment).toEqual(text("a", { fg: NO_COLOR, bg: NO_COLOR }));
  });

  test("leaves a span coloured like the background alone when nothing is inverted", () => {
    const styler = resolvePowerline(powerlineConfig({ powerline: { enabled: true } }))!;
    const [segment] = styler.join(
      [{ text: [text("a", { fg: navy })], base: { fg: white, bg: navy } }],
      "forward",
    );
    expect(segment).toEqual(text("a", { fg: navy, bg: navy }));
  });
});

async function themedRow(
  theme: string,
  lines: Array<Array<Record<string, unknown>>>,
  invert_bg = true,
): Promise<Array<string>> {
  const config = await resolvedConfig({
    color: true,
    theme: { name: theme },
    powerline: { enabled: true, style: "rect", invert_bg },
    layout: { lines },
  });
  return hudLines(config.lines, ctxFor(config), 120, "").split("\n");
}

/**
 * An ASCII `label`'s cells, found cell by cell so a surrogate-pair glyph before it cannot shift
 * the match.
 */
function labelCell(rendered: string, label: string): Cell {
  const cells = paint(rendered);
  const start = cells.findIndex((_, index) =>
    label.split("").every((ch, offset) => cells[index + offset]?.ch === ch),
  );
  expect(start).toBeGreaterThanOrEqual(0);
  const span = cells.slice(start, start + label.length);
  for (const cell of span) {
    expect({ ...cell, ch: "" }).toEqual({ ...span[0]!, ch: "" });
  }
  return span[0]!;
}

describe("invert_bg with theme-slot and palette colours", () => {
  // A theme slot and a `palette.<token>` bg are colour values. Inverting puts each in the other
  // field, so the segment is inverted and every cap filled from it keeps its colour.
  test("paints a slot colour as the background (classic)", async () => {
    const [row] = await themedRow("classic", [[{ type: "cwd" }, { type: "model", bg: "red" }]]);
    const cwd = labelCell(row!, "agent-statusbar");
    expect(cwd.bg).toBe("\x1b[43m");
    expect(cwd.fg).toBe("");
    // model_badge (blue) moves to the background and the named red to the foreground.
    expect(labelCell(row!, "Model")).toMatchObject({ fg: "\x1b[31m", bg: "\x1b[44m" });
    expect(capsIn(row!)).toEqual([
      { glyph: HARD, fg: "\x1b[33m", bg: "\x1b[44m" },
      { glyph: HARD, fg: "\x1b[34m", bg: "" },
    ]);
  });

  test("paints a slot colour as the background (catppuccin-mocha)", async () => {
    const [row] = await themedRow("catppuccin-mocha", [
      [{ type: "cwd" }, { type: "model", bg: "red" }],
    ]);
    const cwd = labelCell(row!, "agent-statusbar");
    expect(cwd.bg).toBe("\x1b[48;2;249;226;175m");
    expect(cwd.fg).toBe("");
    expect(labelCell(row!, "Model")).toMatchObject({
      fg: "\x1b[31m",
      bg: "\x1b[48;2;137;180;250m",
    });
    expect(capsIn(row!)).toEqual([
      { glyph: HARD, fg: "\x1b[38;2;249;226;175m", bg: "\x1b[48;2;137;180;250m" },
      { glyph: HARD, fg: "\x1b[38;2;137;180;250m", bg: "" },
    ]);
  });

  test("moves a palette background onto the foreground and a slot onto the background", async () => {
    const [row] = await themedRow("classic", [
      [
        { type: "cwd", bg: "palette.accent" },
        { type: "model", bg: "yellow" },
      ],
    ]);
    // cwd: palette.accent (bg 44) becomes blue text; its slot (fg 33) becomes a yellow background.
    const cwd = labelCell(row!, "agent-statusbar");
    expect(cwd).toMatchObject({ fg: "\x1b[34m", bg: "\x1b[43m" });
    // model: named yellow becomes the text; its slot (fg 34) becomes a blue background.
    const model = labelCell(row!, "Model");
    expect(model).toMatchObject({ fg: "\x1b[33m", bg: "\x1b[44m" });
    expect(capsIn(row!)).toEqual([
      { glyph: HARD, fg: "\x1b[33m", bg: "\x1b[44m" },
      { glyph: HARD, fg: "\x1b[34m", bg: "" },
    ]);
  });

  test("opens a reverse or bridge run with a cap filled from a slot colour", async () => {
    const [reverse, bridge] = await themedRow("classic", [
      [{ type: "spacer", flex: true }, { type: "cwd" }, { type: "model", bg: "red" }],
      [
        { type: "spacer", flex: true },
        { type: "cwd" },
        { type: "model", bg: "red" },
        { type: "spacer", flex: true },
        { type: "git", bg: "green" },
      ],
    ]);
    for (const row of [reverse!, bridge!]) {
      expect(labelCell(row, "agent-statusbar").bg).toBe("\x1b[43m");
      expect(capsIn(row)[0]).toEqual({ glyph: CLOSING_HARD, fg: "\x1b[33m", bg: "" });
      for (const emitted of capsIn(row)) {
        expect(emitted.fg).not.toBe("");
      }
    }
    // The bridge run is cwd + model; it closes in model's slot colour on the default background.
    expect(capsIn(bridge!).slice(0, 3)).toEqual([
      { glyph: CLOSING_HARD, fg: "\x1b[33m", bg: "" },
      { glyph: HARD, fg: "\x1b[33m", bg: "\x1b[44m" },
      { glyph: HARD, fg: "\x1b[34m", bg: "" },
    ]);
  });

  test("paints minimal-mono's accent slot as a bright white background", async () => {
    const [row] = await themedRow("minimal-mono", [
      [{ type: "model" }, { type: "cwd", bg: "red" }],
    ]);
    // model_badge is minimal-mono's accent, bright white, not bold: it is a colour, so it
    // inverts onto the background like every other slot, and no attribute comes with it.
    expect(labelCell(row!, "Model")).toMatchObject({ fg: "", bg: "\x1b[107m", bold: false });
    expect(labelCell(row!, "agent-statusbar")).toMatchObject({ fg: "\x1b[31m", bg: "\x1b[47m" });
    expect(capsIn(row!)).toEqual([
      { glyph: HARD, fg: "\x1b[97m", bg: "\x1b[47m" },
      { glyph: HARD, fg: "\x1b[37m", bg: "" },
    ]);
  });

  test("keeps an ANSI-16 palette background with invert_bg = false", async () => {
    // With nothing inverted, the accent background (44) and the slot foreground (33) stay on their
    // own channels.
    const [row] = await themedRow(
      "classic",
      [
        [
          { type: "cwd", bg: "palette.accent" },
          { type: "model", bg: "yellow" },
        ],
      ],
      false,
    );
    expect(labelCell(row!, "agent-statusbar")).toMatchObject({ fg: "\x1b[33m", bg: "\x1b[44m" });
    expect(labelCell(row!, "Model")).toMatchObject({ fg: "\x1b[34m", bg: "\x1b[43m" });
    expect(capsIn(row!)).toEqual([
      { glyph: HARD, fg: "\x1b[34m", bg: "\x1b[43m" },
      { glyph: HARD, fg: "\x1b[33m", bg: "" },
    ]);
  });

  // A widget with a constant colour declares it as its `color`, so the colour is in its base and
  // inverts with it, with no `fg` authored.

  test.each([
    ["host_info", "mock-host"],
    ["system_load", "ld:0.00"],
  ])("inverts %s's declared colour onto its background", async (type, label) => {
    const [row] = await themedRow("classic", [[{ type }, { type: "model", bg: "blue" }]]);
    // `detail` (90) moves to the background (100); the foreground is the terminal's own.
    expect(labelCell(row!, label)).toMatchObject({ fg: "", bg: "\x1b[100m" });
    expect(capsIn(row!)).toEqual([
      { glyph: HARD, fg: "\x1b[90m", bg: "\x1b[44m" },
      { glyph: HARD, fg: "\x1b[34m", bg: "" },
    ]);
  });

  test("strokes the divider between two same-background segments in host_info's colour", async () => {
    const [row] = await themedRow(
      "classic",
      [
        [
          { type: "host_info", bg: "blue" },
          { type: "model", bg: "blue" },
        ],
      ],
      false,
    );
    expect(labelCell(row!, "mock-host")).toMatchObject({ fg: "\x1b[90m", bg: "\x1b[44m" });
    expect(capsIn(row!)).toEqual([
      { glyph: SOFT, fg: "\x1b[90m", bg: "\x1b[44m" },
      { glyph: HARD, fg: "\x1b[34m", bg: "" },
    ]);
  });
});

describe("the shipped powerline preset", () => {
  // The preset never puts a painted segment beside an unpainted one in a run, so the
  // unpainted-side rule never fires there: no cap may be drawn in the default foreground.
  // Row 1 paints every widget. Row 2 is painted only where the theme's `surface` is; the default
  // theme leaves it unpainted, so its segments are joined by plain spaces and draw no cap between
  // them.
  for (const theme of [undefined, "catppuccin-mocha"]) {
    test(`never draws a cap with an empty foreground (${theme ?? "default theme"})`, async () => {
      const config = await resolvedConfig({
        layout: { preset: "powerline" },
        color: true,
        ...(theme ? { theme: { name: theme } } : {}),
      });
      const context = ctxFor(config);
      context.snapshot = {
        ...context.snapshot,
        stateLabel: "Idle",
        usage: [{ label: "5h", usedPercent: 15 }],
        taskCount: 3,
      };

      for (const width of [60, 120]) {
        const rendered = hudLines(config.lines, context, width, config.separator ?? "");
        expect(rendered).not.toMatch(/\x1b\[39m[\u{E0B0}-\u{E0BF}]/u);
        // Hard caps are filled from a painted background. A soft cap strokes in its segment's own
        // foreground, which the second row's widgets leave at the terminal default.
        const hard = capsIn(rendered).filter(({ glyph }) => HARD_GLYPHS.has(glyph));
        expect(hard.length).toBeGreaterThan(0);
        for (const emitted of hard) {
          expect(emitted.fg).not.toBe("");
        }
      }
    });
  }
});

describe("preview widths", () => {
  test("keeps every powerline row inside the terminal width", async () => {
    const config = await resolvedConfig({ layout: { preset: "powerline" }, color: true });
    for (const width of [60, 80, 120]) {
      const rendered = hudLines(config.lines, ctxFor(config), width, config.separator ?? "");
      for (const line of rendered.split("\n")) {
        expect(strip(line).length).toBeLessThanOrEqual(width);
      }
    }
  });
});
