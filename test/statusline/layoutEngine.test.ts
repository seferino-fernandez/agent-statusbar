/**
 * The compositor, tested as a compositor.
 *
 * `src/statusline/layout.ts` is generic over its render context and over the readings a vocabulary
 * may defer, so most of what it does can be stated without any real widget at all: a toy vocabulary
 * whose cells are a lookup table makes gap arithmetic, collapse, the marker budget and drop order
 * observable as bytes rather than inferred from what `git` happened to render. What the toy
 * cannot prove is that both lifecycles reach the same code, so the last two describes do that
 * directly: the same cells through both vocabularies, and the collector inversion through the real
 * provider lifecycle.
 */

import { tomlSource } from "../helpers/config";
import { describe, expect, test } from "bun:test";
import { strip, visibleLen } from "../../src/text/ansi";
import { parseColor } from "../../src/text/color";
import { defaultConfig } from "../../src/config/cascade";
import type { Config, WidgetDescriptor } from "../../src/config/types";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { COLLECTORS } from "../../src/providers/collectors";
import type { CollectorContext, CollectorTable } from "../../src/providers/collectors";
import { ProviderRegistry } from "../../src/providers/registry";
import { createReadingStore } from "../../src/readings/store";
import { composeLine, frameFor, planLines, renderLine } from "../../src/statusline/layout";
import type { Frame, TextCell, Vocabulary } from "../../src/statusline/layout";
import { renderAgentPanelRows } from "../../src/statusline/agentPanel";
import { raw, serialize, text } from "../../src/text/styled";
import type { StyledText } from "../../src/text/styled";
import { sgrOf } from "../helpers/ansi";
import { hudLine } from "../helpers/compose";
import { makeWidgetCtx, withoutIcons } from "../helpers/widgetContext";
import { seedFencedReading } from "../helpers/readings";
import { commandReading, resolveInvocation } from "../../src/widgets/commandRunner";
import { documentedPayload } from "../helpers/fixtures";

const RESET = "\x1b[0m";

/** What the toy vocabulary is rendered against: a table of texts, keyed by descriptor type. */
interface ToyContext {
  readonly cells: Readonly<Record<string, string>>;
  readonly rendered: Array<string>;
}

type MultilineCase = [
  label: string,
  row: ReadonlyArray<WidgetDescriptor>,
  width: number,
  cells: Readonly<Record<string, StyledText>>,
  expected: string,
];

/**
 * A vocabulary of made-up widgets.
 *
 * `Need` is left at its default, so this vocabulary has no `defer` and the compositor stages every
 * cell in one pass: the same shape the task row's `TASK_VOCABULARY` has, and for the same reason.
 */
const TOY: Vocabulary<ToyContext> = {
  priority: (descriptor) => descriptor.priority ?? 50,
  render: (descriptor, ctx) => {
    ctx.rendered.push(descriptor.type);
    const value = ctx.cells[descriptor.type] ?? "";
    return { text: value ? [text(value)] : [], base: {} };
  },
};

/** The same vocabulary, with one reading it cannot render two of its cells without. */
const TOY_DEFERRING: Vocabulary<ToyContext, "late"> = {
  ...TOY,
  defer: (descriptor) => (descriptor.type.startsWith("late") ? (["late"] as const) : []),
};

function plainConfig(over: Partial<Config> = {}): Config {
  return { ...withoutIcons(defaultConfig()), color: false, ...over };
}

function toy(cells: Readonly<Record<string, string>>): ToyContext {
  return { cells, rendered: [] };
}

function frame(width: number, separator = " | ", over: Partial<Config> = {}): Frame {
  return frameFor(plainConfig(over), width, { separator });
}

function cell(text: string, spacer = false): TextCell {
  return {
    kind: "text",
    descriptor: { type: text || "spacer" },
    priority: 50,
    spacer,
    text: text ? [{ kind: "text", text }] : [],
    base: {},
  };
}

const omitting = (over: Partial<Config> = {}): Frame =>
  frameFor(plainConfig(over), 3, { separator: " | ", overflow: "omit" });

const coloured = (width: number): Frame =>
  frameFor(plainConfig({ color: true }), width, { separator: " | " });

