import { isPlainObject } from "../platform/primitives";
import type { PaletteToken } from "../themes/slots";
import type { SemanticPalette, Theme, ThemeIcons, ThemeSlot } from "../themes/types";

/**
 * Preset used when `resolve` is asked about an `agent` absent from the caller's
 * `providerDefaults` map: no `ProviderAdapter` is in scope to ask, so there is no fact to derive
 * from. Every registered agent is present in the map every production caller passes (see
 * `providers/defaults.ts`); this constant only fires for an agent id that map doesn't recognize.
 * `validate` never reads the map, so it never hits this fallback, even on a `ConfigEngine`
 * built with no map at all. It is a fallback for the absence of a provider, not a restatement of
 * any provider's declared default.
 */
export const UNMAPPED_AGENT_FALLBACK_PRESET = "default";

/** A table by its string keys, with values of any type: the shape {@link isTable} admits. */
export type RawObject = Record<string, unknown>;

/**
 * Whether `value` is a TOML table: a plain object, or one built with a null prototype.
 *
 * The one statement of the config grammar's "is a table", shared by every config module. Being a
 * non-null, non-array object is not enough: `Bun.TOML.parse` returns a TOML date or time as a
 * `Temporal` object, which no setting takes, and which must be refused as the value it is rather
 * than read as an empty table. `ConfigStore` builds its documents with a null prototype.
 */
export function isTable(value: unknown): value is RawObject {
  return isPlainObject(value);
}

/**
 * One `[theme]` table, as validated: the selected theme's `name`, palette-token overrides at the
 * top of the table, the icon pack under `icons`, per-slot overrides under `slots`, and per-glyph
 * overrides under `glyphs`. Every value is the authored string; the cascade merges these key by
 * key across layers and synthesizes once.
 *
 * The table is the only spelling: a bare `theme = "<name>"` string is an error. A custom
 * theme file is the same table without `name`, written at the file's root.
 * Only keys the grammar accepted, holding values of the type it accepted, are here.
 */
export type AuthoredTheme = {
  readonly name?: string;
  readonly icons?: string;
  readonly slots?: Readonly<Partial<Record<ThemeSlot, string>>>;
  readonly glyphs?: Readonly<Partial<ThemeIcons>>;
} & Readonly<Partial<Record<PaletteToken, string>>>;

/**
 * The text of a configuration document, or a read failure, already observed by the outer
 * `ConfigEngine`, which always performs the one read of the configuration document. The authored
 * engine never reads that document itself, so a read failure is kept as a diagnostic.
 */
export type AuthoredConfigSource =
  | Extract<ConfigSource, { kind: "document" }>
  | { readonly kind: "read-error"; readonly path: string; readonly error: unknown };

/**
 * Surfaces {@link Theme}, the synthesized render slots, through the configuration API because a
 * resolved {@link Config} carries it.
 */
export type { Theme };

/**
 * Carries powerline choices authored by configuration or preset layers. The presentation grammar
 * validates authored keys and values before the cascade copies them into resolved configuration.
 */
export interface PowerlineConfig {
  enabled?: boolean;
  /** Cap shape drawn between segments. See `POWERLINE_CAPS` for the glyph each selects. */
  style?: "slant" | "round" | "rect" | (string & {});
  /** Swap each segment's own foreground and background. */
  invert_bg?: boolean;
  /**
   * When to give up on cap glyphs and use the plain separator instead.
   *
   * `auto` (default) falls back when the active icon set is pure ASCII or icons are off, since
   * both say the terminal has no patched font. `never` trusts the font; `always` forces the
   * plain separator, the escape hatch for a preset that enables powerline against your wishes.
   */
  fallback?: "auto" | "always" | "never" | (string & {});
}

/**
 * Holds resolved layout policy outside the base grid. The authored configuration validator checks
 * row-retention policy, while the presentation grammar validates complete breakpoint layouts.
 */
