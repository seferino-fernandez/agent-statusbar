/**
 * Authored colour classification and semantic token resolution for widget `fg` / `bg` / `detail_fg`
 * fields.
 *
 * A widget may name a colour in three ways:
 *
 *   - `palette.<token>`: one of the active theme's nine semantic tokens
 *   - `theme.<slot>`: one of the synthesized widget slots
 *   - anything else: hex, rgb(), ansi256 or a built-in name, parsed by `parseColor`
 *
 * Each token has exactly one spelling. A bare token name such as `accent` is not a
 * colour and renders unstyled; bare `muted` is the built-in grey, because it is a colour name.
 *
 * A reference resolves to the colour value the palette or theme holds, with no channel step: the
 * same value paints whichever field it lands in. The descriptor keeps the reference as authored,
 * and it is resolved where the descriptor's colour is read, against the merged palette and theme
 * of the render's `Config`. So `config show` prints what was written, and `parseColor`'s global
 * memo only ever sees spellings whose meaning does not depend on the active theme.
 */

import { classifyLiteralColor, NO_COLOR, parseColor } from "../text/color";
import type { Color, LiteralColorClass } from "../text/color";
import { PALETTE_TOKEN_NAMES, THEME_SLOT_NAMES } from "../themes/slots";
import type { PaletteToken, ThemeSlot } from "../themes/slots";
import type { SemanticPalette, Theme } from "../themes/types";

const PALETTE_TOKENS: ReadonlySet<string> = new Set(PALETTE_TOKEN_NAMES);
const THEME_SLOT_SET: ReadonlySet<string> = new Set(THEME_SLOT_NAMES);

const PALETTE_PREFIX = "palette.";
const THEME_PREFIX = "theme.";

/**
 * What an authored colour string is, as the one classifier sees it.
 *
 * - `literal`: `#rgb`, `#rrggbb`, `rgb(r, g, b)` (model `rgb`), or `color(n)`, `ansi256:n`, a
 *   bare `n` (model `ansi256`). `inRange` is false when any component exceeds 255.
 * - `named`: a built-in colour name such as `cyan` or `muted`.
 * - `palette`: `palette.<token>`, for one of the nine `PALETTE_TOKEN_NAMES`.
 * - `theme`: `theme.<slot>`, for one of the `THEME_SLOT_NAMES`.
 * - `unknown`: anything else, an escape sequence included; it renders unstyled.
 */
export type ColorClass =
  | LiteralColorClass
  | { readonly kind: "palette"; readonly token: PaletteToken }
  | { readonly kind: "theme"; readonly slot: ThemeSlot };

const UNKNOWN = { kind: "unknown" } as const;

type TokenReference =
  | { readonly kind: "palette"; readonly token: PaletteToken }
  | { readonly kind: "theme"; readonly slot: ThemeSlot }
  | { readonly kind: "unknown" };

/**
 * Recognises `palette.<token>` and `theme.<slot>` prefixes before running literal colour regexes.
 * Returns `undefined` when `trimmed` does not carry either prefix.
 */
function classifyTokenReference(trimmed: string): TokenReference | undefined {
  const first = trimmed.charCodeAt(0);
  if (first === 0x70 || first === 0x50) {
    const lower = trimmed.toLowerCase();
    if (lower.startsWith(PALETTE_PREFIX)) {
      const token = lower.slice(PALETTE_PREFIX.length);
      return PALETTE_TOKENS.has(token)
        ? { kind: "palette", token: token as PaletteToken }
        : UNKNOWN;
    }
  } else if (first === 0x74 || first === 0x54) {
    const lower = trimmed.toLowerCase();
    if (lower.startsWith(THEME_PREFIX)) {
      const slot = lower.slice(THEME_PREFIX.length);
      return THEME_SLOT_SET.has(slot) ? { kind: "theme", slot: slot as ThemeSlot } : UNKNOWN;
    }
  }
  return undefined;
}

/**
 * Classifies an authored colour string. Validation and token resolution both ask this, so what
 * warns and what renders cannot disagree.
 */
