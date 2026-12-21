import type { WidgetDescriptor } from "../config/types";
import { deepFreeze } from "../platform/primitives";
import type { PresetConfig } from "./types";

const defaultIdentity: Array<WidgetDescriptor> = [
  { type: "model" },
  { type: "cwd", fg: "theme.detail" },
  { type: "git", fg: "theme.detail" },
  { type: "execution_mode" },
  { type: "vim", fg: "theme.detail" },
  { type: "agent_state" },
  // Elapsed time is the one session fact useful on both identity rows when a provider supplies it.
  { type: "cost", format: "duration", fg: "theme.detail" },
];
const defaultMeters: Array<WidgetDescriptor> = [
  { type: "context", style: "bar" },
  { type: "usage" },
];
const defaultActivity: Array<WidgetDescriptor> = [
  { type: "tools" },
  { type: "agents" },
  { type: "todos" },
];

/**
 * One spacer-free provider default with a complete replacement layout at its one breakpoint.
 *
 * Left-packed rows degrade legibly instead of opening a void after a dropped widget. Below 80
 * columns the row authors the compact meters; the bars arrive with the 80-column meters row,
 * because a widget draws its authored `style` at every width. From 80 columns up, tools, agents
 * and todos each keep their own row at every width.
 */
export const defaultPreset: PresetConfig = deepFreeze({
  separator: " │ ",
  layout: {
    lines: [
      [
        { type: "model" },
        { type: "cwd", depth: 1 },
        { type: "vim" },
        { type: "tool_confirmation" },
        { type: "context", style: "compact" },
        { type: "usage", style: "text" },
      ],
    ],
    breakpoints: [
      {
        min_width: 80,
        lines: [defaultIdentity, defaultMeters, ...defaultActivity.map((widget) => [widget])],
      },
    ],
  },
});

export const minimalPreset: PresetConfig = deepFreeze({
  separator: "  ",
  layout: {
    lines: [
      [
        { type: "model", fg: "cyan" },
        { type: "cwd", depth: 1 },
        { type: "git" },
        { type: "spacer", flex: true },
        { type: "context", style: "compact" },
        { type: "usage" },
        { type: "agent_state" },
      ],
    ],
  },
});

export const powerlinePreset: PresetConfig = deepFreeze({
  separator: "",
  theme: { icons: "nerdfonts" },
  powerline: {
    enabled: true,
    style: "slant",
    invert_bg: false,
  },
  layout: {
    lines: [
      [
        { type: "model", fg: "white", bg: "blue" },
        { type: "cwd", fg: "black", bg: "yellow" },
        { type: "git", fg: "white", bg: "magenta" },
        { type: "spacer", flex: true },
        { type: "agent_state", fg: "black", bg: "green" },
      ],
      [
        { type: "context", style: "bar", bg: "palette.surface" },
        { type: "usage", bg: "palette.surface" },
        { type: "spacer", flex: true },
        { type: "counters", bg: "palette.surface" },
      ],
    ],
  },
});

const densePreset: PresetConfig = {
  separator: " │ ",
  layout: {
    lines: [
      [
        { type: "model", bold: true },
        { type: "cwd", depth: 2 },
        { type: "git", dirty: true },
        { type: "spacer", flex: true },
        { type: "tool_confirmation" },
        { type: "execution_mode" },
        { type: "agent_state" },
      ],
      [
        // `dense` asks for every reading it can get: the token counts beside the percentage, and
        // the reset countdown beside usage. Its third such intent, divergence, has no home here:
        // divergence renders from `git`'s `stats` option, which this preset leaves at `off`.
        { type: "context", style: "bar", format: "both" },
        { type: "usage" },
        { type: "spacer", flex: true },
        { type: "time" },
      ],
      [
        {
          type: "counters",
          include: ["subagents", "tasks", "artifacts", "rules", "mcp", "hooks", "memory"],
        },
        { type: "spacer", flex: true },
        { type: "sandbox" },
      ],
    ],
  },
};

const cyberpunkPreset: PresetConfig = {
  separator: " ",
  theme: { name: "cyberpunk" },
  layout: {
    lines: [
      [
        { type: "model", fg: "#00ff9f", bg: "#1a0033" },
        { type: "cwd", fg: "#ff007f", bg: "#1a0033" },
        { type: "git", fg: "#00b8ff", bg: "#1a0033" },
        { type: "spacer", flex: true },
        { type: "agent_state", fg: "#ffe600", bg: "#1a0033" },
      ],
      [
        { type: "context", style: "compact" },
        { type: "usage" },
        { type: "spacer", flex: true },
        { type: "counters" },
      ],
    ],
  },
};

function frozenPresetEntries<T extends Record<string, PresetConfig>>(entries: T): Readonly<T> {
  const registry = {} as Record<string, PresetConfig>;
  for (const [key, raw] of Object.entries(entries)) {
    let frozen: PresetConfig | undefined;
    Object.defineProperty(registry, key, {
      enumerable: true,
      configurable: false,
      get(): PresetConfig {
        return (frozen ??= deepFreeze(raw));
      },
    });
  }
  return Object.freeze(registry) as Readonly<T>;
}

/**
 * The shipped presets, exactly as declared: each one a fragment of the configuration document,
 * written in the shape a preset file or `config.toml` writes it.
 *
 * These tables are authored input to the one document grammar, `validateConfigDocument`
 * (`src/config/documentGrammar.ts`), the same grammar a custom preset file goes through.
 * `test/presets/presets.test.ts`'s "a built-in's trusted resolution is exactly what the validator
 * would produce" runs every one through it and asserts the result is what is written above with no
 * diagnostics.
 *
 * Each preset freezes lazily on first read so cold renders do not deep-freeze unused presets.
 */
export const BUILTIN_PRESETS = frozenPresetEntries({
  default: defaultPreset,
  minimal: minimalPreset,
  powerline: powerlinePreset,
  dense: densePreset,
  cyberpunk: cyberpunkPreset,
});

/** The built-in names, as a type. Derived, so the list cannot be restated and drift. */
export type BuiltinPresetName = keyof typeof BUILTIN_PRESETS;