describe("the compositor, through a toy vocabulary", () => {
  test("shares a row's slack between its runs, leftmost gaps first", () => {
    const line = composeLine(
      [cell("AA"), cell("", true), cell("BB"), cell("", true), cell("CC")],
      frame(15),
    );

    // 15 columns, 6 of content, 9 to share over 2 gaps: 5 then 4.
    expect(line).toBe("AA     BB    CC");
    expect(visibleLen(line)).toBe(15);
  });

  test("paints nothing for a trailing spacer, which has nothing to push", () => {
    expect(composeLine([cell("AA"), cell("", true), cell("", true)], frame(40))).toBe("AA");
  });

  test("collapses flex alignment into one run when there is not a column per gap", () => {
    // Three runs, two gaps, and no slack at all: the partitions cannot all be non-empty, and a
    // partly-applied alignment would print separator fields with nothing in them.
    const line = composeLine(
      [cell("AAAA"), cell("", true), cell("BBBB"), cell("", true), cell("CCC")],
      frame(12, " | "),
    );

    expect(line).toBe("AAAA | BBBB | CCC");
  });

  test("charges the drop marker to the budget, so a degraded line still fits", () => {
    const row: Array<WidgetDescriptor> = [
      { type: "keep", priority: 90 },
      { type: "drop", priority: 10 },
    ];

    // 8 columns of content at width 12: the survivor and the marker both fit, and the marker says
    // something was lost. This half holds whether or not the marker is charged to the budget.
    const roomy = toy({ keep: "KEEPKEEP", drop: "DROPDROP" });
    expect(planLines([row], roomy, frame(12), TOY).finish(roomy)).toBe("KEEPKEEP …");

    // 11 columns at width 12 is the case that discriminates: it fits the full width and does not
    // fit the width less the marker. Charged, `keep` is cut to the 10 columns left beside the
    // marker; uncharged, this renders `KEEPKEEPKEE …` at 13 visible columns, one past a terminal
    // that has 12.
    const boundary = toy({ keep: "KEEPKEEPKEE", drop: "DROPDROP" });
    const line = planLines([row], boundary, frame(12), TOY).finish(boundary);

    expect(line).toBe("KEEPKEEPK… …");
    expect(visibleLen(line)).toBe(12);
  });

  test("drops the leftmost of equally unwanted cells first", () => {
    const row: Array<WidgetDescriptor> = [
      { type: "first", priority: 10 },
      { type: "second", priority: 10 },
      { type: "third", priority: 90 },
    ];
    const ctx = toy({ first: "AAAA", second: "BBBB", third: "CCCC" });

    expect(planLines([row], ctx, frame(14), TOY).finish(ctx)).toBe("BBBB | CCCC …");
  });

  test("cuts a line's only cell with an ellipsis and no marker, because nothing was dropped", () => {
    const row: Array<WidgetDescriptor> = [
      { type: "spacer", flex: true },
      { type: "wide", priority: 10 },
    ];
    const ctx = toy({ wide: "WIDEWIDEWIDE" });
    const line = planLines([row], ctx, frame(5), TOY).finish(ctx);

    // `WIDE` and the ellipsis fill the five columns; a drop marker would have needed two more.
    expect(line).toBe("WIDE…");
    expect(visibleLen(line)).toBe(5);
  });

  test("cuts the survivor to the whole frame and drops the marker in a 1- or 2-column frame", () => {
    const row: Array<WidgetDescriptor> = [
      { type: "keep", priority: 90 },
      { type: "drop", priority: 10 },
    ];
    const ctx = toy({ keep: "KEEP", drop: "DROP" });

    // The survivor cannot hold a column beside the marker, so the budget is the whole frame and the
    // cut's own ellipsis says something is missing. Charging the marker would cut `KEEP` to one
    // column and append ` …`: three columns in a frame of one or two.
    const one = planLines([row], ctx, frame(1), TOY).finish(ctx);
    expect(one).toBe("…");
    expect(visibleLen(one)).toBeLessThanOrEqual(1);

    const two = planLines([row], ctx, frame(2), TOY).finish(ctx);
    expect(two).toBe("K…");
    expect(visibleLen(two)).toBeLessThanOrEqual(2);

    // A 3-column frame is unchanged: the marker is charged, so the survivor is one column plus ` …`.
    expect(planLines([row], ctx, frame(3), TOY).finish(ctx)).toBe("… …");
  });

  test("appends no marker to a 1- or 2-column survivor that fits after a drop", () => {
    const row: Array<WidgetDescriptor> = [
      { type: "keep", priority: 90 },
      { type: "drop", priority: 10 },
    ];
    // `A` fits the frame on its own once `BB` is dropped. Measuring it against the width less the
    // marker and appending ` …` would make three columns in a frame of one or two.
    const ctx = toy({ keep: "A", drop: "BB" });

    expect(planLines([row], ctx, frame(1), TOY).finish(ctx)).toBe("A");
    expect(planLines([row], ctx, frame(2), TOY).finish(ctx)).toBe("A");
  });

  test("keeps the marker alone for a 1- or 2-column line that dropped every cell when asked to", () => {
    // A spacer beside a cell too wide for the frame: `omit` drops the cell, leaving only the spacer.
    // With marker-only lines kept, the line is the marker alone, in every frame.
    const row: Array<WidgetDescriptor> = [
      { type: "spacer", flex: true },
      { type: "wide", priority: 10 },
    ];
    for (const width of [1, 2]) {
      const ctx = toy({ wide: "WIDEWIDEWIDE" });
      const kept = frameFor(plainConfig({ layout: { drop_marker_only_rows: "never" } }), width, {
        separator: " | ",
        overflow: "omit",
      });
      expect(planLines([row], ctx, kept, TOY).finish(ctx)).toBe("…");
    }
  });

  test("drops a zero-width cell at staging, so a narrow line degrades as if it were not there", () => {
    // `blank` renders a zero-width, non-empty span (a zero-width space). `stageLine` drops a cell that
    // measures no columns, not only one whose spans are all the empty string, so the row is `wide`
    // alone: cut to the frame, rather than dropped behind a marker it never needed.
    const withBlank: Vocabulary<ToyContext> = {
      ...TOY,
      render: (descriptor, ctx) =>
        descriptor.type === "blank" ? { text: [text("​")], base: {} } : TOY.render(descriptor, ctx),
    };
    const row: Array<WidgetDescriptor> = [
      { type: "blank", priority: 90 },
      { type: "wide", priority: 10 },
    ];
    for (const [width, expected] of [
      [1, "…"],
      [2, "W…"],
    ] as const) {
      const ctx = toy({ wide: "WIDEWIDEWIDE" });
      const kept = frame(width, " | ", { layout: { drop_marker_only_rows: "never" } });
      expect(planLines([row], ctx, kept, withBlank).finish(ctx)).toBe(expected);
      expect(planLines([row.slice(1)], ctx, kept, TOY).finish(ctx)).toBe(expected);
    }
  });

  test('omits an `overflow: "omit"` line left holding only the marker, and keeps it when asked to', () => {
    const row: Array<WidgetDescriptor> = [{ type: "wide", priority: 10 }];
    const cells = { wide: "WIDEWIDEWIDE" };

    expect(omitting().overflow).toBe("omit");
    expect(frame(3).overflow).toBe("truncate");

    const omitted = toy(cells);
    expect(planLines([row], omitted, omitting(), TOY).finish(omitted)).toBe("");

    const kept = toy(cells);
    const never = omitting({ layout: { drop_marker_only_rows: "never" } });
    expect(planLines([row], kept, never, TOY).finish(kept)).toBe("…");
  });

  test("styles the cut ellipsis as the span the cut fell in", () => {
    /** The spans each toy widget draws, by widget type. */
    interface SpansByType {
      readonly [type: string]: StyledText;
    }
    const spans: SpansByType = {
      // The cut falls inside the red span: its kept prefix and the ellipsis are both red.
      inside: [text("AB", { fg: parseColor("green") }), text("CDEF", { fg: parseColor("red") })],
      // The cut falls on the boundary: the ellipsis continues the last span kept whole.
      boundary: [text("AB", { fg: parseColor("green") }), text("CDEF", { fg: parseColor("red") })],
      // A raw span's style is its own bytes, so the ellipsis after it is plain text, whether the
      // cut falls inside the raw span or on the boundary after it.
      rawInside: [raw("\x1b[35mRAWRAW")],
      rawBoundary: [raw(`\x1b[35mRAW${RESET}`), text("tail", { fg: parseColor("red") })],
    };
    const render = (type: string, width: number): string => {
      const vocabulary: Vocabulary<unknown> = {
        priority: () => 50,
        render: () => ({ text: spans[type]!, base: {} }),
      };
      return planLines([[{ type }]], {}, coloured(width), vocabulary).finish({});
    };

    expect(render("inside", 4)).toBe(
      serialize(
        [text("AB", { fg: parseColor("green") }), text("C…", { fg: parseColor("red") })],
        true,
      ),
    );
    expect(render("boundary", 3)).toBe(serialize([text("AB…", { fg: parseColor("green") })], true));
    // A cut raw span loses its escapes, as `truncateToWidth` always strips a cut, so no colour of
    // the user's is left open and none is copied.
    expect(render("rawInside", 4)).toBe("RAW…");
    expect(render("rawBoundary", 4)).toBe(`\x1b[35mRAW${RESET}…`);
    expect(visibleLen(render("rawBoundary", 4))).toBe(4);
  });

  test("cuts a wide-grapheme survivor between graphemes, never inside one", () => {
    const row: Array<WidgetDescriptor> = [{ type: "wide" }];
    const cjk = toy({ wide: "界界界" });
    const emoji = toy({ wide: "👩‍💻👩‍💻👩‍💻" });

    // Four columns, one for the ellipsis: a second two-column glyph would need five, so it goes
    // whole and the line is one column short rather than holding half a character.
    const cjkLine = planLines([row], cjk, frame(4), TOY).finish(cjk);
    expect(cjkLine).toBe("界…");
    expect(visibleLen(cjkLine)).toBe(3);

    const emojiLine = planLines([row], emoji, frame(4), TOY).finish(emoji);
    expect(emojiLine).toBe("👩‍💻…");
    expect(visibleLen(emojiLine)).toBe(3);
  });

  test("colours the marker from the frame, which resolves it once for the whole render", () => {
    const config = withoutIcons(defaultConfig());
    const coloured = frameFor(config, 12, { separator: " | " });
    const row: Array<WidgetDescriptor> = [
      { type: "keep", priority: 90 },
      { type: "drop", priority: 10 },
    ];
    const ctx = toy({ keep: "KEEPKEEP", drop: "DROPDROP" });

    expect(coloured.marker).toEqual([
      { kind: "text", text: "…", style: { fg: config.theme.muted } },
    ]);
    expect(planLines([row], ctx, coloured, TOY).finish(ctx)).toBe(
      `KEEPKEEP ${sgrOf(config.theme.muted)}…${RESET}`,
    );
  });

  /** The multiline degradation arm's fitting and truncation behavior. */
  const multilineCases: Array<MultilineCase> = [
    [
      "closes an already-fitting raw multiline value's colours at the end of its line",
      [{ type: "value" }],
      4,
      { value: [raw("\x1b[31mred\nblue")] },
      `\x1b[31mred${RESET}\nblue`,
    ],
    [
      "cuts every wide multiline piece with an ellipsis while retaining the short pieces",
      [{ type: "value" }],
      4,
      { value: [text("toolong\nok\nwider")] },
      "too…\nok\nwid…",
    ],
    [
      "keeps an empty piece as a blank line",
      [{ type: "value" }],
      8,
      { value: [text("above\n\nbelow")] },
      "above\n\nbelow",
    ],
    [
      "materialize collapses newlines when the line cannot expand",
      [{ type: "value" }, { type: "other" }],
      30,
      { value: [text("above\nbelow")], other: [text("other")] },
      "above | below | other",
    ],
  ];

  test.each(multilineCases)("%s", (_label, row, width, cells, expected) => {
    const vocabulary: Vocabulary<unknown> = {
      priority: () => 50,
      render: (descriptor) => ({ text: cells[descriptor.type] ?? [], base: {} }),
    };
    const context = {};

    expect(planLines([row], context, frame(width), vocabulary).finish(context)).toBe(expected);
  });
});

