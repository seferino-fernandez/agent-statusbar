import { PALETTE_TOKEN_NAMES } from "../themes/slots";
import type { PaletteToken } from "../themes/slots";
import type { ThemeOverrides } from "../themes/synthesis";
import type { ThemeSlot } from "../themes/types";
import { isTable } from "./types";
import type { AuthoredTheme, AuthoredThemeRecord } from "./types";

/** Glyph overrides by icon name, as the scopes' `[theme.glyphs]` tables wrote them. */
interface GlyphOverrides {
  [icon: string]: string | undefined;
}

/**
 * Fold one scope's `[theme]` into the record of what the scopes authored, key by key.
 *
 * The last scope wins each key on its own: `name`, each palette token, each slot, the
 * icon pack, and each glyph. Nothing is resolved here. A later `name` therefore replaces the
 * selected theme and nothing else, so an earlier scope's token or slot override survives it;
 * the cascade resolves the merged record once, after every scope.
 */
export function recordTheme(
  record: AuthoredThemeRecord,
  value: AuthoredTheme,
): AuthoredThemeRecord {
  const palette: Partial<Record<PaletteToken, string>> = { ...record.palette };
  for (const token of PALETTE_TOKEN_NAMES) {
    const entry = value[token];
    if (typeof entry === "string") {
      palette[token] = entry;
    }
  }
  const slots: Partial<Record<ThemeSlot, string>> = { ...record.slots };
  if (isTable(value.slots)) {
    for (const [slot, entry] of Object.entries(value.slots)) {
      if (typeof entry === "string") {
        slots[slot as ThemeSlot] = entry;
      }
    }
  }
  const iconPack = typeof value.icons === "string" ? value.icons : record.iconPack;
  const glyphs: GlyphOverrides = { ...record.glyphs };
  if (isTable(value.glyphs)) {
    for (const [icon, glyph] of Object.entries(value.glyphs)) {
      if (typeof glyph === "string") {
        glyphs[icon] = glyph;
      }
    }
  }
  const name = typeof value.name === "string" ? value.name : record.name;
  return {
    ...(name === undefined ? {} : { name }),
    palette,
    slots,
    ...(iconPack === undefined ? {} : { iconPack }),
    glyphs,
  };
}

/**
 * One validated theme table on its own, as the overrides it makes on whatever it is drawn over.
 *
 * A custom theme file is such a table, so the theme loader resolves one through the same fold and
 * the same `overrideTheme` a scope's `[theme]` goes through: there is one merge of tokens, slots,
 * pack and glyphs, not one per place a theme can be written. A file has no `name`, so none is
 * carried.
 */
export function themeOverrides(theme: AuthoredTheme): ThemeOverrides {
  const { name: _name, ...overrides } = recordTheme({ palette: {}, slots: {}, glyphs: {} }, theme);
  return overrides;
}
