/**
 * The one cascade.
 *
 * Configuration is applied exactly once, here. Two implementations of one order would be two
 * answers to "what does this key mean" that only agree by hand.
 *
 * This module is the whole cascade behind one interface: an ordered list of {@link ConfigScope},
 * folded over {@link defaultConfig} left to right, each scope applied by the one
 * {@link applyScope}, then one theme resolution, then one freeze. A scope is a scope whether a
 * preset or `config.toml` wrote it. The trusted path passes a built-in preset's scopes
 * for the agent; the authored path passes, in order, the provider default's scopes beneath a named
 * preset with no `layout.lines`, then for the global scope and the agent scope in turn the scopes
 * of the preset it selected followed by the scope itself. That list order is the whole of "a preset
 * applies at the bottom of the scope that names it". Nothing else applies configuration.
 *
 * Its depth is that the seam is narrow (`Config` in, `Config` out, scopes in between) while
 * everything underneath (the theme merging key by key, preset lines replacing breakpoints
 * wholesale, which palette a colour token resolves against) stays inside. Callers state intent;
 * they never restate order.
 *
 * @remarks
 * Reached on every render, so it stays on the fast path's side of the lazy boundary: it
 * must not import `./documentGrammar`, `./widgetGrammar`, `./themeGrammar`, `./authoredEngine`,
 * `../presets/loader`, or `../themes/loader` at runtime. {@link resolveTheme} is safe because it
 * answers a built-in theme name from its own table before it can reach the theme loader.
 */

import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { BUILTIN_PRESETS } from "../presets/data";
import type { BuiltinPresetName, PresetConfig } from "../presets/types";
import { DEFAULT_SEPARATOR } from "../text/styled";
import {
  BUILTIN_PALETTES,
  BUILTIN_THEMES,
  createThemeResolutionCache,
  defaultPalette,
  defaultTheme,
  detectThemeSelection,
  overrideTheme,
  resolveTheme,
} from "../themes";
import type { ThemeResolutionCache } from "../themes";
import { recordTheme } from "./themeOverrides";
import { deepFreeze, isDeepFrozen } from "../platform/primitives";
import { carryDescriptorMarks, settleAuthoredKeys, settleWrittenAt } from "./types";
import type {
  Config,
  ConfigScope,
  LayoutConfig,
  AgentPanelConfig,
  RawObject,
  WidgetDescriptor,
} from "./types";

const line = (...entries: Array<string | WidgetDescriptor>) =>
  entries.map((entry) => (typeof entry === "string" ? { type: entry } : { ...entry }));

function defaultAgentPanel(): AgentPanelConfig {
  // The base row stays compact; the bar is authored where the row has room for it. Breakpoints
  // repeat complete rows, so the 120-column row authors it again.
  const contextBar: WidgetDescriptor = { type: "context", style: "bar" };
  return {
    line: line("status", "identity", "description", "spacer", "context"),
    breakpoints: [
      {
        min_width: 80,
        line: line("status", "identity", "description", "model", "spacer", contextBar, "elapsed"),
      },
      {
        min_width: 120,
        line: line(
          "status",
          "identity",
          "description",
          "model",
          "effort",
          "spacer",
          contextBar,
          "elapsed",
        ),
      },
    ],
  };
}

/**
 * Whether layer zero emits colour.
 *
 * The no-color.org contract treats every non-empty value, `0` included, as an opt-out. This
 * is only layer zero so a later authored `color` statement remains the more specific intent.
 */
export function defaultColorEnabled(runtime: PlatformRuntime): boolean {
  const noColor = runtime.env("NO_COLOR");
  return noColor === undefined || noColor.length === 0;
}

/** Layer zero before the cascade applies its runtime-dependent automatic selection. */
export function defaultConfig(): Config {
  return {
    color: true,
    separator: DEFAULT_SEPARATOR,
    theme: {
      ...defaultTheme,
      icons: { ...defaultTheme.icons },
    },
    palette: { ...defaultPalette },
    authoredTheme: { palette: {}, slots: {}, glyphs: {} },
    lines: [
      [
        { type: "model" },
        { type: "cwd" },
        { type: "git" },
        { type: "sandbox" },
        { type: "spacer", flex: true },
        { type: "tool_confirmation" },
        { type: "execution_mode" },
        { type: "agent_state" },
      ],
      [
        { type: "context", style: "bar" },
        { type: "usage" },
        { type: "spacer", flex: true },
        { type: "counters" },
      ],
    ],
    agentPanel: defaultAgentPanel(),
  };
}