describe("per-line deferral", () => {
  const rows: Array<Array<WidgetDescriptor>> = [
    [{ type: "settled" }],
    [{ type: "late-one" }, { type: "settled" }],
  ];

  test("finishes a line with no deferred cell at plan time and never re-renders it", () => {
    const ctx = toy({ settled: "SETTLED", "late-one": "LATE" });
    const plan = planLines(rows, ctx, frame(40), TOY_DEFERRING);

    expect([...plan.needs]).toEqual(["late"]);
    // Both `settled` cells rendered during planning; the deferred cell did not.
    expect(ctx.rendered).toEqual(["settled", "settled"]);

    expect(plan.finish(ctx)).toBe("SETTLED\nLATE | SETTLED");
    // Finishing re-rendered only the line that was waiting, and only the cell that was waiting.
    expect(ctx.rendered).toEqual(["settled", "settled", "late-one"]);
  });

  test("keeps one-pass bytes when no line defers, which is what per-line finality must preserve", () => {
    const plain = toy({ settled: "SETTLED", "late-one": "LATE" });
    const onePass = planLines(rows, plain, frame(40), TOY).finish(plain);
    const staged = toy({ settled: "SETTLED", "late-one": "LATE" });

    expect(onePass).toBe("SETTLED\nLATE | SETTLED");
    expect(planLines(rows, staged, frame(40), TOY_DEFERRING).finish(staged)).toBe(onePass);
  });

  test("asks for nothing on behalf of a deferred cell that did not survive planning", () => {
    const ctx = toy({ settled: "SETTLED", "late-one": "LATE" });
    const plan = planLines(
      [
        [
          { type: "settled", priority: 90 },
          { type: "late-one", priority: 10 },
        ],
      ],
      ctx,
      frame(9),
      TOY_DEFERRING,
    );

    expect([...plan.needs]).toEqual([]);
    expect(plan.finish(ctx)).toBe("SETTLED …");
  });
});