export interface LayoutConfig {
  /** Complete LineLayout replacements activated at or above their minimum terminal width. */
  breakpoints?: Array<LayoutBreakpoint>;
  /**
   * Whether to drop a row after degradation leaves it with only the drop marker.
   *
   * `auto` (the default) omits that row because it has no remaining reading. `always` makes the
   * omission explicit; `never` retains the marker-only row for users who prefer to see every
   * dropped category.
   */
  drop_marker_only_rows?: "auto" | "always" | "never" | (string & {});
}

/**
 * Represents a complete HUD layout replacement authored in a configuration or preset. The
 * presentation grammar validates its width and rows before the cascade installs it.
 */
export interface LayoutBreakpoint {
  min_width: number;
  lines: Array<Array<WidgetDescriptor>>;
}

/**
 * Represents a complete native task-row replacement authored under Claude configuration. The task
 * presentation grammar validates its width and descriptors before the cascade installs it.
 */
interface AgentPanelBreakpoint {
  min_width: number;
  line: Array<WidgetDescriptor>;
}

/**
 * Carries Claude's resolved native agent-panel row, separate from the main multi-line HUD. The
 * cascade produces it from task-row data accepted by the task presentation grammar.
 */
export interface AgentPanelConfig {
  line: Array<WidgetDescriptor>;
  breakpoints?: Array<AgentPanelBreakpoint>;
}

/**
 * Describes one widget placement authored by a default grid, preset, or configuration layout.
 * Catalog-backed presentation validation checks authored descriptors before they reach the
 * configuration cascade.
 */
export interface WidgetDescriptor {
  type: string;
  style?: string;
  width?: number;
  depth?: number;
  /** `git`: append the dirty marker. The working tree is read either way; this only hides it. */
  dirty?: boolean;
  /**
   * `git`: append the ahead/behind count, the changed-file tally, or both. `off` (the default)
   * leaves the widget to the branch and its dirty marker alone.
   */
  stats?: "off" | "ahead_behind" | "stats" | "both" | (string & {});
  /** `usage`: how to spell a reset instant. */
  reset?: string;
  /**
   * `counters`: which counters render, by name. Absent means all of them: a grid that asks for
   * `counters` has already said it wants the counters, so the list narrows rather than enables.
   * Allowed: `subagents`, `tasks`, `pending_input`, `artifacts`, `memory`, `rules`, `mcp`, `hooks`.
   */
  include?: Array<string>;
  command?: string;
  text?: string;
  /**
   * `text`: the template to render, as literal text with `{field}` or `{field|formatter}` holes
   * over the closed vocabulary in `src/widgets/templateFields.ts`. `{{` and `}}` are literal
   * braces.
   */
  template?: string;
  flex?: boolean;
  format?: string;
  /** Data scope for widgets that support request/session readings. */
  scope?: string;
  bold?: boolean;
  italic?: boolean;
  fg?: string;
  bg?: string;
  priority?: number;
  icon?: boolean;
  /** `repo`, `added_dirs`: wrap what the widget names in an OSC 8 link. */
  hyperlink?: boolean;
  /** Draw the widget's secondary tier in a distinct colour. `false` collapses it to one tier. */
  detail?: boolean;
  /** Colour of that secondary tier. Defaults to the active theme's `detail`. */
  detail_fg?: string;
  /**
   * Whether finished entries carry a done-marker. `auto` (the default) shows one only when the
   * widget also has an entry still running, so the marker distinguishes rather than repeats.
   */
  marker?: "auto" | "always" | "never" | (string & {});
  /** Maximum entries the widget renders before it summarizes the remainder. */
  limit?: number;
  /** `command` widgets: arguments after the executable, each single-quoted before `sh -c` runs it. */
  args?: Array<string>;
  /** `script` widgets: the shell source to run. Falls back to `command`. */
  script?: string;
  /** Seconds a `command`/`script` reading stays fresh before a refresh is started. */
  interval?: number;
  /**
   * Milliseconds a `command`/`script` widget may block the render for a fresh reading. `0` (the
   * default) never blocks: the cached value renders and the refresh lands on the next render.
   */
  timeout_ms?: number;
  /**
   * Keep a `command`/`script` widget's output verbatim instead of stripping ANSI and control
   * sequences from it. Only for a command whose colour you control.
   */
  raw?: boolean;
  /**
   * Trim leading and trailing whitespace from a `command`/`script` widget's output. Defaults to
   * `true`; set to `false` to strip only a trailing newline and preserve alignment padding.
   */
  trim?: boolean;
}