let defaultAgentPanelCache: AgentPanelConfig | undefined;
function sharedDefaultAgentPanel(): AgentPanelConfig {
  return (defaultAgentPanelCache ??= deepFreeze(defaultAgentPanel()));
}
const EMPTY_AUTHORED_THEME: Config["authoredTheme"] = deepFreeze({
  palette: {},
  slots: {},
  glyphs: {},
});

/**
 * Fast structural clone for plain config tables and arrays.
 *
 * Avoids `structuredClone` serialization overhead on hot config resolution paths while preserving
 * primitive values and deeply frozen leaf objects (e.g. `Color`).
 */
function clone<T>(value: T): T {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    const out: Array<unknown> = [];
    for (const item of value) {
      out.push(clone(item));
    }
    return out as T;
  }
  const out: Record<string, unknown> = {};
  for (const key in value) {
    if (Object.hasOwn(value, key)) {
      out[key] = clone((value as Record<string, unknown>)[key]);
    }
  }
  return out as T;
}

/**
 * Copy one descriptor, keeping the authored-key mark `structuredClone` drops, and the
 * written-at mark beside it.
 *
 * The mark is symbol-keyed, which is what keeps it invisible to everything downstream, and
 * `structuredClone` is part of "everything downstream". A layout a scope installs must still
 * remember which of its keys the author wrote, or `[widgets.<type>]` would overwrite them.
 */
function cloneDescriptor(descriptor: WidgetDescriptor): WidgetDescriptor {
  const copy = clone(descriptor);
  carryDescriptorMarks(descriptor, copy);
  return copy;
}

/**
 * Copy a grid, descriptor by descriptor, and nothing more.
 *
 * No `flex` is written onto a descriptor that did not state one: whether a widget absorbs the
 * row's slack is the compositor's rule (`src/statusline/layout.ts`'s `isSpacer`), stated once, and
 * a copy of its answer here would be a second statement that `config show` prints as authored.
 */
function cloneRows(
  rows: ReadonlyArray<ReadonlyArray<WidgetDescriptor>>,
): Array<Array<WidgetDescriptor>> {
  return rows.map((row) => row.map(cloneDescriptor));
}

/**
 * Install a complete layout: base rows, and the breakpoints that replace them wholesale.
 *
 * Breakpoints are deleted and re-added rather than merged because a layout is one intent: a
 * scope that hands over new rows has not agreed to keep an earlier scope's wide-terminal
 * variants of rows that no longer exist.
 */
function applyLayout(
  config: Config,
  lines: Array<Array<WidgetDescriptor>>,
  breakpoints: LayoutConfig["breakpoints"],
): void {
  config.lines = cloneRows(lines);
  const layout = { ...config.layout };
  delete layout.breakpoints;
  if (breakpoints) {
    layout.breakpoints = breakpoints.map((entry) => ({
      min_width: entry.min_width,
      lines: cloneRows(entry.lines),
    }));
  }
  config.layout = layout;
}

/**
 * Resolve the merged theme record into the theme and palette a render paints from.
 *
 * Once, after every scope: `name` selects a theme (absent means `auto`), the merged token
 * overrides land on its palette, the slots are synthesized from that palette, and the merged slot
 * overrides go on top. A record with no overrides is the selected theme itself, so a render that
 * authored no theme synthesizes nothing.
 */
function applyTheme(config: Config, runtime: PlatformRuntime, themes: ThemeResolutionCache): void {
  const record = config.authoredTheme;
  const resolution = overrideTheme(resolveTheme(record.name, runtime, themes), {
    palette: record.palette,
    slots: record.slots,
    iconPack: record.iconPack,
    glyphs: record.glyphs,
  });
  config.theme = isDeepFrozen(resolution.theme) ? resolution.theme : clone(resolution.theme);
  config.palette = isDeepFrozen(resolution.palette)
    ? resolution.palette
    : clone(resolution.palette);
}

