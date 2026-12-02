/**
 * Colour values and literal/named spelling parsing.
 *
 * A `Color` is a pure value with no channel and no ANSI bytes: the StyledText serializer
 * (`src/text/styled.ts`) is the one place a colour and a channel become SGR. This module is a leaf
 * under `src/text/` and knows nothing about themes or configuration tokens; `palette.<token>` and
 * `theme.<slot>` classification lives in `src/config/colorTokens.ts`.
 */

/**
 * A colour as a value: none, one of the sixteen ANSI colours (the bright eight are 8-15), a
 * 256-colour index, or an RGB triple.
 *
 * `none` is "the terminal's own colour": what an empty, unknown or out-of-range spelling parses
 * to, and what an unpainted palette token such as Classic's `surface` holds.
 */
export type Color =
  | { readonly kind: "none" }
  | { readonly kind: "ansi16"; readonly index: number }
  | { readonly kind: "ansi256"; readonly index: number }
  | { readonly kind: "rgb"; readonly r: number; readonly g: number; readonly b: number };

/** The colour that paints nothing. */
export const NO_COLOR: Color = Object.freeze({ kind: "none" });

/** One of the sixteen ANSI colours: 0-7 the standard eight, 8-15 their bright forms. */
export function ansi16(index: number): Color {
  return Object.freeze({ kind: "ansi16", index });
}

/** An entry of the 256-colour palette. */
export function ansi256(index: number): Color {
  return Object.freeze({ kind: "ansi256", index });
}

/** A 24-bit RGB colour value. */
export function rgbColor(r: number, g: number, b: number): Color {
  return Object.freeze({ kind: "rgb", r, g, b });
}

/** Whether `color` paints anything, that is, whether it is not `none`. */
export function paints(color: Color | undefined): color is Color {
  return color !== undefined && color.kind !== "none";
}

/** Whether two colours are the same colour. Compares values, never bytes. */
export function sameColor(a: Color, b: Color): boolean {
  if (a === b) {
    return true;
  }
  switch (a.kind) {
    case "none":
      return b.kind === "none";
    case "ansi16":
    case "ansi256":
      return b.kind === a.kind && b.index === a.index;
    case "rgb":
      return b.kind === "rgb" && b.r === a.r && b.g === a.g && b.b === a.b;
  }
}

/** Colours by built-in name. */
interface NamedColorTable {
  readonly [name: string]: Color;
}

/**
 * The built-in colour names. The first eight are the standard ANSI colours and `gray` (with its
 * alias `muted`) is bright black; the last four are 256-colour entries, because ANSI-16 has no
 * orange, purple, amber or emerald.
 */
const NAMED_COLORS: NamedColorTable = {
  black: ansi16(0),
  red: ansi16(1),
  green: ansi16(2),
  yellow: ansi16(3),
  blue: ansi16(4),
  magenta: ansi16(5),
  cyan: ansi16(6),
  white: ansi16(7),
  gray: ansi16(8),
  muted: ansi16(8),
  orange: ansi256(208),
  purple: ansi256(141),
  amber: ansi256(214),
  emerald: ansi256(48),
};

const MAX_COLOR_CACHE_ENTRIES = 512;
const COLOR_CACHE = new Map<string, Color>();

/** The largest value an ANSI-256 index or an `rgb()` component may take. */
const MAX_COMPONENT = 255;

// Plain ASCII on purpose: `parseColor` runs in every render process, and a Unicode-set regex
// costs about 7 ms on its first use.
const HEX_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const RGB_PATTERN = /^rgb\s*\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i;
const ANSI256_PATTERN = /^(?:color\((\d{1,3})\)|ansi256:(\d{1,3})|(\d{1,3}))$/i;

