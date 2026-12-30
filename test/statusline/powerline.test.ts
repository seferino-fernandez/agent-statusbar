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

  test("cuts a cell whose text alone does not fit", async () => {
    expect(strip(await loneCell(7))).toBe("ABCDEF…");
  });
});

describe("a stacked widget alone on its line", () => {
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

  // A widget with a constant colour declares it as its `color`, so the colour is in its base and
  // inverts with it, with no `fg` authored.
});