async function commandLine(output: string): Promise<string> {
  const runtime = new MockPlatformRuntime();
  const now = new Date("2026-08-08T12:00:00.000Z");
  runtime.setNow(now);
  const command: WidgetDescriptor = { type: "command", command: "sgr", raw: true, interval: 10 };
  const invocation = resolveInvocation(command);
  if ("error" in invocation) {
    throw new Error(invocation.error);
  }
  const cwd = "/work";
  await seedFencedReading(
    runtime,
    createReadingStore(runtime, now),
    commandReading(),
    { shell: invocation.shell, cwd, intervalMs: 10_000 },
    output,
  );
  const ctx = makeWidgetCtx({ config: plainConfig(), runtime, now, cwd });
  const line: Array<WidgetDescriptor> = [
    { type: "text", template: "A" },
    command,
    { type: "text", template: "B" },
  ];
  return strip(hudLine(line, ctx, 80, " │ "));
}

const row = (late: string): Array<WidgetDescriptor> => [
  { type: "left" },
  { type: late },
  { type: "right" },
];

describe("a cell that measures no columns", () => {
  /** What a `raw = true` script prints when the value it wraps in colour is empty. */
  const SGR_ONLY = "\x1b[32m\x1b[0m";

  test("drops a raw command whose output is only SGR, so its neighbours share one separator", async () => {
    // Control: the same seeded command with visible output keeps its field, so the seed is read.
    expect(await commandLine(`\x1b[32mHELLO\x1b[0m`)).toBe("A │ HELLO │ B");
    expect(await commandLine(SGR_ONLY)).toBe("A │ B");
  });

  test("drops a deferred cell whose late render measures no columns", () => {
    const sgrLate: Vocabulary<ToyContext, "late"> = {
      ...TOY_DEFERRING,
      render: (descriptor, ctx) =>
        descriptor.type === "late-sgr"
          ? { text: [raw(SGR_ONLY)], base: {} }
          : TOY_DEFERRING.render(descriptor, ctx),
    };
    const ctx = toy({ left: "LEFT", right: "RIGHT", "late-one": "LATE" });

    expect(planLines([row("late-one")], ctx, frame(40), sgrLate).finish(ctx)).toBe(
      "LEFT | LATE | RIGHT",
    );
    const plan = planLines([row("late-sgr")], ctx, frame(40), sgrLate);
    expect([...plan.needs]).toEqual(["late"]);
    expect(plan.finish(ctx)).toBe("LEFT | RIGHT");
  });
});