/** A literal or built-in named colour spelling, independent of any theme or palette. */
export type LiteralColorClass =
  | {
      readonly kind: "literal";
      readonly model: "rgb";
      readonly r: number;
      readonly g: number;
      readonly b: number;
      readonly inRange: boolean;
    }
  | {
      readonly kind: "literal";
      readonly model: "ansi256";
      readonly code: number;
      readonly inRange: boolean;
    }
  | { readonly kind: "named"; readonly name: string }
  | { readonly kind: "unknown" };

const UNKNOWN_LITERAL: LiteralColorClass = { kind: "unknown" };

function inByte(value: number): boolean {
  return value <= MAX_COMPONENT;
}

function rgbLiteral(r: number, g: number, b: number): LiteralColorClass {
  return { kind: "literal", model: "rgb", r, g, b, inRange: inByte(r) && inByte(g) && inByte(b) };
}

/**
 * Classify a literal or built-in named colour spelling (`#rgb`, `#rrggbb`, `rgb(r,g,b)`,
 * `color(n)` / `ansi256:n` / `n`, or a built-in name such as `cyan` or `muted`).
 */
export function classifyLiteralColor(raw: string): LiteralColorClass {
  const value = raw.trim();
  if (value === "") {
    return UNKNOWN_LITERAL;
  }

  if (HEX_PATTERN.test(value)) {
    if (value.length === 4) {
      const r = Number.parseInt(value.charAt(1), 16);
      const g = Number.parseInt(value.charAt(2), 16);
      const b = Number.parseInt(value.charAt(3), 16);
      return rgbLiteral(r * 17, g * 17, b * 17);
    }
    return rgbLiteral(
      Number.parseInt(value.slice(1, 3), 16),
      Number.parseInt(value.slice(3, 5), 16),
      Number.parseInt(value.slice(5, 7), 16),
    );
  }

  const rgbMatch = value.match(RGB_PATTERN);
  if (rgbMatch) {
    return rgbLiteral(
      Number.parseInt(rgbMatch[1] ?? "0", 10),
      Number.parseInt(rgbMatch[2] ?? "0", 10),
      Number.parseInt(rgbMatch[3] ?? "0", 10),
    );
  }

  // ANSI 256, under all three spellings: `color(N)`, `ansi256:N`, and a bare `N`. They share one
  // arm because they name the same palette entry.
  const ansiMatch = value.match(ANSI256_PATTERN);
  if (ansiMatch) {
    const code = Number.parseInt(ansiMatch[1] ?? ansiMatch[2] ?? ansiMatch[3] ?? "0", 10);
    return { kind: "literal", model: "ansi256", code, inRange: inByte(code) };
  }

  const lower = value.toLowerCase();
  if (Object.hasOwn(NAMED_COLORS, lower)) {
    return { kind: "named", name: lower };
  }

  return UNKNOWN_LITERAL;
}

/**
 * The colour an authored literal or built-in name parses to, or `none` when it names none.
 *
 * Out-of-range literals (`ansi256:999`, `rgb(300,0,0)`) and theme/palette references parse to
 * `none` here: references are resolved against the active theme in `src/config/colorTokens.ts`.
 */
export function parseColor(input?: string): Color {
  if (!input) {
    return NO_COLOR;
  }
  const trimmed = input.trim();
  if (trimmed === "") {
    return NO_COLOR;
  }

  const cached = COLOR_CACHE.get(trimmed);
  if (cached !== undefined) {
    return cached;
  }

  const result = colorOf(classifyLiteralColor(trimmed));
  if (COLOR_CACHE.size >= MAX_COLOR_CACHE_ENTRIES) {
    COLOR_CACHE.clear();
  }
  COLOR_CACHE.set(trimmed, result);
  return result;
}

function colorOf(color: LiteralColorClass): Color {
  switch (color.kind) {
    case "literal":
      if (!color.inRange) {
        return NO_COLOR;
      }
      return color.model === "rgb" ? rgbColor(color.r, color.g, color.b) : ansi256(color.code);
    case "named":
      return NAMED_COLORS[color.name] ?? NO_COLOR;
    default:
      return NO_COLOR;
  }
}
