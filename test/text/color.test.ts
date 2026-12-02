import { describe, expect, test } from "bun:test";
import { classifyColor, isValidColor } from "../../src/config/colorTokens";
import type { ColorClass } from "../../src/config/colorTokens";
import { parseColor } from "../../src/text/color";
import { sgrOf } from "../helpers/ansi";
import { validateRows } from "../helpers/config";

/**
 * Colour spellings pinned against the one classifier, against the SGR bytes the serializer writes
 * for its `parseColor` value on both channels, and against the validator.
 *
 * A spelling the validator accepts renders, and a spelling it warns about renders unstyled: an
 * out-of-range literal warns and emits no SGR on either channel.
 */
type Row = readonly [
  spelling: string,
  kind: ColorClass["kind"],
  valid: boolean,
  fg: string,
  bg: string,
];

const ESC = "\x1b";

const TABLE: ReadonlyArray<Row> = [
  // Hex.
  ["#f00", "literal", true, `${ESC}[38;2;255;0;0m`, `${ESC}[48;2;255;0;0m`],
  ["#ABC", "literal", true, `${ESC}[38;2;170;187;204m`, `${ESC}[48;2;170;187;204m`],
  ["#123456", "literal", true, `${ESC}[38;2;18;52;86m`, `${ESC}[48;2;18;52;86m`],
  ["#gggggg", "unknown", false, "", ""],
  ["#12345", "unknown", false, "", ""],
  // Malformed hex the validator always warned about must not partially parse into a colour.
  ["#1g2456", "unknown", false, "", ""],
  ["#12 456", "unknown", false, "", ""],
  ["#-12345", "unknown", false, "", ""],
  ["#+f+f+f", "unknown", false, "", ""],
  // rgb(), with and without the space before the parenthesis.
  ["rgb(1,2,3)", "literal", true, `${ESC}[38;2;1;2;3m`, `${ESC}[48;2;1;2;3m`],
  ["rgb (1,2,3)", "literal", true, `${ESC}[38;2;1;2;3m`, `${ESC}[48;2;1;2;3m`],
  ["RGB( 10 , 20 , 30 )", "literal", true, `${ESC}[38;2;10;20;30m`, `${ESC}[48;2;10;20;30m`],
  ["rgb(0, 0, 0)", "literal", true, `${ESC}[38;2;0;0;0m`, `${ESC}[48;2;0;0;0m`],
  ["rgb(255, 255, 255)", "literal", true, `${ESC}[38;2;255;255;255m`, `${ESC}[48;2;255;255;255m`],
  // Out of range is invalid, and is never clamped to rgb(255,0,0).
  ["rgb(300,0,0)", "literal", false, "", ""],
  ["rgb(0,256,0)", "literal", false, "", ""],
  ["rgb(0,0,999)", "literal", false, "", ""],
  ["rgb(1,2)", "unknown", false, "", ""],
  // ANSI 256 under its three spellings.
  ["color(0)", "literal", true, `${ESC}[38;5;0m`, `${ESC}[48;5;0m`],
  ["color(12)", "literal", true, `${ESC}[38;5;12m`, `${ESC}[48;5;12m`],
  ["COLOR(255)", "literal", true, `${ESC}[38;5;255m`, `${ESC}[48;5;255m`],
  ["color(256)", "literal", false, "", ""],
  ["ansi256:0", "literal", true, `${ESC}[38;5;0m`, `${ESC}[48;5;0m`],
  ["ansi256:255", "literal", true, `${ESC}[38;5;255m`, `${ESC}[48;5;255m`],
  ["ansi256:256", "literal", false, "", ""],
  ["42", "literal", true, `${ESC}[38;5;42m`, `${ESC}[48;5;42m`],
  ["255", "literal", true, `${ESC}[38;5;255m`, `${ESC}[48;5;255m`],
  ["256", "literal", false, "", ""],
  ["1234", "unknown", false, "", ""],
  // Built-in names, case-insensitive.
  ["black", "named", true, `${ESC}[30m`, `${ESC}[40m`],
  ["red", "named", true, `${ESC}[31m`, `${ESC}[41m`],
  ["green", "named", true, `${ESC}[32m`, `${ESC}[42m`],
  ["yellow", "named", true, `${ESC}[33m`, `${ESC}[43m`],
  ["blue", "named", true, `${ESC}[34m`, `${ESC}[44m`],
  ["magenta", "named", true, `${ESC}[35m`, `${ESC}[45m`],
  ["cyan", "named", true, `${ESC}[36m`, `${ESC}[46m`],
  ["white", "named", true, `${ESC}[37m`, `${ESC}[47m`],
  ["gray", "named", true, `${ESC}[90m`, `${ESC}[100m`],
  ["muted", "named", true, `${ESC}[90m`, `${ESC}[100m`],
  ["ORANGE", "named", true, `${ESC}[38;5;208m`, `${ESC}[48;5;208m`],
  ["purple", "named", true, `${ESC}[38;5;141m`, `${ESC}[48;5;141m`],
  ["amber", "named", true, `${ESC}[38;5;214m`, `${ESC}[48;5;214m`],
  ["emerald", "named", true, `${ESC}[38;5;48m`, `${ESC}[48;5;48m`],
  // A raw escape is not a colour: a colour is a value, and only the serializer writes
  // bytes. It is unknown, warns, and renders unstyled like any other unrecognised spelling.
  ["\x1b[31m", "unknown", false, "", ""],
  // Tokens are resolved to literals before render, so parseColor never paints the name itself.
  ["palette.accent", "palette", true, "", ""],
  ["Palette.Surface", "palette", true, "", ""],
  // A token has one spelling: a bare token name is not a colour and renders unstyled.
  // Bare `muted` above is the exception only because it is a built-in colour name.
  ["accent", "unknown", false, "", ""],
  ["palette.nope", "unknown", false, "", ""],
  ["palette.name", "unknown", false, "", ""],
  ["theme.model_badge", "theme", true, "", ""],
  ["theme.nonexistent", "unknown", false, "", ""],
  ["theme.icons", "unknown", false, "", ""],
  // Nothing at all.
  ["", "unknown", false, "", ""],
  ["nope", "unknown", false, "", ""],
];