/**
 * What Claude Code does to status-line stdout before drawing it, as read from the 2.1.286 binary.
 */
function claudeTrim(stdout: string): string {
  return stdout
    .trim()
    .split("\n")
    .flatMap((line) => line.trim() || [])
    .join("\n");
}

/** The column a visible token starts at, once escapes are gone. */
function columnOf(line: string, token: string): number {
  return strip(line).indexOf(token);
}

describe("a row's leading gap, through Claude's line trim", () => {
  /** The toy vocabulary with every cell painted, so colour mode has escapes to emit. */
  const PAINTED: Vocabulary<ToyContext> = {
    ...TOY,
    render: (descriptor, ctx) => {
      const value = ctx.cells[descriptor.type] ?? "";
      return { text: value ? [text(value, { fg: parseColor("green") })] : [], base: {} };
    },
  };

  const leadingSpacer: Array<WidgetDescriptor> = [
    { type: "spacer", flex: true },
    { type: "right" },
  ];

  test("keeps a leading spacer's padding with colour off", () => {
    const ctx = toy({ right: "RIGHT" });
    const line = planLines([leadingSpacer], ctx, frame(20), TOY).finish(ctx);

    expect(line).toBe(`${RESET}${" ".repeat(15)}RIGHT`);
    expect(claudeTrim(line)).toBe(line);
    expect(columnOf(claudeTrim(line), "RIGHT")).toBe(15);
  });

  test("keeps a leading spacer's padding with colour on", () => {
    const coloured = frameFor(withoutIcons(defaultConfig()), 20, { separator: " | " });
    const ctx = toy({ right: "RIGHT" });
    const line = planLines([leadingSpacer], ctx, coloured, PAINTED).finish(ctx);

    expect(coloured.color).toBe(true);
    expect(line).toStartWith(`${RESET}${" ".repeat(15)}\x1b[`);
    expect(claudeTrim(line)).toBe(line);
    expect(columnOf(claudeTrim(line), "RIGHT")).toBe(15);
  });

  test("keeps the gap left behind when degradation drops the row's first widget", () => {
    const row: Array<WidgetDescriptor> = [
      { type: "left", priority: 10 },
      { type: "spacer", flex: true },
      { type: "right", priority: 90 },
    ];
    const ctx = toy({ left: "LEFTLEFTLEFT", right: "RIGHT" });
    const line = planLines([row], ctx, frame(16), TOY).finish(ctx);

    // 16 columns less the 2-column marker: 9 of padding, then the 5-column survivor, then ` …`.
    expect(line).toBe(`${RESET}${" ".repeat(9)}RIGHT …`);
    expect(claudeTrim(line)).toBe(line);
    expect(columnOf(claudeTrim(line), "RIGHT")).toBe(9);
  });

  test("keeps the gap left by a first widget that rendered nothing", () => {
    // The `dense` preset's last row without `counters`: an empty first cell, then a spacer.
    const row: Array<WidgetDescriptor> = [
      { type: "absent" },
      { type: "spacer", flex: true },
      { type: "right" },
    ];
    const ctx = toy({ right: "RIGHT" });
    const line = planLines([row], ctx, frame(20), TOY).finish(ctx);

    expect(claudeTrim(line)).toBe(line);
    expect(columnOf(claudeTrim(line), "RIGHT")).toBe(15);
  });

  test("leaves a row that starts with content byte-identical, in both colour modes", () => {
    const row: Array<WidgetDescriptor> = [
      { type: "left" },
      { type: "spacer", flex: true },
      { type: "right" },
    ];
    const plainCtx = toy({ left: "LEFT", right: "RIGHT" });
    const plain = planLines([row], plainCtx, frame(20), TOY).finish(plainCtx);

    expect(plain).toBe(`LEFT${" ".repeat(11)}RIGHT`);
    expect(claudeTrim(plain)).toBe(plain);
    expect(columnOf(claudeTrim(plain), "RIGHT")).toBe(15);

    const coloured = frameFor(withoutIcons(defaultConfig()), 20, { separator: " | " });
    const colouredCtx = toy({ left: "LEFT", right: "RIGHT" });
    const painted = planLines([row], colouredCtx, coloured, PAINTED).finish(colouredCtx);

    expect(painted).not.toStartWith(RESET);
    expect(painted).toStartWith("\x1b[");
    expect(claudeTrim(painted)).toBe(painted);
    expect(columnOf(claudeTrim(painted), "RIGHT")).toBe(15);
  });

  test("guards every row of a multi-row render independently", () => {
    const ctx = toy({ left: "LEFT", right: "RIGHT" });
    const output = planLines([[{ type: "left" }], leadingSpacer], ctx, frame(20), TOY).finish(ctx);

    expect(output).toBe(`LEFT\n${RESET}${" ".repeat(15)}RIGHT`);
    expect(claudeTrim(output)).toBe(output);
  });
});

