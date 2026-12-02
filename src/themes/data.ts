import { deepFreeze, markDeepFrozen } from "../platform/primitives";
import { ansi16, ansi256, NO_COLOR, rgbColor } from "../text/color";
import { lazyRegistry } from "./icons";
import { synthesizeTheme } from "./synthesis";
import type { SemanticPalette, Theme } from "./types";

/**
 * ANSI-16 semantic palette chosen when automatic selection cannot establish truecolor support.
 * Fallback resolution selects it on that same condition, so a truecolor terminal falls back to
 * `agentStatusbarPalette` instead. Partial custom palettes inherit their missing roles from it.
 */
export const defaultPalette: SemanticPalette = markDeepFrozen({
  name: "Classic",
  accent: ansi16(4), // Blue
  muted: ansi16(8), // Muted Gray
  detail: ansi16(8), // ANSI-16 has no RGB ratio; match muted instead of inventing a value.
  success: ansi16(2), // Green
  warning: ansi16(3), // Yellow
  danger: ansi16(1), // Red
  info: ansi16(6), // Cyan
  surface: NO_COLOR,
  text: NO_COLOR,
});

/**
 * Truecolor semantic palette ThemeEngine's automatic selection chooses for terminals that
 * advertise it.
 * Its foreground roles are designed to remain readable on both dark and light backgrounds.
 */
export const agentStatusbarPalette: SemanticPalette = markDeepFrozen({
  name: "agent-statusbar",
  accent: rgbColor(0x78, 0x8c, 0xc8),
  muted: rgbColor(0x7a, 0x86, 0x9b),
  detail: rgbColor(0x7d, 0x8f, 0xac),
  success: rgbColor(0x48, 0x98, 0x6d),
  warning: rgbColor(0xb6, 0x85, 0x40),
  danger: rgbColor(0xc5, 0x70, 0x7e),
  info: rgbColor(0x46, 0x94, 0xa3),
  // The selected terminal may be dark or light; retaining its background keeps either readable.
  surface: NO_COLOR,
  // One fixed foreground cannot promise contrast on both dark and light terminal backgrounds.
  text: NO_COLOR,
});

/** Semantic palette ThemeEngine returns for the opt-in `catppuccin-mocha` built-in theme. */
export const catppuccinMochaPalette: SemanticPalette = markDeepFrozen({
  name: "Catppuccin Mocha",
  accent: rgbColor(0xcb, 0xa6, 0xf7), // Mauve
  muted: rgbColor(0x6c, 0x70, 0x86), // Overlay0
  detail: rgbColor(0xa6, 0xad, 0xc8), // Subtext0
  success: rgbColor(0xa6, 0xe3, 0xa1), // Green
  warning: rgbColor(0xfa, 0xb3, 0x87), // Peach
  danger: rgbColor(0xf3, 0x8b, 0xa8), // Red
  info: rgbColor(0x89, 0xdc, 0xeb), // Sky
  surface: rgbColor(0x31, 0x32, 0x44), // Surface0
  text: rgbColor(0xcd, 0xd6, 0xf4), // Text
});

/** Semantic palette ThemeEngine returns for the opt-in `tokyo-night` built-in theme. */
export const tokyoNightPalette: SemanticPalette = markDeepFrozen({
  name: "Tokyo Night",
  accent: rgbColor(0x7a, 0xa2, 0xf7), // Blue
  muted: rgbColor(0x56, 0x5f, 0x89), // Comment
  detail: rgbColor(0xa9, 0xb1, 0xd6), // Foreground dark
  success: rgbColor(0x9e, 0xce, 0x6a), // Green
  warning: rgbColor(0xe0, 0xaf, 0x68), // Orange
  danger: rgbColor(0xf7, 0x76, 0x8e), // Red
  info: rgbColor(0x7d, 0xcf, 0xff), // Cyan
  surface: rgbColor(0x24, 0x28, 0x3b), // Background light
  text: rgbColor(0xc0, 0xca, 0xf5), // Foreground
});

/** Semantic palette ThemeEngine returns for the opt-in `dracula` built-in theme. */
export const draculaPalette: SemanticPalette = markDeepFrozen({
  name: "Dracula",
  accent: rgbColor(0xbd, 0x93, 0xf9), // Purple
  muted: rgbColor(0x62, 0x72, 0xa4), // Comment
  detail: rgbColor(0x8f, 0x9a, 0xbb), // Foreground blended 70% toward Comment
  success: rgbColor(0x50, 0xfa, 0x7b), // Green
  warning: rgbColor(0xff, 0xb8, 0x6c), // Orange
  danger: rgbColor(0xff, 0x55, 0x55), // Red
  info: rgbColor(0x8b, 0xe9, 0xfd), // Cyan
  surface: rgbColor(0x44, 0x47, 0x5a), // Current line
  text: rgbColor(0xf8, 0xf8, 0xf2), // Foreground
});