/**
 * What the layers authored about the theme, merged key by key: the provenance `config show` prints.
 *
 * Every value is the string as written, never the colour it parses to, so the printed document says
 * what its author said. The last layer to set a key wins that key alone: a later `name`
 * replaces the selected theme and nothing else, so an earlier token or slot override survives it.
 * Built-in themes and presets are not expanded here; a document that authored no theme records
 * nothing, and `name` is present only if some layer, a preset's included, set it.
 */
export interface AuthoredThemeRecord {
  /** The last `name` any layer set. Absent selects `auto`. */
  readonly name?: string;
  /** Palette-token overrides from the top of `[theme]`. */
  readonly palette: Readonly<Partial<Record<PaletteToken, string>>>;
  /** Slot overrides from `[theme.slots]`. */
  readonly slots: Readonly<Partial<Record<ThemeSlot, string>>>;
  /** The last icon pack a layer named with `icons = "<pack>"`. */
  readonly iconPack?: string;
  /** Glyph overrides from `[theme.glyphs]`, merged glyph by glyph and applied over the pack. */
  readonly glyphs: Readonly<Partial<ThemeIcons>>;
}

/**
 * Resolved configuration.
 *
 * There is no widget on/off ladder here: a widget renders if and only if it is in `lines`, and
 * every sub-option lives on its `WidgetDescriptor`. `color` is the one global boolean
 * because it is not about any single widget: it is whether the terminal gets escapes at all.
 * The configuration cascade produces this shape from trusted built-in data or, for authored
 * documents, only after the configuration and presentation validators accept the selected layers.
 */
export interface Config {
  color: boolean;
  separator?: string;
  powerline?: PowerlineConfig;
  layout?: LayoutConfig;
  agentPanel?: AgentPanelConfig;
  theme: Theme;
  /**
   * The nine semantic tokens behind `theme`'s slots, kept so widgets can
   * reference roles (`palette.surface`) rather than only the synthesized slots. It is the merged
   * palette: the selected theme's, with every authored token override on top.
   */
  palette: SemanticPalette;
  /** What the layers authored about `theme` and `palette`, before resolution. */
  authoredTheme: AuthoredThemeRecord;
  lines: Array<Array<WidgetDescriptor>>;
}

/**
 * Per-type descriptor defaults, as data: widget type to the keys `[widgets.<type>]` set.
 *
 * `unknown` rather than a narrowed value type because every value here has already been checked
 * against the same {@link WidgetDescriptor} key specs the grid uses: `resolveWidgetDefaults`
 * (`src/config/widgetDefaults.ts`) is the only producer, and it returns `null` rather than a
 * table when anything in it failed. Re-typing the values would be a second statement of a grammar
 * that is stated once. Internal: no renderer sees this, and no `Config` member carries it.
 */
type WidgetDefaultsEntry = Readonly<Record<string, unknown>>;
/**
 * Maps normalized widget type names to defaults produced by the widget-defaults validator for the
 * configuration cascade.
 */
export type WidgetDefaultsTable = Readonly<Record<string, WidgetDefaultsEntry>>;