describe("one compositor, two vocabularies", () => {
  /**
   * The same cells, composed through both lifecycles.
   *
   * `identity` and `description` are the task vocabulary's text-carrying widgets; `text`
   * is the HUD's. Given the same texts, the same explicit priorities and the same colour, the two
   * rows differ in nothing the compositor reads, so a difference in the bytes would mean a second
   * compositor.
   */
  const ALPHA = "alpha";
  const BETA = "beta-beta-beta";

  const hudRow: Array<WidgetDescriptor> = [
    { type: "text", template: ALPHA, fg: "green", priority: 90 },
    { type: "separator", text: "|", fg: "green" },
    { type: "spacer", flex: true },
    { type: "text", template: BETA, fg: "green", priority: 10 },
  ];
  const taskRow: Array<WidgetDescriptor> = [
    { type: "identity", fg: "green", priority: 90 },
    { type: "separator", text: "|", fg: "green" },
    { type: "spacer", flex: true },
    { type: "description", fg: "green", priority: 10 },
  ];

  const now = new Date("2026-08-12T12:00:30.000Z");

  function taskBytes(width: number): string {
    const output = renderAgentPanelRows(
      JSON.stringify({ columns: width, tasks: [{ id: "t", name: ALPHA, description: BETA }] }),
      { ...withoutIcons(defaultConfig()), agentPanel: { line: taskRow } },
      now,
    );
    return output === "" ? "" : (JSON.parse(output) as { content: string }).content;
  }

  function hudBytes(width: number): string {
    const context = makeWidgetCtx({
      snapshot: {},
      config: withoutIcons(defaultConfig()),
      readings: {},
      cwd: "/work",
      now,
    });
    return hudLine(hudRow, context, width, " │ ");
  }

  const GREEN = "\x1b[32m";
  const FG_RESET = "\x1b[39m";
  const lead = `${GREEN}${ALPHA}${FG_RESET} │ ${GREEN}|${FG_RESET}`;

  // Wide enough for both, and tight enough to drop. Narrower than the survivor, the two rows part
  // by design, on the frame's `overflow` alone.
  for (const [width, expected] of [
    // The flex spacer takes the 37 spare columns.
    [60, `${lead}${" ".repeat(37)}${GREEN}${BETA}${RESET}`],
    // No spare columns: the spacer is one space.
    [24, `${lead} ${GREEN}${BETA}${RESET}`],
    // `beta` is dropped for the muted marker.
    [18, `${lead} ${sgrOf(defaultConfig().theme.muted)}…${RESET}`],
  ] as const) {
    test(`renders byte-identical HUD and task rows at ${width} columns`, () => {
      expect({ hud: hudBytes(width), task: taskBytes(width) }).toEqual({
        hud: expected,
        task: expected,
      });
    });
  }
});

