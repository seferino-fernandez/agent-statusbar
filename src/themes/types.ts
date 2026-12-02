import type { Color } from "../text/color";
import type { ThemeIcons, ThemeSlot } from "./slots";

/**
 * A theme's nine semantic tokens, and the name it displays.
 *
 * `name` is a display name, never a selector: a built-in's is fixed here, and a custom theme
 * file's is its file name stem.
 */
export interface SemanticPalette {
  name: string;
  accent: Color;
  muted: Color;
  detail: Color;
  success: Color;
  warning: Color;
  danger: Color;
  info: Color;
  surface: Color;
  text: Color;
}

export type { ThemeIcons, ThemeSlot, IconPackName } from "./slots";

/**
 * The resolved colour table a render paints from: one colour value per colour slot, plus the glyph
 * set.
 *
 * Derived from `THEME_SLOTS` (`src/themes/slots.ts`) so the slot list exists once.
 */
export type Theme = { [K in ThemeSlot]: Color } & { icons: ThemeIcons };

export interface ThemeResolution {
  theme: Theme;
  palette: SemanticPalette;
}
