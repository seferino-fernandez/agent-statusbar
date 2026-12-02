import { ansi16, ansi256, NO_COLOR, parseColor } from "../text/color";
import { lazyRegistry } from "./icons";
import { synthesizeTheme } from "./synthesis";
import type { SemanticPalette, Theme } from "./types";

/**
 * ANSI-16 semantic palette chosen when automatic selection cannot establish truecolor support.
 * Fallback resolution selects it on that same condition, so a truecolor terminal falls back to
 * `agentStatusbarPalette` instead. Partial custom palettes inherit their missing roles from it.
 */
export const defaultPalette: SemanticPalette = {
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
};

/**
 * Truecolor semantic palette ThemeEngine's automatic selection chooses for terminals that
 * advertise it.
 * Its foreground roles are designed to remain readable on both dark and light backgrounds.
 */
export const agentStatusbarPalette: SemanticPalette = {
  name: "agent-statusbar",
  accent: parseColor("#788cc8"),
  muted: parseColor("#7a869b"),
  detail: parseColor("#7d8fac"),
  success: parseColor("#48986d"),
  warning: parseColor("#b68540"),
  danger: parseColor("#c5707e"),
  info: parseColor("#4694a3"),
  // The selected terminal may be dark or light; retaining its background keeps either readable.
  surface: NO_COLOR,
  // One fixed foreground cannot promise contrast on both dark and light terminal backgrounds.
  text: NO_COLOR,
};

/** Semantic palette ThemeEngine returns for the opt-in `catppuccin-mocha` built-in theme. */
export const catppuccinMochaPalette: SemanticPalette = {
  name: "Catppuccin Mocha",
  accent: parseColor("#cba6f7"), // Mauve
  muted: parseColor("#6c7086"), // Overlay0
  detail: parseColor("#a6adc8"), // Subtext0
  success: parseColor("#a6e3a1"), // Green
  warning: parseColor("#fab387"), // Peach
  danger: parseColor("#f38ba8"), // Red
  info: parseColor("#89dceb"), // Sky
  surface: parseColor("#313244"), // Surface0
  text: parseColor("#cdd6f4"), // Text
};

/** Semantic palette ThemeEngine returns for the opt-in `tokyo-night` built-in theme. */
export const tokyoNightPalette: SemanticPalette = {
  name: "Tokyo Night",
  accent: parseColor("#7aa2f7"), // Blue
  muted: parseColor("#565f89"), // Comment
  detail: parseColor("#a9b1d6"), // Foreground dark
  success: parseColor("#9ece6a"), // Green
  warning: parseColor("#e0af68"), // Orange
  danger: parseColor("#f7768e"), // Red
  info: parseColor("#7dcfff"), // Cyan
  surface: parseColor("#24283b"), // Background light
  text: parseColor("#c0caf5"), // Foreground
};

/** Semantic palette ThemeEngine returns for the opt-in `dracula` built-in theme. */
export const draculaPalette: SemanticPalette = {
  name: "Dracula",
  accent: parseColor("#bd93f9"), // Purple
  muted: parseColor("#6272a4"), // Comment
  detail: parseColor("#8f9abb"), // Foreground blended 70% toward Comment
  success: parseColor("#50fa7b"), // Green
  warning: parseColor("#ffb86c"), // Orange
  danger: parseColor("#ff5555"), // Red
  info: parseColor("#8be9fd"), // Cyan
  surface: parseColor("#44475a"), // Current line
  text: parseColor("#f8f8f2"), // Foreground
};

/** Semantic palette ThemeEngine returns for the opt-in `nord` built-in theme. */
export const nordPalette: SemanticPalette = {
  name: "Nord",
  accent: parseColor("#88c0d0"), // Frost
  muted: parseColor("#4c566a"), // Polar Night 3
  detail: parseColor("#d8dee9"), // Snow Storm nord4
  success: parseColor("#a3be8c"), // Aurora Green
  warning: parseColor("#ebcb8b"), // Aurora Yellow
  danger: parseColor("#bf616a"), // Aurora Red
  info: parseColor("#81a1c1"), // Frost Blue
  surface: parseColor("#3b4252"), // Polar Night 1
  text: parseColor("#eceff4"), // Snow Storm
};

