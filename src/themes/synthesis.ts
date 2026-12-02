import { NO_COLOR, parseColor } from "../text/color";
import type { Color } from "../text/color";
import { resolveIconSet } from "./icons";
import { THEME_SLOTS, THEME_SLOT_NAMES } from "./slots";
import type { PaletteToken, ThemeSlot } from "./slots";
import type { IconPackName, SemanticPalette, Theme, ThemeIcons, ThemeResolution } from "./types";

/**
 * Synthesizes a complete Theme object from a nine-token SemanticPalette, applying the canonical
 * slot mappings and optional slot/icon overrides. Every slot is a colour value: the token's own, or
 * the override's.
 *
 * Walks {@link THEME_SLOT_NAMES} rather than restating the slot list: the slot's palette default
 * lives beside the slot's name in `src/themes/slots.ts`, so this function only has to say *how*
 * a slot is resolved, never *which* slots exist.
 */
export function synthesizeTheme(
  palette: SemanticPalette,
  overrides?: Partial<Record<ThemeSlot, Color>>,
  icons?: IconPackName | (string & {}) | Partial<ThemeIcons> | ThemeIcons,
): Theme {
  const theme = { icons: resolveIconSet(icons) } as Theme;
  for (const slot of THEME_SLOT_NAMES) {
    // A token a partial palette leaves out is unpainted, as an empty one is.
    (theme as Record<ThemeSlot, Color>)[slot] =
      overrides?.[slot] ?? palette[THEME_SLOTS[slot]] ?? NO_COLOR;
  }
  return theme;
}

/**
 * What an authored configuration says about its theme on top of the theme its `name` selects,
 * every value a string as written. {@link overrideTheme} parses each colour into a value. The
 * cascade merges these key by key across layers before {@link overrideTheme} sees them.
 */
export interface ThemeOverrides {
  /** Palette-token overrides, from the top of `[theme]`. */
  readonly palette?: Readonly<Partial<Record<PaletteToken, string>>>;
  /** Per-slot overrides, from `[theme.slots]`. */
  readonly slots?: Readonly<Partial<Record<ThemeSlot, string>>>;
  /** An icon pack, from `icons = "<pack>"`. It replaces the selected theme's glyph set. */
  readonly iconPack?: string;
  /** Glyph overrides, from `[theme.glyphs]`, applied over the pack. */
  readonly glyphs?: Readonly<Partial<ThemeIcons>>;
}

function hasEntries(table: ThemeOverrides["palette" | "slots" | "glyphs"]): boolean {
  return table !== undefined && Object.keys(table).length > 0;
}

/** Authored token overrides as colour values. */
function parsedTokens(
  tokens: Readonly<Partial<Record<PaletteToken, string>>>,
): Partial<Record<PaletteToken, Color>> {
  const parsed: Partial<Record<PaletteToken, Color>> = {};
  for (const [token, raw] of Object.entries(tokens) as Array<[PaletteToken, string | undefined]>) {
    if (raw !== undefined) {
      parsed[token] = parseColor(raw);
    }
  }
  return parsed;
}

/**
 * The selected theme with authored overrides on top, synthesized once.
 *
 * Token overrides merge onto the selected theme's palette, and a slot is re-synthesized from that
 * merged palette when its token was overridden. Every other slot keeps the selected theme's own
 * value, so a theme's hand-tuned slots (Nord's purple `git_branch`) survive an override of a token
 * they were never drawn from. Slot overrides go on last, over both.
 *
 * Nothing overridden returns `base` itself: the selected theme is already complete, and a render
 * that authored no theme does no synthesis of its own.
 */
export function overrideTheme(base: ThemeResolution, overrides: ThemeOverrides): ThemeResolution {
  const tokens = overrides.palette ?? {};
  const slots = overrides.slots ?? {};
  const touchesIcons = overrides.iconPack !== undefined || hasEntries(overrides.glyphs);
  if (!hasEntries(tokens) && !hasEntries(slots) && !touchesIcons) {
    return base;
  }

  const palette: SemanticPalette = hasEntries(tokens)
    ? { ...base.palette, ...parsedTokens(tokens) }
    : base.palette;
  const kept: Partial<Record<ThemeSlot, Color>> = {};
  for (const slot of THEME_SLOT_NAMES) {
    if (!Object.hasOwn(tokens, THEME_SLOTS[slot])) {
      kept[slot] = base.theme[slot];
    }
  }
  const icons = touchesIcons
    ? resolveIconSet(overrides.iconPack ?? base.theme.icons, overrides.glyphs)
    : base.theme.icons;
  const theme = synthesizeTheme(palette, kept, icons);
  // After synthesis, so no token override, in any layer, can undo a slot override.
  for (const [slot, raw] of Object.entries(slots)) {
    if (typeof raw === "string" && Object.hasOwn(THEME_SLOTS, slot)) {
      (theme as Record<ThemeSlot, Color>)[slot as ThemeSlot] = parseColor(raw);
    }
  }
  return { palette, theme };
}