/**
 * Every collector, wrapped in a counter.
 *
 * A length assertion cannot see this: the registry's collect is fail-soft, so a reading that
 * throws leaves a line the same length as one that was never asked for. Counting the calls is the
 * only thing that distinguishes "planned conservatively and then collected" from "collected
 * everything and then planned".
 */
function countingCollectors(log: Array<string>): CollectorTable {
  const wrap = <K extends keyof CollectorTable>(need: K): CollectorTable[K] => ({
    ...COLLECTORS[need],
    collect: (context: CollectorContext) => {
      log.push(need);
      return COLLECTORS[need].collect(context);
    },
  });
  return {
    activity: wrap("activity"),
    session: wrap("session"),
    sessionMeta: wrap("sessionMeta"),
    workspace: wrap("workspace"),
    gitBranch: wrap("gitBranch"),
    gitStatus: wrap("gitStatus"),
    account: wrap("account"),
  };
}

async function collectorsFor(lines: string, width: number): Promise<Array<string>> {
  const log: Array<string> = [];
  const runtime = new MockPlatformRuntime({
    env: { AGENT_STATUSBAR_CACHE_DIR: "/inversion-cache" },
  });
  await new ProviderRegistry({ runtime, collectors: countingCollectors(log) }).render({
    input: JSON.stringify({
      cwd: "/work",
      workspace: { current_dir: "/work", project_dir: "/work" },
      model: { display_name: "Gemini" },
      context_window: { used_percentage: 1 },
      terminal_width: width,
    }),
    agent: "antigravity",
    configSource: tomlSource(`[layout]\nlines = ${lines}\n`, "/config.toml"),
  });
  return log;
}

describe("the collector inversion, through the real lifecycle", () => {
  test("takes each reading at most once, however many widgets ask for it", async () => {
    const log = await collectorsFor(
      `[[{ type = "git", stats = "both" }, { type = "git" }, { type = "cwd" }]]`,
      120,
    );

    expect(log).toContain("gitBranch");
    expect(log).toContain("gitStatus");
    // No name twice: the registry iterates a set of needs, and the deferred pass writes into the
    // same readings rather than re-running what the eager pass already took.
    expect(log).toEqual([...new Set(log)]);
  });

  test("never collects the deferred reading for a widget conservative planning dropped", async () => {
    const log = await collectorsFor(
      `[[{ type = "text", template = "XXXXXXXXXXXXXXXXXXXX", priority = 100 }, { type = "git", stats = "both", priority = 1 }]]`,
      12,
    );

    expect(log).not.toContain("gitStatus");
    expect(log).toEqual([...new Set(log)]);
  });
});