/**
 * Apply one scope: everything a `config.toml` scope may set, whether `config.toml` or a preset
 * wrote it.
 *
 * The order inside a scope decides nothing, because each statement sets a different member; what
 * decides is the order of the scopes, which the caller's list carries. A scope that writes its own
 * rows overrules a preset it also selected because the preset's scopes come earlier in that list,
 * and a hand-written task row replaces the preset's wholesale for the same reason. `layout.preset`
 * is not read here: the engine has already put the scopes it selects into the list. The scope's
 * `[widgets.<type>]` table is not applied here either; see {@link mergeWidgetDefaults}.
 */
function applyScope(config: Config, scope: ConfigScope): void {
  if (scope.color !== undefined) {
    config.color = scope.color;
  }
  if (scope.layout?.drop_marker_only_rows !== undefined) {
    config.layout = { ...config.layout, drop_marker_only_rows: scope.layout.drop_marker_only_rows };
  }
  if (scope.separator !== undefined) {
    config.separator = scope.separator;
  }
  if (scope.powerline !== undefined) {
    config.powerline = clone(scope.powerline);
  }
  if (scope.theme !== undefined) {
    config.authoredTheme = recordTheme(config.authoredTheme, scope.theme);
  }
  if (scope.layout?.lines) {
    applyLayout(config, scope.layout.lines, scope.layout.breakpoints);
  }
  if (scope.agent_panel) {
    config.agentPanel = clone(scope.agent_panel);
  }
}

/**
 * Fold every scope's `[widgets.<type>]` into one table, in list order: agent over global, and each
 * scope's own over the table its selected preset carries, because the preset's scopes come first.
 *
 * Key by key, not table by table: `[widgets.git] fg = "palette.accent"` at global scope and
 * `[agents.claude.widgets.git] bold = true` are two statements about `git`, and the agent has not
 * withdrawn the colour by naming the weight. This is the same rule the rest of the cascade
 * follows for every other key, restated here because tables merge and layouts replace. A preset's
 * table goes in where the preset does, at the bottom of the scope that selected it.
 */
function mergeWidgetDefaults(scopes: ReadonlyArray<ConfigScope>): MergedWidgetDefaults {
  const values: Record<string, Record<string, unknown>> = {};
  const from: Record<string, Record<string, ConfigScope>> = {};
  for (const scope of scopes) {
    for (const [type, entry] of Object.entries(scope.widgets ?? {})) {
      values[type] = { ...values[type], ...entry };
      const origins = (from[type] ??= {});
      for (const key of Object.keys(entry)) {
        origins[key] = scope;
      }
    }
  }
  return { values, from };
}

/** The folded `[widgets.<type>]` table, and the scope whose table wrote each key's winning value. */
interface MergedWidgetDefaults {
  readonly values: Record<string, Record<string, unknown>>;
  readonly from: Record<string, Record<string, ConfigScope>>;
}

/**
 * One grid descriptor: as the grid wrote it, as the `[widgets.<type>]` tables left it, and which of
 * its keys a table set, each with the scope whose table set it. A descriptor no table reached is
 * the same descriptor twice, with nothing supplied.
 */
interface WidgetDefaultsSite {
  readonly written: WidgetDescriptor;
  readonly merged: WidgetDescriptor;
  /** The keys the table set, in the order the merged table holds them. */
  readonly supplied: ReadonlyMap<string, ConfigScope>;
  /** Where the walker read the descriptor, as a path in {@link grid}'s scope, when it was read. */
  readonly writtenAt?: string;
  /** The scope whose `layout.lines` installed the grid, or none for the default grid. */
  readonly grid?: ConfigScope;
}

/**
 * Apply the widget-defaults table to the grid the fold produced, and settle provenance.
 *
 * Runs after every scope because the widget-defaults table's precedence cuts across scopes: a
 * `layout` descriptor the author wrote in the *global* scope still outranks the *agent* scope's
 * table, so there is no point in the fold at which a scope could apply its own table and be right.
 *
 * Unconditional, table or no table, because it is also where the authored-key mark comes off.
 * Skipping this pass when nobody authored a table would leave a symbol-keyed property on a
 * descriptor a renderer can see, which is the one thing the mark's design is not allowed to do.
 */
