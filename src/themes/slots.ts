/**
 * The one enumeration of every theme slot.
 *
 * A slot is a name a widget can paint with. Everything downstream (`Theme`, `ThemeIcons`,
 * `synthesizeTheme`, the five icon packs, and the catalog's slot-claim check) is derived from the
 * two tables here.
 *
 * This module is a leaf on purpose: it imports nothing, so both the ThemeEngine and the widget
 * catalog can depend on it without either depending on the other.
 */

/**
 * The nine semantic tokens of a palette, in canonical order.
 *
 * `palette.<token>` names one of these, the top of an authored `[theme]` table overrides them,
 * and the generated schema offers them.
 */
export const PALETTE_TOKEN_NAMES = [
  "accent",
  "muted",
  "detail",
  "success",
  "warning",
  "danger",
  "info",
  "surface",
  "text",
] as const;

/** One of the nine semantic tokens. */
export type PaletteToken = (typeof PALETTE_TOKEN_NAMES)[number];

/**
 * Every colour slot, mapped to the SemanticPalette token it synthesizes from.
 *
 * The mapping is the slot's definition, not a detail of one function: `state_error` is the
 * danger colour because an agent in error *is* an alert, and that fact belongs beside the slot's
 * name rather than inside the synthesizer.
 */
export const THEME_SLOTS = {
  model_badge: "accent",
  cwd: "warning",
  git_branch: "accent",
  state_idle: "success",
  state_busy: "warning",
  state_auth: "info",
  state_unknown: "info",
  // An agent in error is an alert, not an informational state.
  state_error: "danger",
  // A blocked agent needs the same semantic urgency in every synthesized built-in theme.
  state_needs_input: "danger",
  execution_mode: "info",
  muted: "muted",
  detail: "detail",
  sandbox: "success",
  tool_confirm: "danger",
  progress_high: "danger",
  progress_medium_high: "warning",
  progress_medium: "warning",
  progress_low: "success",
  counter_subagents: "info",
  counter_tasks: "accent",
  counter_artifacts: "warning",
  counter_pending_input: "success",
  counter_rules: "info",
  counter_mcps: "accent",
  counter_hooks: "accent",
  counter_memory: "success",
} as const satisfies Record<string, PaletteToken>;

export type ThemeSlot = keyof typeof THEME_SLOTS;

/** Iteration order for the colour slots. Declaration order is the canonical order. */
export const THEME_SLOT_NAMES = Object.keys(THEME_SLOTS) as ReadonlyArray<ThemeSlot>;

/** Every icon slot, in canonical order. */
export const ICON_SLOT_NAMES = [
  "cwd",
  "model",
  "pro",
  "git",
  "reset",
  "confirm",
  "sandbox",
  "execution_mode",
  "subagents",
  "tasks",
  "battery",
  "host",
  "todos",
  "pending_input",
  "artifacts",
  "rules",
  "mcps",
  "hooks",
  "memory",
] as const;

export type IconSlot = (typeof ICON_SLOT_NAMES)[number];

/** A complete glyph set: one string per icon slot. */
export type ThemeIcons = { [K in IconSlot]: string };

export const ICON_PACK_NAMES = ["nerdfonts", "unicode", "emoji", "ascii", "none"] as const;

export type IconPackName = (typeof ICON_PACK_NAMES)[number];