async function firstLine(
  agent: "claude" | "antigravity",
  input: Record<string, unknown>,
  env: Record<string, string> = {},
): Promise<string> {
  const runtime = new MockPlatformRuntime({
    env: { AGENT_STATUSBAR_CACHE_DIR: "/narrow-cache", NO_COLOR: "1", ...env },
  });
  const output = await new ProviderRegistry({ runtime }).render({
    agent,
    input: JSON.stringify(input),
  });
  return strip(output).split("\n")[0]!;
}

/**
 * Both rows drop cells before the survivor is cut, so each ends in the cut's own ellipsis and
 * then the drop marker; the marker alone would have been omitted, which is the bug.
 */
function expectCutAndMarked(line: string, width: number, label: string): void {
  expect(line, label).toEndWith("… …");
  expect(line.trim().length, label).toBeGreaterThan("… …".length);
  expect(visibleLen(line), label).toBeLessThanOrEqual(width);
}

describe("the default HUD on a narrow terminal, through the real provider path", () => {
  /**
   * The documented payloads, rendered with no configuration at all.
   *
   * At these widths the default HUD's identity row has nothing narrow enough to keep. Dropping
   * every cell and omitting the marker-only row would blank the whole HUD on Antigravity at 19
   * columns and below and on Claude at 14 and below, so the highest-priority cell is cut with an
   * ellipsis instead and the first row always says something.
   */
  const antigravityPayload = documentedPayload("antigravity");
  const claudePayload = documentedPayload("claude");

  test("cuts Antigravity's first row instead of blanking it at 19 columns and below", async () => {
    for (const width of [10, 19]) {
      const line = await firstLine("antigravity", { ...antigravityPayload, terminal_width: width });
      expectCutAndMarked(line, width, `antigravity at ${width}`);
    }
  });

  test("cuts Claude's first row instead of blanking it at 14 columns and below", async () => {
    for (const width of [5, 14]) {
      // The width the row may draw, stated directly: `COLUMNS` would give up Claude Code's inset.
      const line = await firstLine("claude", claudePayload, {
        AGENT_STATUSBAR_COLUMNS: String(width),
      });
      expectCutAndMarked(line, width, `claude at ${width}`);
    }
  });
});

describe("renderLine parity with planLines for non-deferred vocabularies", () => {
  const entries = new Map<string, { text: string; priority: number }>([
    ["a", { text: "alpha", priority: 10 }],
    ["b", { text: "beta", priority: 5 }],
    ["c", { text: "gamma", priority: 1 }],
    ["multi", { text: "line-one\nline-two", priority: 10 }],
  ]);
  const vocab: Vocabulary<undefined, never> = {
    priority: (descriptor) => descriptor.priority ?? entries.get(descriptor.type)?.priority ?? 1,
    render: (descriptor) => ({
      text: [text(entries.get(descriptor.type)?.text ?? "")],
      base: {},
    }),
  };

  test("agrees byte-for-byte with planLines across spacers, drops, truncation, and newlines", () => {
    const config = withoutIcons(defaultConfig());
    const cases: Array<{ label: string; line: Array<WidgetDescriptor>; widths: Array<number> }> = [
      {
        label: "plain cells with flex spacer and degradation",
        line: [{ type: "a" }, { type: "spacer", flex: true }, { type: "b" }, { type: "c" }],
        widths: [30, 16, 12, 8, 4],
      },
      {
        label: "non-expanding multiline cell folds newlines to delimiter",
        line: [{ type: "multi" }, { type: "b" }],
        widths: [40, 20, 10],
      },
      {
        label: "sole expanding multiline cell splits across rows",
        line: [{ type: "spacer", flex: true }, { type: "multi" }],
        widths: [20, 8, 5],
      },
    ];

    for (const { label, line, widths } of cases) {
      for (const width of widths) {
        const frame = frameFor(config, width);
        const direct = renderLine(line, undefined, frame, vocab);
        const planned = planLines([line], undefined, frame, vocab).finish(undefined);
        expect(direct, `${label} @ ${width}`).toBe(planned);
      }
    }
  });
});