/**
 * One validated scope of a configuration document, in the shape `config.toml` writes it.
 *
 * The one shape a scope has once the document walker (`validateConfigDocument`) has read it: the
 * global scope and each `agents.<agent>` scope of `config.toml`, each scope of a custom preset, and
 * each scope of a built-in preset table, which is stored in it. `cascade` folds an ordered list of
 * these, so a preset's scopes and the scopes that select it are applied the same way.
 *
 * Every member is a value the grammar accepted: descriptors are tables carrying only the keys their
 * author wrote (and, for `config.toml`, the authored-key mark saying which), `theme` is the validated
 * table, `widgets` is keyed by lowercased type, and the task row is one row with its breakpoints.
 * Nothing downstream re-reads the table the scope was written as.
 *
 * `layout.preset` is the scope's layout intent when it selects a preset rather than writing rows:
 * the name as written. Only `config.toml` writes it; in a preset file it is an error, so a preset's
 * scopes never carry it. `agent_panel` is accepted only under `agents.claude`, which is
 * the walker's rule, not this type's.
 */
export interface ConfigScope {
  readonly color?: boolean;
  readonly separator?: string;
  readonly theme?: AuthoredTheme;
  readonly powerline?: PowerlineConfig;
  readonly layout?: {
    readonly preset?: string;
    readonly lines?: Array<Array<WidgetDescriptor>>;
    readonly breakpoints?: LayoutConfig["breakpoints"];
    readonly drop_marker_only_rows?: LayoutConfig["drop_marker_only_rows"];
  };
  readonly widgets?: WidgetDefaultsTable;
  readonly agent_panel?: AgentPanelConfig;
}

/**
 * Which keys on a descriptor the author wrote by hand, for the length of one cascade.
 *
 * `[widgets.<type>]` (a selected preset's own table included) sits above the rows a preset or the
 * default grid contributed and below what the author wrote in a `config.toml` `layout` table, so
 * the cascade has to tell the two apart.
 *
 * Three mechanisms were available: a side table keyed by descriptor identity, a wrapper type
 * carried through the fold, or this. Identity loses immediately: `applyLayout` `structuredClone`s
 * every row it installs, so the object the table was keyed by is not the object that reaches the
 * end of the fold. A wrapper means every function in `cascade.ts` that touches a descriptor gains
 * a shape to unwrap, for a fact that matters in exactly one pass. A symbol-keyed mark is invisible
 * to `Object.keys`, to `JSON.stringify`, to `structuredClone`, and to `deepFreeze`'s
 * `Object.values` walk, so nothing downstream has to know it existed; the cost is that it travels
 * *on* the descriptor, which is why {@link settleAuthoredKeys} strips it and why the widget-defaults
 * pass in `cascade.ts` is unconditional rather than skipped when no table was authored.
 *
 * `Symbol`, not `Symbol.for`: a registry key is reachable by name from anywhere, and this is
 * reachable only through the functions below.
 */
const AUTHORED_KEYS = Symbol("agent-statusbar.authoredDescriptorKeys");

/**
 * Where the walker read a grid descriptor, as a path in its own scope (`$.layout.lines[0][1]`),
 * for the length of one cascade.
 *
 * The same mechanism as {@link AUTHORED_KEYS}, for the same reason, and set on a preset's rows as
 * well as on `config.toml`'s. A widget's own check runs on a descriptor as written, before any
 * `[widgets.<type>]` table reaches it; `judgeWidgetDefaults` runs it again on the merged
 * descriptor, and this is how `checkWidgetDefaults` finds the as-written finding a table repaired.
 * Breakpoints are sorted by width as they are read, so the resolved position is not the written one.
 */
const WRITTEN_AT = Symbol("agent-statusbar.descriptorWrittenAt");

interface MarkedDescriptor {
  [AUTHORED_KEYS]?: ReadonlySet<string>;
  [WRITTEN_AT]?: string;
}

/** Records the keys an author literally wrote on this descriptor. */
export function markAuthoredKeys(descriptor: WidgetDescriptor, keys: Iterable<string>): void {
  (descriptor as MarkedDescriptor)[AUTHORED_KEYS] = new Set(keys);
}