export function classifyColor(raw: string): ColorClass {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return UNKNOWN;
  }
  const ref = classifyTokenReference(trimmed);
  if (ref !== undefined) {
    return ref;
  }
  const literal = classifyLiteralColor(trimmed);
  return literal.kind !== "unknown" ? literal : UNKNOWN;
}

/** Whether a classified colour resolves to something: known, and in range if it is a literal. */
export function isValidColor(color: ColorClass): boolean {
  if (color.kind === "unknown") {
    return false;
  }
  return color.kind !== "literal" || color.inRange;
}

/** What a reference resolves against: the render's merged palette and synthesized theme. */
export interface ColorTokenSource {
  readonly palette?: SemanticPalette;
  readonly theme?: Theme;
}

/**
 * The colour one authored value names.
 *
 * A `palette.` or `theme.` reference is the value its token or slot holds; anything else is what
 * `parseColor` makes of it, which is `none` for an unknown spelling. A reference with nothing to
 * resolve against is `none` too.
 */
export function resolveColorToken(raw: string, source: ColorTokenSource): Color {
  return resolveClassifiedColor(raw, classifyColor(raw), source);
}

function resolveClassifiedColor(raw: string, color: ColorClass, source: ColorTokenSource): Color {
  if (color.kind === "palette") {
    return source.palette?.[color.token] ?? NO_COLOR;
  }
  if (color.kind === "theme") {
    return source.theme?.[color.slot] ?? NO_COLOR;
  }
  return parseColor(raw);
}

const UNSET_COLOR = Symbol("unset");

/** Resolutions already made against one palette and theme, by authored value. */
type ResolvedColors = Map<string, Color | typeof UNSET_COLOR>;

/**
 * Every descriptor colour resolved against a palette and theme pair, kept as long as the pair is
 * alive. A render resolves a field where it reads it (the base style, the cell's tone, the detail
 * tier), and two of those read the same `fg`, so without this each read would classify the same
 * spelling again. Keyed on the palette and theme objects rather than the `Config` carrying them, so
 * a copy of a config with the same theme shares the answers and one with another theme cannot see
 * them.
 */
const RESOLVED = new WeakMap<object, WeakMap<object, ResolvedColors>>();

/** Stands in for an absent palette or theme as a cache key. */
const NO_TABLE = {};

function resolvedColors(source: ColorTokenSource): ResolvedColors {
  const palette = source.palette ?? NO_TABLE;
  const theme = source.theme ?? NO_TABLE;
  let byTheme = RESOLVED.get(palette);
  if (byTheme === undefined) {
    byTheme = new WeakMap();
    RESOLVED.set(palette, byTheme);
  }
  let resolved = byTheme.get(theme);
  if (resolved === undefined) {
    resolved = new Map();
    byTheme.set(theme, resolved);
  }
  return resolved;
}

/**
 * The colour a descriptor's colour field says, or `undefined` when it says nothing.
 *
 * An absent field, an empty one, and a reference whose token or slot is unpainted (Classic's
 * `palette.text`) are the same instruction: the widget falls back to its own colour. Any other
 * value is authored, so it stands even when it paints nothing, as an unknown spelling does.
 *
 * Each distinct value is resolved once per palette and theme, so a render pays for a spelling the
 * first time a cell reads it and never again.
 */
export function descriptorColor(raw: unknown, source: ColorTokenSource): Color | undefined {
  if (typeof raw !== "string" || raw === "") {
    return undefined;
  }
  const resolved = resolvedColors(source);
  const hit = resolved.get(raw);
  if (hit !== undefined) {
    return hit === UNSET_COLOR ? undefined : hit;
  }
  const color = authoredColor(raw, source);
  resolved.set(raw, color ?? UNSET_COLOR);
  return color;
}

function authoredColor(raw: string, source: ColorTokenSource): Color | undefined {
  const trimmed = raw.trim();
  const ref = classifyTokenReference(trimmed);
  if (ref !== undefined) {
    if (ref.kind === "unknown") {
      return NO_COLOR;
    }
    const color =
      ref.kind === "palette"
        ? (source.palette?.[ref.token] ?? NO_COLOR)
        : (source.theme?.[ref.slot] ?? NO_COLOR);
    return color.kind === "none" ? undefined : color;
  }
  return parseColor(trimmed);
}