function applyWidgetDefaults(
  config: Config,
  defaults: MergedWidgetDefaults,
  observe?: (site: WidgetDefaultsSite) => void,
): void {
  const settle = (descriptor: WidgetDescriptor): WidgetDescriptor => {
    const authored = settleAuthoredKeys(descriptor);
    const writtenAt = settleWrittenAt(descriptor);
    const type = descriptor.type;
    const entry = defaults.values[type];
    if (!entry) {
      observe?.({ written: descriptor, merged: descriptor, supplied: new Map(), writtenAt });
      return descriptor;
    }
    const next = { ...descriptor };
    const supplied = new Map<string, ConfigScope>();
    for (const [key, value] of Object.entries(entry)) {
      // A key the author wrote on this descriptor is the more specific intent and stands. A key a
      // preset or the default grid contributed is inherited, and inheriting is what the table
      // exists to redirect.
      if (authored?.has(key)) {
        continue;
      }
      (next as unknown as RawObject)[key] = clone(value);
      if (observe) {
        const origin = defaults.from[type]?.[key];
        if (origin !== undefined) {
          supplied.set(key, origin);
        }
      }
    }
    observe?.({ written: descriptor, merged: next, supplied, writtenAt });
    return next;
  };
  const settleRows = (rows: Array<Array<WidgetDescriptor>>): Array<Array<WidgetDescriptor>> =>
    rows.map((row) => row.map(settle));

  config.lines = settleRows(config.lines ?? []);
  if (config.layout?.breakpoints) {
    config.layout = {
      ...config.layout,
      breakpoints: config.layout.breakpoints.map((entry) => ({
        ...entry,
        lines: settleRows(entry.lines),
      })),
    };
  }
}

/**
 * Fold the scopes over the defaults and return the frozen result.
 *
 * @param scopes - Broadest first. The authored order is the global scope's selected preset's
 *   scopes, the global scope, then the agent scope's selected preset's scopes and the agent scope.
 * @param runtime - Supplies the environment a named theme may have to be looked up in.
 * @param themes - The resolution's theme cache. The authored path passes the one its validation
 *   already filled, so a custom theme file is read once; otherwise a fresh one.
 */
export function cascade(
  scopes: ReadonlyArray<ConfigScope>,
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
  themes: ThemeResolutionCache = createThemeResolutionCache(),
): Config {
  const hasLinesScope = scopes.some((scope) => scope.layout?.lines !== undefined);
  const config: Config = {
    color: defaultColorEnabled(runtime),
    separator: DEFAULT_SEPARATOR,
    theme: defaultTheme,
    palette: defaultPalette,
    authoredTheme: EMPTY_AUTHORED_THEME,
    lines: hasLinesScope ? [] : defaultConfig().lines,
    agentPanel: sharedDefaultAgentPanel(),
  };
  for (const scope of scopes) {
    applyScope(config, scope);
  }
  // One theme resolution, after every scope has had its say about every theme key, so a
  // `palette.<token>` a descriptor names resolves at render against the merged palette. The cache
  // is the one the authored path's validation already filled, so a custom theme file is read once.
  applyTheme(config, runtime, themes);
  applyWidgetDefaults(config, mergeWidgetDefaults(scopes));
  return deepFreeze(config);
}

/**
 * Hand each grid descriptor, and what the `[widgets.<type>]` tables did to it, to `visit`, folding
 * the scopes as {@link cascade} does.
 *
 * The fold is {@link cascade}'s own, scope by scope through {@link applyScope}, so which grid the
 * tables land on and which keys they may set is answered once. Nothing here resolves a theme or
 * freezes, because nothing here is rendered: it is the authored path's `config validate` asking
 * what each table did to each descriptor, so that the widget's own check can judge the result.
 */
export function visitWidgetDefaults(
  scopes: ReadonlyArray<ConfigScope>,
  visit: (site: WidgetDefaultsSite) => void,
): void {
  const config = defaultConfig();
  let grid: ConfigScope | undefined;
  for (const scope of scopes) {
    applyScope(config, scope);
    // `applyScope` installs a scope's layout exactly when it carries rows.
    if (scope.layout?.lines) {
      grid = scope;
    }
  }
  applyWidgetDefaults(config, mergeWidgetDefaults(scopes), (site) => visit({ ...site, grid }));
}