/** Semantic palette ThemeEngine returns for the opt-in `gruvbox` built-in theme. */
export const gruvboxPalette: SemanticPalette = {
  name: "Gruvbox Dark",
  accent: parseColor("#d3869b"), // Purple
  muted: parseColor("#928374"), // Gray
  detail: parseColor("#a89984"), // Fg4
  success: parseColor("#b8bb26"), // Green
  warning: parseColor("#fabd2f"), // Yellow
  danger: parseColor("#fb4934"), // Red
  info: parseColor("#8ec07c"), // Aqua
  surface: parseColor("#3c3836"), // Bg1
  text: parseColor("#ebdbb2"), // Fg
};

/** Semantic palette ThemeEngine returns for the opt-in `cyberpunk` built-in theme and preset. */
export const cyberpunkPalette: SemanticPalette = {
  name: "Cyberpunk",
  accent: parseColor("#ff007f"), // Neon Pink
  muted: parseColor("#555577"), // Dark Gray
  detail: parseColor("#8888a0"), // White blended 70% toward Dark Gray
  success: parseColor("#00ff9f"), // Neon Green
  warning: parseColor("#ffe600"), // Neon Yellow
  danger: parseColor("#ff0055"), // Red
  info: parseColor("#00f0ff"), // Neon Cyan
  surface: parseColor("#1a102f"), // Deep Violet
  text: parseColor("#ffffff"), // White
};

/**
 * ANSI-16 semantic palette ThemeEngine returns for the opt-in `minimal-mono` built-in theme.
 * It avoids truecolor assumptions while preserving semantic status colors.
 */
export const minimalMonoPalette: SemanticPalette = {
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
};

/**
 * Complete Classic theme chosen by automatic and fallback resolution when truecolor is not
 * advertised; a truecolor terminal resolves to the `agent-statusbar` theme instead.
 */
export const defaultTheme: Theme = synthesizeTheme(defaultPalette, {
  git_branch: ansi16(5), // Magenta
  progress_medium_high: ansi256(208), // Orange
  counter_artifacts: ansi256(208), // Orange
  counter_hooks: ansi16(5), // Magenta
});

const agentStatusbarTheme = (): Theme =>
  synthesizeTheme(agentStatusbarPalette, {
    // Synthesis maps both middle tiers to warning; a warmer upper tier keeps the ladder legible.
    progress_medium_high: parseColor("#bd765f"),
  });

const catppuccinMochaTheme = (): Theme =>
  synthesizeTheme(catppuccinMochaPalette, {
    model_badge: parseColor("#89b4fa"),
    cwd: parseColor("#f9e2af"),
    progress_medium: parseColor("#f9e2af"),
    counter_tasks: parseColor("#89b4fa"),
    counter_mcps: parseColor("#89b4fa"),
  });

const tokyoNightTheme = (): Theme =>
  synthesizeTheme(tokyoNightPalette, {
    git_branch: parseColor("#bb9af7"),
    state_busy: parseColor("#ff9e64"),
    progress_medium_high: parseColor("#ff9e64"),
    counter_artifacts: parseColor("#ff9e64"),
    counter_hooks: parseColor("#bb9af7"),
  });

const draculaTheme = (): Theme =>
  synthesizeTheme(draculaPalette, {
    cwd: parseColor("#f1fa8c"),
    git_branch: parseColor("#ff79c6"),
    progress_medium: parseColor("#f1fa8c"),
    counter_hooks: parseColor("#ff79c6"),
  });

const nordTheme = (): Theme =>
  synthesizeTheme(nordPalette, {
    git_branch: parseColor("#b48ead"),
    state_busy: parseColor("#d08770"),
    progress_medium_high: parseColor("#d08770"),
    counter_artifacts: parseColor("#d08770"),
    counter_hooks: parseColor("#b48ead"),
  });

const gruvboxTheme = (): Theme =>
  synthesizeTheme(gruvboxPalette, {
    git_branch: parseColor("#b16286"),
    state_busy: parseColor("#fe8019"),
    progress_medium_high: parseColor("#fe8019"),
    counter_artifacts: parseColor("#fe8019"),
    counter_hooks: parseColor("#b16286"),
  });

const cyberpunkTheme = (): Theme =>
  synthesizeTheme(cyberpunkPalette, {
    state_busy: parseColor("#ff9900"),
    progress_medium_high: parseColor("#ff9900"),
    counter_artifacts: parseColor("#ff9900"),
  });

const minimalMonoTheme = (): Theme =>
  synthesizeTheme(minimalMonoPalette, {
    cwd: ansi16(7), // White
    git_branch: ansi16(7), // White
    progress_medium_high: ansi16(5), // Magenta: distinct from warning and danger on any background
    counter_tasks: ansi16(7), // White
    counter_mcps: ansi16(7), // White
    counter_hooks: ansi16(7), // White
  });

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