/** Semantic palette ThemeEngine returns for the opt-in `nord` built-in theme. */
export const nordPalette: SemanticPalette = markDeepFrozen({
  name: "Nord",
  accent: rgbColor(0x88, 0xc0, 0xd0), // Frost
  muted: rgbColor(0x4c, 0x56, 0x6a), // Polar Night 3
  detail: rgbColor(0xd8, 0xde, 0xe9), // Snow Storm nord4
  success: rgbColor(0xa3, 0xbe, 0x8c), // Aurora Green
  warning: rgbColor(0xeb, 0xcb, 0x8b), // Aurora Yellow
  danger: rgbColor(0xbf, 0x61, 0x6a), // Aurora Red
  info: rgbColor(0x81, 0xa1, 0xc1), // Frost Blue
  surface: rgbColor(0x3b, 0x42, 0x52), // Polar Night 1
  text: rgbColor(0xec, 0xef, 0xf4), // Snow Storm
});

/** Semantic palette ThemeEngine returns for the opt-in `gruvbox` built-in theme. */
export const gruvboxPalette: SemanticPalette = markDeepFrozen({
  name: "Gruvbox Dark",
  accent: rgbColor(0xd3, 0x86, 0x9b), // Purple
  muted: rgbColor(0x92, 0x83, 0x74), // Gray
  detail: rgbColor(0xa8, 0x99, 0x84), // Fg4
  success: rgbColor(0xb8, 0xbb, 0x26), // Green
  warning: rgbColor(0xfa, 0xbd, 0x2f), // Yellow
  danger: rgbColor(0xfb, 0x49, 0x34), // Red
  info: rgbColor(0x8e, 0xc0, 0x7c), // Aqua
  surface: rgbColor(0x3c, 0x38, 0x36), // Bg1
  text: rgbColor(0xeb, 0xdb, 0xb2), // Fg
});

/** Semantic palette ThemeEngine returns for the opt-in `cyberpunk` built-in theme and preset. */
export const cyberpunkPalette: SemanticPalette = markDeepFrozen({
  name: "Cyberpunk",
  accent: rgbColor(0xff, 0x00, 0x7f), // Neon Pink
  muted: rgbColor(0x55, 0x55, 0x77), // Dark Gray
  detail: rgbColor(0x88, 0x88, 0xa0), // White blended 70% toward Dark Gray
  success: rgbColor(0x00, 0xff, 0x9f), // Neon Green
  warning: rgbColor(0xff, 0xe6, 0x00), // Neon Yellow
  danger: rgbColor(0xff, 0x00, 0x55), // Red
  info: rgbColor(0x00, 0xf0, 0xff), // Neon Cyan
  surface: rgbColor(0x1a, 0x10, 0x2f), // Deep Violet
  text: rgbColor(0xff, 0xff, 0xff), // White
});

/**
 * ANSI-16 semantic palette ThemeEngine returns for the opt-in `minimal-mono` built-in theme.
 * It avoids truecolor assumptions while preserving semantic status colors.
 */
export const minimalMonoPalette: SemanticPalette = markDeepFrozen({
  name: "Minimal Monochrome",
  accent: ansi16(15), // Bright white
  muted: ansi16(8), // Gray
  detail: ansi16(8), // ANSI-16 has no RGB ratio; match muted instead of inventing a value.
  success: ansi16(2), // Green
  warning: ansi16(3), // Yellow
  danger: ansi16(1), // Red
  info: ansi16(6), // Cyan
  surface: NO_COLOR,
  text: ansi16(7), // White
});

/**
 * Complete Classic theme chosen by automatic and fallback resolution when truecolor is not
 * advertised; a truecolor terminal resolves to the `agent-statusbar` theme instead.
 */
export const defaultTheme: Theme = deepFreeze(
  synthesizeTheme(defaultPalette, {
    git_branch: ansi16(5), // Magenta
    progress_medium_high: ansi256(208), // Orange
    counter_artifacts: ansi256(208), // Orange
    counter_hooks: ansi16(5), // Magenta
  }),
);

const agentStatusbarTheme = (): Theme =>
  deepFreeze(
    synthesizeTheme(agentStatusbarPalette, {
      // Synthesis maps both middle tiers to warning; a warmer upper tier keeps the ladder legible.
      progress_medium_high: rgbColor(0xbd, 0x76, 0x5f),
    }),
  );