/**
 * A preset as it applies to one agent's render: its root scope, then its `agents.<agent>` scope,
 * folded the way `config.toml`'s global and agent scopes fold. Its other agents' scopes say nothing
 * about this render.
 */
export function presetScopes(preset: PresetConfig, agent: string): ReadonlyArray<ConfigScope> {
  const agents = preset.agents;
  const agentScope = agents && Object.hasOwn(agents, agent) ? agents[agent] : undefined;
  return agentScope === undefined ? [preset] : [preset, agentScope];
}

const providerDefaults = new Map<string, Config>();

function canonicalBuiltin(name: string): BuiltinPresetName | undefined {
  return Object.hasOwn(BUILTIN_PRESETS, name) ? (name as BuiltinPresetName) : undefined;
}

/**
 * The trusted entry: the same cascade over one built-in preset's scopes, memoized per environment
 * selection, agent, and preset.
 *
 * The trusted-defaults fast path returns this object directly for a missing or empty document,
 * so the memo is what keeps a bare render from rebuilding a configuration that cannot vary. Only
 * an exact canonical built-in name is trusted here; an authored or aliased name goes through
 * PresetEngine, which is the other side of the lazy boundary.
 *
 * The built-in preset table is **not** re-validated on this path, and this path emits no
 * diagnostics: a malformed built-in would travel straight through to a rendered HUD. That is
 * unavoidable, since validating here would mean loading `validateConfigDocument`
 * (`src/config/documentGrammar.ts`) on every bare render, so two tests stand in for the validator
 * that cannot run: `test/presets/presets.test.ts`'s "a built-in's trusted resolution is exactly
 * what the validator would produce" puts every built-in through the authored grammar, and
 * `test/config/cascade.test.ts`'s "the trusted default for '%s' equals the same preset applied
 * through the authored path" proves this shortcut returns exactly what that long way round
 * returns. Both are production safety, not regression cover.
 */
export function resolveTrustedProviderDefault(
  agent: string,
  presetName: string,
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): Config | undefined {
  const builtinName = canonicalBuiltin(presetName);
  if (!builtinName) {
    return undefined;
  }
  // Layer zero depends on two environment facts. Both belong in the identity; otherwise a
  // long-lived host would reuse whichever theme and colour policy its first render detected.
  const themeSelection = detectThemeSelection(runtime).name;
  const colorEnabled = defaultColorEnabled(runtime);
  const key = `${themeSelection}\0${colorEnabled}\0${agent}\0${builtinName}`;
  const cached = providerDefaults.get(key);
  if (cached) {
    return cached;
  }
  const builtin = BUILTIN_PRESETS[builtinName];
  let config: Config;
  if (!builtin.agents && !builtin.widgets && builtin.theme === undefined && builtin.layout?.lines) {
    // Fast path for immutable built-in presets with no per-agent overrides, widget defaults, or
    // theme overrides: reuse the deeply frozen preset subtrees and built-in theme directly instead
    // of cloning every descriptor and re-freezing the graph. Presets that author a theme go
    // through `cascade` so theme resolution stays single-owner.
    const layout: LayoutConfig = {};
    if (builtin.layout.drop_marker_only_rows !== undefined) {
      layout.drop_marker_only_rows = builtin.layout.drop_marker_only_rows;
    }
    if (builtin.layout.breakpoints) {
      layout.breakpoints = builtin.layout.breakpoints;
    }
    config = {
      color: builtin.color ?? colorEnabled,
      separator: builtin.separator ?? DEFAULT_SEPARATOR,
      theme: BUILTIN_THEMES[themeSelection] ?? defaultTheme,
      palette: BUILTIN_PALETTES[themeSelection] ?? defaultPalette,
      authoredTheme: EMPTY_AUTHORED_THEME,
      lines: builtin.layout.lines,
      layout,
      agentPanel: builtin.agent_panel ?? sharedDefaultAgentPanel(),
    };
    if (builtin.powerline !== undefined) {
      config.powerline = builtin.powerline;
    }
    deepFreeze(config);
  } else {
    config = cascade(presetScopes(builtin, agent), runtime);
  }
  providerDefaults.set(key, config);
  return config;
}