/**
 * Records where the walker read this descriptor, as a path in its own scope.
 *
 * Not enumerable, unlike the authored-key mark: it is on every row the walker reads, a preset's
 * included, so a walked row still equals the row as written, and a spread copy leaves it behind.
 */
export function markWrittenAt(descriptor: WidgetDescriptor, path: string): void {
  Object.defineProperty(descriptor, WRITTEN_AT, { value: path, configurable: true });
}

/** Copies both marks onto a descriptor `structuredClone` has just stripped them from. */
export function carryDescriptorMarks(from: WidgetDescriptor, to: WidgetDescriptor): void {
  const marked = from as MarkedDescriptor;
  const keys = marked[AUTHORED_KEYS];
  if (keys) {
    (to as MarkedDescriptor)[AUTHORED_KEYS] = keys;
  }
  const writtenAt = marked[WRITTEN_AT];
  if (writtenAt !== undefined) {
    markWrittenAt(to, writtenAt);
  }
}

/**
 * Reads the mark off a descriptor and removes it, in one step.
 *
 * One step because there is no legitimate second reader: the widget-defaults pass asks which keys
 * it must not overwrite and hands back a descriptor that no longer carries the answer. A separate
 * `stripAuthoredKeys` would be a way to forget to call it.
 */
export function settleAuthoredKeys(descriptor: WidgetDescriptor): ReadonlySet<string> | undefined {
  const marked = descriptor as MarkedDescriptor;
  const keys = marked[AUTHORED_KEYS];
  if (keys) {
    delete marked[AUTHORED_KEYS];
  }
  return keys;
}

/** Reads where the walker read this descriptor and removes the mark, in one step, as above. */
export function settleWrittenAt(descriptor: WidgetDescriptor): string | undefined {
  const marked = descriptor as MarkedDescriptor;
  const writtenAt = marked[WRITTEN_AT];
  if (writtenAt !== undefined) {
    delete marked[WRITTEN_AT];
  }
  return writtenAt;
}

/**
 * Distinguishes errors from warnings. An error anywhere in the document makes
 * `ConfigReport.valid` false, while only errors in the global or active-agent scope force
 * resolution to fall back; warnings leave the resolved configuration in place.
 */
type ConfigDiagnosticSeverity = "error" | "warning";

/**
 * Attaches source and configuration scope to a validator finding so engine callers can report the
 * exact authored location.
 */
export interface ConfigDiagnostic {
  code: string;
  severity: ConfigDiagnosticSeverity;
  source: string;
  scope: "global" | `agent:${string}`;
  path: string;
  message: string;
}

/**
 * Selects either a path for the configuration engine to read or TOML content supplied directly by
 * a caller. The path labels diagnostics in both forms.
 */
export type ConfigSource =
  | { kind: "path"; path: string }
  | { kind: "document"; path: string; content: string };

/**
 * Reports the frozen configuration chosen by the engine and diagnostics for the active agent.
 * `usedFallback` records whether resolution returned the provider default instead of applying the
 * authored layers, either because active diagnostics contain an error or because the selected
 * preset failed to normalize.
 */
export interface ConfigResolution {
  config: Config;
  diagnostics: ReadonlyArray<ConfigDiagnostic>;
  usedFallback: boolean;
  source: string;
}

/**
 * Reports whole-document validation without selecting an agent-specific configuration cascade.
 * `valid` is false exactly when validation produced an error-severity diagnostic. `authored` is
 * set by `ConfigEngine.validate`, to true, exactly when it found an authored document to validate;
 * it is absent when nothing is at the path, the file there is empty or only whitespace, or there is
 * no path at all. A report from `validateAuthoredConfig` called directly never carries it.
 */
export interface ConfigReport {
  valid: boolean;
  diagnostics: ReadonlyArray<ConfigDiagnostic>;
  source: string;
  authored?: true;
}