/** The built-in names checked only for the bytes they render. */
const RENDER_ONLY: ReadonlySet<string> = new Set([
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "gray",
  "purple",
  "amber",
  "emerald",
]);

/** The spellings whose bytes are pinned on both channels. */
const RENDERED: ReadonlyArray<string> = [
  "#ABC",
  "#123456",
  "rgb(1,2,3)",
  "rgb(300,0,0)",
  "color(0)",
  "color(12)",
  "ansi256:255",
  "ansi256:256",
  "42",
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "gray",
  "muted",
  "ORANGE",
  "purple",
  "amber",
  "emerald",
  "\x1b[31m",
  "palette.accent",
  "theme.model_badge",
  "",
  "nope",
];

/** The spellings checked against the validator. */
const VALIDATED: ReadonlyArray<string> = [
  "#f00",
  "rgb(300,0,0)",
  "\x1b[31m",
  "palette.accent",
  "theme.model_badge",
  "",
  "nope",
];

const rowsOf = (spellings: ReadonlyArray<string>): ReadonlyArray<Row> =>
  TABLE.filter(([spelling]) => spellings.includes(spelling));

describe("the one colour classifier", () => {
  test.each(TABLE.filter(([spelling]) => !RENDER_ONLY.has(spelling)))(
    "%p classifies as %s (valid: %p)",
    (spelling, kind, valid) => {
      const color = classifyColor(spelling);
      expect(color.kind).toBe(kind);
      expect(isValidColor(color)).toBe(valid);
    },
  );

  test.each(rowsOf(RENDERED))(
    "%p renders the classifier's answer on both channels",
    (spelling, ...rest) => {
      const [, , fg, bg] = rest;
      expect(sgrOf(parseColor(spelling), "fg")).toBe(fg);
      expect(sgrOf(parseColor(spelling), "bg")).toBe(bg);
    },
  );

  test.each(rowsOf(VALIDATED))("%p warns exactly when it is invalid", (spelling, _kind, valid) => {
    for (const field of ["fg", "bg", "detail_fg"] as const) {
      const warnings = validateRows([[{ type: "model", [field]: spelling }]]).diagnostics.filter(
        (entry) => entry.code === "presentation.color.unknown",
      );
      expect(warnings).toHaveLength(valid ? 0 : 1);
    }
  });
});

// The parse cache is private and holds 512 spellings, so its bound shows only through identity:
// a cached spelling answers with the object it was first parsed to, and an evicted one is parsed
// to an equal colour in a new object. Twice the bound is enough misses to fill the cache from any
// starting size.
test("parseColor evicts a cached spelling after more distinct spellings than the cache holds", () => {
  const first = parseColor("rgb(1, 2, 3)");
  expect(parseColor("rgb(1, 2, 3)")).toBe(first);

  for (let index = 0; index < 1024; index += 1) {
    const r = index >> 8;
    const g = index & 255;
    expect(parseColor(`rgb( ${r} , ${g} , 77 )`)).toEqual({ kind: "rgb", r, g, b: 77 });
  }

  const reparsed = parseColor("rgb(1, 2, 3)");
  expect(reparsed).toEqual({ kind: "rgb", r: 1, g: 2, b: 3 });
  expect(reparsed).not.toBe(first);
  // The cache still serves the spelling it has just taken back in.
  expect(parseColor("rgb(1, 2, 3)")).toBe(reparsed);
});
