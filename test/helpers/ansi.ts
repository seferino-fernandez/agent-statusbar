/**
 * ANSI / SGR painting, OSC 8 hyperlink parsing, and colour-spelling helpers for presentation tests.
 */

import { parseColor } from "../../src/text/color";
import type { Color } from "../../src/text/color";
import { serialize, text } from "../../src/text/styled";
import type { StyledText, TextStyle } from "../../src/text/styled";
import type { SemanticPalette } from "../../src/themes";
import type { PaletteToken } from "../../src/themes/slots";

type ColorChannel = "fg" | "bg";

/** The SGR bytes `color` opens on `channel`, with text and closing reset removed. */
export function sgrOf(color: Color, channel: ColorChannel = "fg"): string {
  const painted = serialize([text("x", { [channel]: color })], true);
  const at = painted.indexOf("x");
  return at === -1 ? "" : painted.slice(0, at);
}

const STANDARD_NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];

function hexByte(value: number): string {
  return value.toString(16).padStart(2, "0");
}

/**
 * A documented spelling that parses back to `color`, for a test that restates a resolved theme in
 * the authored grammar. Throws for a bright ANSI colour other than grey, which has no spelling, so
 * a test cannot silently restate a theme as a different one.
 */
export function spellingOf(color: Color): string {
  switch (color.kind) {
    case "none":
      return "";
    case "ansi16":
      if (color.index < 8) {
        return STANDARD_NAMES[color.index]!;
      }
      if (color.index === 8) {
        return "gray";
      }
      throw new Error(`bright ANSI colour ${color.index} has no authored spelling`);
    case "ansi256":
      return `ansi256:${color.index}`;
    case "rgb":
      return `#${hexByte(color.r)}${hexByte(color.g)}${hexByte(color.b)}`;
  }
}

/** Whether {@link spellingOf} can spell `color`. */
export function hasSpelling(color: Color): boolean {
  return color.kind !== "ansi16" || color.index <= 8;
}

/** Every colour in a table as its spelling, other entries untouched. */
export function spelledColors(table: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(table).map(([key, value]) => [key, isColor(value) ? spellingOf(value) : value]),
  );
}

export function isColor(value: unknown): value is Color {
  return typeof value === "object" && value !== null && "kind" in value;
}

/**
 * A palette written as spellings, parsed into colour values, so a test can state one the way an
 * author would. Tokens it leaves out stay absent, for tests about partial palettes.
 */
export function parsedPalette(
  spellings: { readonly name: string } & Readonly<Partial<Record<PaletteToken, string>>>,
): SemanticPalette {
  const { name, ...tokens } = spellings;
  return { name, ...parsedSlots(tokens) } as unknown as SemanticPalette;
}

/** Slot (or token) overrides written as spellings, parsed into colour values. */
export function parsedSlots(spellings: Readonly<Record<string, string>>): Record<string, Color> {
  return Object.fromEntries(
    Object.entries(spellings).map(([key, value]) => [key, parseColor(value)]),
  );
}

interface PaintStyle {
  fg: string;
  bg: string;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
}

function defaultStyle(): PaintStyle {
  return { fg: "", bg: "", bold: false, dim: false, italic: false, underline: false };
}

const ATTRIBUTES = new Map<number, (style: PaintStyle) => void>([
  [0, (style) => Object.assign(style, defaultStyle())],
  [1, (style) => (style.bold = true)],
  [2, (style) => (style.dim = true)],
  [3, (style) => (style.italic = true)],
  [4, (style) => (style.underline = true)],
  [
    22,
    (style) => {
      style.bold = false;
      style.dim = false;
    },
  ],
  [23, (style) => (style.italic = false)],
  [24, (style) => (style.underline = false)],
  [39, (style) => (style.fg = "")],
  [49, (style) => (style.bg = "")],
]);

function applySgr(parameters: string, style: PaintStyle): void {
  const values =
    parameters === ""
      ? [0]
      : parameters.split(";").map((value) => (value === "" ? 0 : Number(value)));
  for (let index = 0; index < values.length; index += 1) {
    index += applySgrValue(values, index, style);
  }
}

function applySgrValue(values: ReadonlyArray<number>, index: number, style: PaintStyle): number {
  const value = values[index]!;
  const attribute = ATTRIBUTES.get(value);
  if (attribute !== undefined) {
    attribute(style);
    return 0;
  }
  const channel = basicColorChannel(value);
  if (channel !== undefined) {
    style[channel] = `\x1b[${value}m`;
    return 0;
  }
  return applyExtendedColor(value, values, index, style);
}