const catppuccinMochaTheme = (): Theme =>
  deepFreeze(
    synthesizeTheme(catppuccinMochaPalette, {
      model_badge: rgbColor(0x89, 0xb4, 0xfa),
      cwd: rgbColor(0xf9, 0xe2, 0xaf),
      progress_medium: rgbColor(0xf9, 0xe2, 0xaf),
      counter_tasks: rgbColor(0x89, 0xb4, 0xfa),
      counter_mcps: rgbColor(0x89, 0xb4, 0xfa),
    }),
  );

const tokyoNightTheme = (): Theme =>
  deepFreeze(
    synthesizeTheme(tokyoNightPalette, {
      git_branch: rgbColor(0xbb, 0x9a, 0xf7),
      state_busy: rgbColor(0xff, 0x9e, 0x64),
      progress_medium_high: rgbColor(0xff, 0x9e, 0x64),
      counter_artifacts: rgbColor(0xff, 0x9e, 0x64),
      counter_hooks: rgbColor(0xbb, 0x9a, 0xf7),
    }),
  );

const draculaTheme = (): Theme =>
  deepFreeze(
    synthesizeTheme(draculaPalette, {
      cwd: rgbColor(0xf1, 0xfa, 0x8c),
      git_branch: rgbColor(0xff, 0x79, 0xc6),
      progress_medium: rgbColor(0xf1, 0xfa, 0x8c),
      counter_hooks: rgbColor(0xff, 0x79, 0xc6),
    }),
  );

const nordTheme = (): Theme =>
  deepFreeze(
    synthesizeTheme(nordPalette, {
      git_branch: rgbColor(0xb4, 0x8e, 0xad),
      state_busy: rgbColor(0xd0, 0x87, 0x70),
      progress_medium_high: rgbColor(0xd0, 0x87, 0x70),
      counter_artifacts: rgbColor(0xd0, 0x87, 0x70),
      counter_hooks: rgbColor(0xb4, 0x8e, 0xad),
    }),
  );

const gruvboxTheme = (): Theme =>
  deepFreeze(
    synthesizeTheme(gruvboxPalette, {
      git_branch: rgbColor(0xb1, 0x62, 0x86),
      state_busy: rgbColor(0xfe, 0x80, 0x19),
      progress_medium_high: rgbColor(0xfe, 0x80, 0x19),
      counter_artifacts: rgbColor(0xfe, 0x80, 0x19),
      counter_hooks: rgbColor(0xb1, 0x62, 0x86),
    }),
  );

const cyberpunkTheme = (): Theme =>
  deepFreeze(
    synthesizeTheme(cyberpunkPalette, {
      state_busy: rgbColor(0xff, 0x99, 0x00),
      progress_medium_high: rgbColor(0xff, 0x99, 0x00),
      counter_artifacts: rgbColor(0xff, 0x99, 0x00),
    }),
  );

const minimalMonoTheme = (): Theme =>
  deepFreeze(
    synthesizeTheme(minimalMonoPalette, {
      cwd: ansi16(7), // White
      git_branch: ansi16(7), // White
      progress_medium_high: ansi16(5), // Magenta: distinct from warning and danger on any background
      counter_tasks: ansi16(7), // White
      counter_mcps: ansi16(7), // White
      counter_hooks: ansi16(7), // White
    }),
  );

/** Palettes by built-in theme name. */
interface PaletteRegistry {
  [name: string]: SemanticPalette;
}

/**
 * Canonical named palette registry read by ThemeEngine when it returns a built-in resolution.
 * Automatic selection remains a policy and is deliberately not a registry entry.
 */
export const BUILTIN_PALETTES: PaletteRegistry = {
  "agent-statusbar": agentStatusbarPalette,
  "catppuccin-mocha": catppuccinMochaPalette,
  "tokyo-night": tokyoNightPalette,
  dracula: draculaPalette,
  nord: nordPalette,
  gruvbox: gruvboxPalette,
  cyberpunk: cyberpunkPalette,
  "minimal-mono": minimalMonoPalette,
  classic: defaultPalette,
};

/**
 * Canonical named complete-theme registry read by ThemeEngine before custom-theme discovery.
 * Preview and ordinary presentation therefore resolve built-in names through the same data.
 * Classic is built at module load because it is {@link defaultTheme}; every other theme is
 * synthesized on the first read of its key, then kept.
 */
export const BUILTIN_THEMES: Record<string, Theme> = lazyRegistry<string, Theme>({
  "agent-statusbar": agentStatusbarTheme,
  classic: defaultTheme,
  "catppuccin-mocha": catppuccinMochaTheme,
  "tokyo-night": tokyoNightTheme,
  dracula: draculaTheme,
  nord: nordTheme,
  gruvbox: gruvboxTheme,
  cyberpunk: cyberpunkTheme,
  "minimal-mono": minimalMonoTheme,
});