function within(value: number, low: number, high: number): boolean {
  return value >= low && value <= high;
}

function basicColorChannel(value: number): "fg" | "bg" | undefined {
  if (within(value, 30, 37) || within(value, 90, 97)) {
    return "fg";
  }
  if (within(value, 40, 47) || within(value, 100, 107)) {
    return "bg";
  }
  return undefined;
}

function applyExtendedColor(
  value: number,
  values: ReadonlyArray<number>,
  index: number,
  style: PaintStyle,
): number {
  if (value !== 38 && value !== 48) {
    return 0;
  }
  const parameters = extendedParameters(values, index + 1);
  if (parameters === undefined) {
    return 0;
  }
  style[value === 38 ? "fg" : "bg"] = `\x1b[${value};${parameters.join(";")}m`;
  return parameters.length;
}

function extendedParameters(
  values: ReadonlyArray<number>,
  start: number,
): Array<number> | undefined {
  const mode = values[start];
  const count = mode === 5 ? 1 : mode === 2 ? 3 : 0;
  if (count === 0) {
    return undefined;
  }
  const operands = values.slice(start + 1, start + 1 + count);
  if (operands.length < count || !operands.every((operand) => Number.isFinite(operand))) {
    return undefined;
  }
  return [mode!, ...operands];
}

export interface Cell {
  readonly ch: string;
  readonly fg: string;
  readonly bg: string;
  readonly bold: boolean;
  readonly dim: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
}

/** Decodes ANSI into the cells a terminal would paint, ignoring non-SGR control sequences. */
export function paint(ansi: string): Array<Cell> {
  const cells: Array<Cell> = [];
  const style = defaultStyle();
  for (let index = 0; index < ansi.length;) {
    if (ansi[index] === "\x1b") {
      index = skipEscape(ansi, index, style);
      continue;
    }
    const [ch] = Array.from(ansi.slice(index));
    if (ch === undefined) {
      break;
    }
    cells.push({ ch, ...style });
    index += ch.length;
  }
  return cells;
}

function skipEscape(ansi: string, index: number, style: PaintStyle): number {
  const introducer = ansi[index + 1];
  if (introducer === "[") {
    return skipCsi(ansi, index, style);
  }
  if (introducer === "]") {
    return skipOsc(ansi, index);
  }
  return index + 2;
}

const CSI_FINAL = /[@-~]/;

function skipCsi(ansi: string, index: number, style: PaintStyle): number {
  const start = index + 2;
  const length = ansi.slice(start).search(CSI_FINAL);
  if (length === -1) {
    return ansi.length;
  }
  const end = start + length;
  if (ansi[end] === "m") {
    applySgr(ansi.slice(start, end), style);
  }
  return end + 1;
}

const OSC_END = /\x07|\x1b\\/;

function skipOsc(ansi: string, index: number): number {
  const start = index + 2;
  const end = OSC_END.exec(ansi.slice(start));
  return end === null ? ansi.length : start + end.index + end[0].length;
}

export function plain(spans: StyledText): string {
  return spans.map((span) => span.text).join("");
}

export function spanStyles(spans: StyledText): Array<TextStyle | undefined> {
  return spans.map((span) => (span.kind === "raw" ? undefined : span.style));
}

const WHOLE_ESCAPE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)\x1b\\/g;

/**
 * The OSC 8 link targets `ansi` opens, in order, or `null` when its links are not well formed: a
 * link opened inside another, a close with nothing open, a link still open at the end, or an ESC
 * that does not begin a whole sequence.
 */
export function linkTargets(ansi: string): Array<string> | null {
  const targets: Array<string> = [];
  let open = false;
  let covered = 0;
  for (const match of ansi.matchAll(WHOLE_ESCAPE)) {
    if (ansi.slice(covered, match.index).includes("\x1b")) {
      return null;
    }
    covered = match.index + match[0].length;
    const target = match[1];
    if (target === undefined) {
      continue;
    }
    // A close (`""`) needs a link open and an open needs none; either one flips `open`.
    if ((target !== "") === open) {
      return null;
    }
    open = !open;
    if (open) {
      targets.push(target);
    }
  }
  if (ansi.slice(covered).includes("\x1b")) {
    return null;
  }
  return open ? null : targets;
}
