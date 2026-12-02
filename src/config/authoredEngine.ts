import { holdsPathSeparator } from "./namedFileSearch";
import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { findPreset } from "../presets";
import { PROVIDER_DEFAULT_PRESETS } from "../providers/defaults";
import type { PresetConfig, PresetResolution, ResolvedPreset } from "../presets";
import {
  createThemeResolutionCache,
  lookupTheme,
  THEME_IN_PROCESS_NAMES,
  themeFileNames,
} from "../themes";
import type { ThemeFileFailureReason, ThemeLookup, ThemeResolutionCache } from "../themes";
import { closestName } from "../text/closestName";
import { cascade, presetScopes, visitWidgetDefaults } from "./cascade";
import { createFinding } from "./finding";
import { validateConfigDocument } from "./documentGrammar";
import type {
  DocumentRules,
  DocumentScope,
  DocumentValidation,
  ScopeSelections,
} from "./documentGrammar";
import { judgeWidgetDefaults } from "./widgetDefaults";
import { deepFreeze } from "../platform/primitives";
import { isTable, UNMAPPED_AGENT_FALLBACK_PRESET } from "./types";
import type {
  AuthoredConfigSource,
  Config,
  ConfigDiagnostic,
  ConfigReport,
  ConfigResolution,
  ConfigScope,
  RawObject,
} from "./types";

/** Where one scope's keys were written: the file, the scope that applies it, and its base path. */
interface ScopeOrigin {
  readonly source: string;
  readonly scope: ConfigDiagnostic["scope"];
  readonly basePath: string;
}

/** One agent's scopes in authored order, each with where it was written. */
interface AuthoredOrder {
  readonly scopes: ReadonlyArray<ConfigScope>;
  readonly origins: ReadonlyMap<ConfigScope, ScopeOrigin>;
}

interface LoadedDocument {
  source: string;
  document: RawObject;
  diagnostics: Array<ConfigDiagnostic>;
}

function diagnostic(
  source: string,
  scope: ConfigDiagnostic["scope"],
  pathValue: string,
  code: string,
  message: string,
  severity: ConfigDiagnostic["severity"] = "error",
): ConfigDiagnostic {
  return createFinding({ code, severity, source, scope, path: pathValue, message });
}

function parseDocument(content: string): RawObject {
  if (!content.trim()) {
    return {};
  }
  const parsed: unknown = Bun.TOML.parse(content);
  if (!isTable(parsed)) {
    throw new Error("configuration must be a TOML table");
  }
  return parsed;
}

function loadDocument(source: AuthoredConfigSource): LoadedDocument {
  const selected = source.path;
  const sourceName = selected;
  if (source.kind === "read-error") {
    return {
      source: sourceName,
      document: {},
      diagnostics: [
        diagnostic(
          sourceName,
          "global",
          "$",
          "config.read",
          `Unable to read configuration: ${String(source.error)}`,
        ),
      ],
    };
  }
  try {
    return {
      source: sourceName,
      document: parseDocument(source.content),
      diagnostics: [],
    };
  } catch (error) {
    return {
      source: sourceName,
      document: {},
      diagnostics: [
        diagnostic(
          sourceName,
          "global",
          "$",
          "config.parse",
          `Unable to parse configuration at ${sourceName} as TOML: ${String(error)}`,
        ),
      ],
    };
  }
}

/** Keeps preset selection mutually exclusive with hand-authored layout intent. */
function validateLayoutIntent(
  layout: RawObject,
  scope: DocumentScope,
  diagnostics: Array<ConfigDiagnostic>,
): void {
  if (
    layout.preset !== undefined &&
    (layout.lines !== undefined || layout.breakpoints !== undefined)
  ) {
    diagnostics.push(
      diagnostic(
        scope.source,
        scope.scope,
        `${scope.basePath}.layout`,
        "config.layout.ambiguous",
        "'layout' must contain either 'preset' or hand-written 'lines' with optional 'breakpoints', not both.",
      ),
    );
  }
}

/** Requires an authored preset selection to be a non-empty string. */
function validateLayoutPreset(
  layout: RawObject,
  scope: DocumentScope,
  diagnostics: Array<ConfigDiagnostic>,
): void {
  if (layout.preset !== undefined && (typeof layout.preset !== "string" || !layout.preset.trim())) {
    diagnostics.push(
      diagnostic(
        scope.source,
        scope.scope,
        `${scope.basePath}.layout.preset`,
        "config.preset.type",
        "'layout.preset' must be a non-empty string.",
      ),
    );
  }
}

const THEME_FILE_FAILURES: Record<ThemeFileFailureReason, string> = {
  unreadable: "it cannot be read",
  unparseable: "it is not valid TOML",
  empty: "it sets no theme key",
};

/** Whether a preset resolution is one of the shipped tables (`findPreset` labels them so). */
function isBuiltinPresetSource(source: string): boolean {
  return source.startsWith("<builtin:");
}

/**
 * The theme each scope of a validated preset selects, with the path it was written at in that
 * file: the root scope's first, then each agent scope's in the order the file wrote them.
 */
function presetThemeNames(fragment: PresetConfig): Array<NonNullable<ScopeSelections["theme"]>> {
  const scopes: Array<[ConfigScope, string]> = [[fragment, "$"]];
  for (const [agent, scope] of Object.entries(fragment.agents ?? {})) {
    scopes.push([scope, `$.agents.${agent}`]);
  }
  return scopes.flatMap(([scope, basePath]) =>
    scope.theme?.name === undefined
      ? []
      : [{ name: scope.theme.name, path: `${basePath}.theme.name` }],
  );
}

function activeScopeDiagnostics(
  diagnostics: ReadonlyArray<ConfigDiagnostic>,
  agent: string,
): Array<ConfigDiagnostic> {
  return diagnostics.filter(
    (entry) => entry.scope === "global" || entry.scope === `agent:${agent}`,
  );
}

/**
 * Warns when the configuration one agent's authored order renders has an empty separator and
 * powerline off, so adjacent widgets fuse with nothing between them.
 *
 * Judged on the scopes merged, the way `applyScope` (`src/config/cascade.ts`) folds them: the last
 * scope that wrote `separator` sets it, and the last that wrote a `[powerline]` table replaces the
 * table whole. Neither half alone says anything, since the built-in `powerline` preset empties the
 * separator and turns powerline on, and a scope above it may turn powerline back off. The finding
 * names the key that decided the outcome, so the author sees which line to change. When the first
 * `[powerline]` table after the last scope to turn powerline on left it off, that table decided,
 * wherever it sits against the separator's writer: it is named at its `enabled`, or at the table
 * itself when it wrote no `enabled`. Otherwise nothing turned powerline on, and the last scope to
 * write `separator` is named, at its `separator`.
 */
function emptySeparatorFinding({ scopes, origins }: AuthoredOrder): ConfigDiagnostic | undefined {
  let separator = -1;
  let on = -1;
  let turnedOff = -1;
  scopes.forEach((scope, index) => {
    if (scope.separator !== undefined) {
      separator = index;
    }
    if (scope.powerline === undefined) {
      return;
    }
    if (scope.powerline.enabled === true) {
      on = index;
    } else if (on >= 0 && turnedOff < on) {
      turnedOff = index;
    }
  });
  if (scopes[separator]?.separator !== "") {
    return undefined;
  }
  if (on > turnedOff) {
    return undefined;
  }
  const decider = scopes[turnedOff >= 0 ? turnedOff : separator];
  if (decider === undefined) {
    return undefined;
  }
  const origin = origins.get(decider);
  if (origin === undefined) {
    return undefined;
  }
  const path =
    turnedOff >= 0
      ? `${origin.basePath}.powerline${decider.powerline?.enabled === undefined ? "" : ".enabled"}`
      : `${origin.basePath}.separator`;
  return diagnostic(
    origin.source,
    origin.scope,
    path,
    "presentation.separator.empty",
    "'separator' is empty and powerline is off, so adjacent widgets will render with nothing between them.",
    "warning",
  );
}

/** Judges each agent's authored order, then gives the document's findings with verdicts applied. */
interface WidgetDefaultsCheck {
  judge(order: AuthoredOrder): void;
  findings(diagnostics: ReadonlyArray<ConfigDiagnostic>): Array<ConfigDiagnostic>;
}

const findingKey = (entry: ConfigDiagnostic): string =>
  [entry.source, entry.path, entry.message].join("\0");

/**
 * Runs each widget's own check on the descriptors `[widgets.<type>]` tables merged, one agent's
 * authored order per `judge`, and gives the document's findings with the verdicts applied.
 *
 * A `[widgets.<type>]` entry is a fragment, so its own walk cannot run the check
 * (`validateWidgetOptions`'s `crossField`), and a grid descriptor's walk runs it on the
 * descriptor as written, before any table reaches it. This judges what the render sees: a fault
 * a table brought is reported at the key in that table that brought it, as a template typo
 * written inline is, and an as-written finding a table repaired is withdrawn, unless some agent's
 * grid still holds the descriptor unrepaired. A table for a type no row uses reaches nothing and
 * says nothing: presence is grid membership.
 */
function checkWidgetDefaults(): WidgetDefaultsCheck {
  const introduced = new Map<string, ConfigDiagnostic>();
  // Per descriptor as written: the finding a table withdrew, and whether any agent's grid kept it.
  const withdrawals = new Map<string, { finding?: ConfigDiagnostic; kept: boolean }>();

  return {
    judge(order) {
      visitWidgetDefaults(order.scopes, (site) => {
        const verdict = judgeWidgetDefaults(site.written, site.merged, [...site.supplied.keys()]);
        const grid = site.grid && order.origins.get(site.grid);
        if (grid && site.writtenAt !== undefined) {
          const at = `${grid.basePath}${site.writtenAt.slice(1)}`;
          const location = `${grid.source}\0${at}`;
          const state = withdrawals.get(location) ?? { kept: false };
          if (verdict.withdrawn) {
            state.finding ??= createFinding({
              ...verdict.withdrawn,
              source: grid.source,
              scope: grid.scope,
              path: `${at}${verdict.withdrawn.path.slice(1)}`,
            });
          } else {
            state.kept = true;
          }
          withdrawals.set(location, state);
        }

        if (!verdict.introduced || verdict.by === undefined) {
          return;
        }
        const by =
          verdict.by === "" ? [...site.supplied.values()].at(-1) : site.supplied.get(verdict.by);
        const table = by && order.origins.get(by);
        if (!table) {
          return;
        }
        const finding = createFinding({
          ...verdict.introduced,
          source: table.source,
          scope: table.scope,
          path: `${table.basePath}.widgets.${site.written.type}${verdict.introduced.path.slice(1)}`,
        });
        if (!introduced.has(findingKey(finding))) {
          introduced.set(findingKey(finding), finding);
        }
      });
    },

    findings(diagnostics) {
      const withdrawn = new Set(
        [...withdrawals.values()].flatMap((state) =>
          state.finding && !state.kept ? [findingKey(state.finding)] : [],
        ),
      );
      return [
        ...diagnostics.filter(
          (entry) =>
            entry.code !== "presentation.command.invalid" || !withdrawn.has(findingKey(entry)),
        ),
        ...introduced.values(),
      ];
    },
  };
}

/**
 * What `layout.preset` means in `config.toml`: a selection, which must name something and cannot
 * sit beside a hand-written grid. A preset file gives the same key the opposite meaning
 * (`src/presets/loader.ts`), which is the one rule the two documents do not share.
 */
const CONFIG_DOCUMENT_RULES = {
  markAuthored: true,
  layoutPreset: (layout: RawObject, scope: DocumentScope, diagnostics: Array<ConfigDiagnostic>) => {
    validateLayoutIntent(layout, scope, diagnostics);
    validateLayoutPreset(layout, scope, diagnostics);
  },
} as const satisfies Omit<DocumentRules, "afterScope">;

class AuthoredConfigEngine {
  constructor(
    private readonly runtime: PlatformRuntime = getDefaultPlatformRuntime(),
    private readonly providerDefaults: Readonly<Record<string, string>> = {},
  ) {}

  resolve(agent: string, source: AuthoredConfigSource): ConfigResolution {
    const loaded = loadDocument(source);
    const presetCache = new Map<string, PresetResolution>();
    // One theme cache for validation and the cascade that follows it, so a custom theme file is
    // read once per resolution.
    const themes = createThemeResolutionCache();
    const inspection = this.inspect(loaded, presetCache, themes);
    const diagnostics = activeScopeDiagnostics(inspection.diagnostics, agent);
    const defaultPresetName = this.providerDefaults[agent] ?? UNMAPPED_AGENT_FALLBACK_PRESET;
    // A selected preset is its root scope, then its own `agents.<agent>` scope.
    const scopesFor = (preset: ResolvedPreset) => presetScopes(preset.fragment, agent);
    const fallback = (): Config => {
      const preset = this.resolvePreset(defaultPresetName, presetCache);
      return cascade(preset.status === "resolved" ? scopesFor(preset) : [], this.runtime);
    };
    if (diagnostics.some((entry) => entry.severity === "error")) {
      return {
        config: fallback(),
        diagnostics: deepFreeze(diagnostics),
        usedFallback: true,
        source: loaded.source,
      };
    }

    const order = this.authoredOrder(agent, loaded.source, inspection, presetCache);
    if (!order) {
      return {
        config: fallback(),
        diagnostics: deepFreeze(diagnostics),
        usedFallback: true,
        source: loaded.source,
      };
    }
    const finding = emptySeparatorFinding(order);
    if (finding) {
      diagnostics.push(finding);
    }
    return {
      config: cascade(order.scopes, this.runtime, themes),
      diagnostics: deepFreeze(diagnostics),
      usedFallback: false,
      source: loaded.source,
    };
  }

  validate(source: AuthoredConfigSource): ConfigReport {
    const loaded = loadDocument(source);
    const presetCache = new Map<string, PresetResolution>();
    const inspection = this.inspect(loaded, presetCache, createThemeResolutionCache());
    const diagnostics = this.judgeMerged(loaded.source, inspection, presetCache);
    return {
      valid: !diagnostics.some((entry) => entry.severity === "error"),
      diagnostics: deepFreeze(diagnostics),
      source: loaded.source,
    };
  }

  /**
   * The scopes one agent's configuration folds, in authored order, or `null` when the preset the
   * global scope selects did not resolve.
   *
   * The whole authored order, as data: each scope comes after the scopes of the preset it
   * selected, so a preset applies at the bottom of the scope that names it, beneath every key
   * that scope wrote by hand. `cascade` decides what each scope means; this only says which
   * scopes there are, in which order. A global preset whose fragment sets no `layout.lines` sets
   * presentation only, so the provider default's scopes go first, and the named preset narrows
   * that grid instead of replacing it. With no global preset named, `presetCache` hands back the
   * provider default itself as `firstPreset`, which the identity check keeps from being listed
   * twice.
   */
  private authoredOrder(
    agent: string,
    source: string,
    inspection: DocumentValidation,
    presetCache: Map<string, PresetResolution>,
  ): AuthoredOrder | null {
    const defaultPresetName = this.providerDefaults[agent] ?? UNMAPPED_AGENT_FALLBACK_PRESET;
    const globalScope = inspection.scopes.get("global");
    const agentScope = inspection.scopes.get(`agent:${agent}`);
    const firstPreset = this.resolvePreset(
      globalScope?.layout?.preset ?? defaultPresetName,
      presetCache,
    );
    if (firstPreset.status === "failed") {
      return null;
    }

    const scopes: Array<ConfigScope> = [];
    const origins = new Map<ConfigScope, ScopeOrigin>();
    const add = (scope: ConfigScope, origin: ScopeOrigin): void => {
      scopes.push(scope);
      origins.set(scope, origin);
    };
    // A selected preset is its root scope, then its own `agents.<agent>` scope, each
    // reported against the preset file under the scope that selected it.
    const addPreset = (preset: ResolvedPreset, selector: ConfigDiagnostic["scope"]): void => {
      presetScopes(preset.fragment, agent).forEach((scope, index) =>
        add(scope, {
          source: preset.source,
          scope: selector,
          basePath: index === 0 ? "$" : `$.agents.${agent}`,
        }),
      );
    };

    if (!presetScopes(firstPreset.fragment, agent).some((scope) => scope.layout?.lines)) {
      const providerDefault = this.resolvePreset(defaultPresetName, presetCache);
      if (providerDefault.status === "resolved" && providerDefault !== firstPreset) {
        addPreset(providerDefault, "global");
      }
    }
    addPreset(firstPreset, "global");
    if (globalScope) {
      add(globalScope, { source, scope: "global", basePath: "$" });
    }
    if (agentScope) {
      const agentPreset =
        agentScope.layout?.preset === undefined
          ? undefined
          : this.resolvePreset(agentScope.layout.preset, presetCache);
      if (agentPreset?.status === "resolved") {
        addPreset(agentPreset, `agent:${agent}`);
      }
      add(agentScope, { source, scope: `agent:${agent}`, basePath: `$.agents.${agent}` });
    }
    return { scopes, origins };
  }

  /**
   * The document's findings with what each agent in `providerDefaults` renders merged judged, each
   * printed line once.
   *
   * One walk of the agents: an agent whose active scopes hold an error falls back, and so does one
   * whose global preset does not resolve, so neither renders any of what was authored and neither
   * is judged. Every other agent's authored order is built once and handed to both merged checks,
   * `checkWidgetDefaults` and `emptySeparatorFinding`. Agents are walked in `providerDefaults`
   * order, so a finding two agents share keeps the first agent's scope.
   *
   * `formatConfigFinding` (`src/commands/configFinding.ts`) prints neither scope nor severity,
   * and a preset or theme file named from two scopes is validated once per scope, so the returned
   * findings keep only the first of each `[source, code, path, message]`. That leaves the
   * inspection's findings first, a repeated one under its first scope in document order, then the
   * findings widget defaults introduced, then the empty-separator findings.
   */
  private judgeMerged(
    source: string,
    inspection: DocumentValidation,
    presetCache: Map<string, PresetResolution>,
  ): Array<ConfigDiagnostic> {
    const widgetDefaults = checkWidgetDefaults();
    const separators: Array<ConfigDiagnostic> = [];
    for (const agent of Object.keys(this.providerDefaults)) {
      const active = activeScopeDiagnostics(inspection.diagnostics, agent);
      if (active.some((entry) => entry.severity === "error")) {
        continue;
      }
      const order = this.authoredOrder(agent, source, inspection, presetCache);
      if (!order) {
        continue;
      }
      widgetDefaults.judge(order);
      const separator = emptySeparatorFinding(order);
      if (separator) {
        separators.push(separator);
      }
    }

    const printed = new Map<string, ConfigDiagnostic>();
    for (const entry of [...widgetDefaults.findings(inspection.diagnostics), ...separators]) {
      const key = [entry.source, entry.code, entry.path, entry.message].join("\0");
      if (!printed.has(key)) {
        printed.set(key, entry);
      }
    }
    return [...printed.values()];
  }

  private inspect(
    loaded: LoadedDocument,
    presetCache: Map<string, PresetResolution>,
    themes: ThemeResolutionCache,
  ): DocumentValidation {
    if (loaded.diagnostics.length > 0) {
      return { diagnostics: [...loaded.diagnostics], scopes: new Map() };
    }
    return validateConfigDocument(loaded.document, loaded.source, {
      ...CONFIG_DOCUMENT_RULES,
      // The checks that need the filesystem, in document order beside the walker's own findings.
      // They are handed the names the walker read, whatever else in the scope was wrong, so a
      // scope with an unrelated mistake still hears that the preset or theme it names is missing.
      afterScope: (selections, scope, diagnostics) => {
        this.validatePreset(selections.preset, scope, diagnostics, presetCache, themes);
        this.validateThemeName(selections.theme, scope.source, scope.scope, diagnostics, themes);
      },
    });
  }

  private validatePreset(
    name: string | undefined,
    scope: DocumentScope,
    diagnostics: Array<ConfigDiagnostic>,
    presetCache: Map<string, PresetResolution>,
    themes: ThemeResolutionCache,
  ): void {
    if (name === undefined) {
      return;
    }
    const resolution = this.resolvePreset(name, presetCache);
    for (const entry of resolution.diagnostics) {
      // A finding about a preset file's content already carries the code the same content gets
      // here, at its path in that file. Only a failure to obtain the file is the preset's own.
      const notFound = entry.code === "preset.not_found";
      diagnostics.push(
        createFinding({
          code: notFound
            ? "config.preset.unknown"
            : entry.code.startsWith("preset.")
              ? `config.${entry.code}`
              : entry.code,
          severity: entry.severity,
          source: notFound ? scope.source : entry.source,
          scope: scope.scope,
          path: notFound ? `${scope.basePath}.layout.preset` : entry.path,
          message: entry.message,
        }),
      );
    }
    // A custom preset's theme is a layer like any other, so each name it writes is held to the
    // same rule and reported against the preset file, as its other findings are. Built-ins are
    // trusted: every theme a built-in preset names is a built-in theme.
    if (resolution.status === "resolved" && !isBuiltinPresetSource(resolution.source)) {
      for (const theme of presetThemeNames(resolution.fragment)) {
        this.validateThemeName(theme, resolution.source, scope.scope, diagnostics, themes);
      }
    }
  }

  /**
   * Reports a theme name render would not honour: one that names nothing, or a custom theme file
   * that was found and cannot be used. Render falls back to `auto` for both; authored
   * configuration calls them errors instead, so the author hears about it.
   *
   * A custom theme file's content was judged by the theme rule an inline `[theme]` goes through,
   * and each of its findings is reported here with the file as its source, at its path in the
   * file, and under the scope that named it: an error in it rejects that scope's configuration
   * exactly as the same mistake written inline would.
   */
  private validateThemeName(
    authored: ScopeSelections["theme"],
    source: string,
    scope: ConfigDiagnostic["scope"],
    diagnostics: Array<ConfigDiagnostic>,
    themes: ThemeResolutionCache,
  ): void {
    if (!authored) {
      return;
    }
    const found: ThemeLookup = lookupTheme(authored.name, this.runtime, themes);
    if (found.kind === "file" || found.kind === "invalid") {
      for (const finding of found.findings) {
        diagnostics.push(
          diagnostic(
            found.path,
            scope,
            finding.path,
            finding.code,
            finding.message,
            finding.severity,
          ),
        );
      }
    } else if (found.kind === "not-found") {
      const trimmed = authored.name.trim();
      let message = `Unknown theme '${authored.name}'.`;
      if (holdsPathSeparator(trimmed) && !trimmed.endsWith(".toml")) {
        // A value holding a separator is a direct path only when it ends in `.toml`, and any
        // other one names no theme (`selectNamedFile`), so no near name is what the author meant.
        message += " A direct path must end in '.toml'.";
      } else {
        // The theme catalog's names: `auto` and the built-ins, then the custom stems.
        const suggestion = closestName(trimmed, [
          ...THEME_IN_PROCESS_NAMES,
          ...themeFileNames(this.runtime),
        ]);
        if (suggestion) {
          message += ` Did you mean '${suggestion}'?`;
        }
      }
      diagnostics.push(diagnostic(source, scope, authored.path, "config.theme.unknown", message));
    } else if (found.kind === "unreadable") {
      diagnostics.push(
        diagnostic(
          source,
          scope,
          authored.path,
          "config.theme.unreadable",
          `Unable to load theme file '${found.path}': ${THEME_FILE_FAILURES[found.reason]}${
            found.detail ? ` (${found.detail})` : ""
          }.`,
        ),
      );
    }
  }

  private resolvePreset(
    name: string,
    presetCache: Map<string, PresetResolution>,
  ): PresetResolution {
    const key = name.trim();
    const cached = presetCache.get(key);
    if (cached) {
      return cached;
    }
    const resolution = findPreset(name, this.runtime);
    presetCache.set(key, resolution);
    return resolution;
  }
}

/**
 * Parses and validates authored TOML, resolves the active agent's preset and scopes, and cascades
 * them into a frozen configuration. Any error in the global or active-agent scope returns an
 * atomic provider-default fallback instead of partially applying authored values; diagnostics from
 * unrelated agent scopes do not participate in that resolution.
 */
export function resolveAuthoredConfig(
  runtime: PlatformRuntime,
  providerDefaults: Readonly<Record<string, string>>,
  agent: string,
  source: AuthoredConfigSource,
): ConfigResolution {
  return new AuthoredConfigEngine(runtime, providerDefaults).resolve(agent, source);
}

/**
 * Parses and validates the global scope, every authored agent scope, and their preset references
 * without resolving an agent-specific configuration, then judges each `[widgets.<type>]` table on
 * the descriptors it merges with in every provider's grid, and each provider's merged render for
 * an empty separator with powerline off. Diagnostics are frozen, and the report is valid exactly
 * when no error-severity diagnostic was produced.
 */
export function validateAuthoredConfig(
  runtime: PlatformRuntime,
  source: AuthoredConfigSource,
): ConfigReport {
  return new AuthoredConfigEngine(runtime, PROVIDER_DEFAULT_PRESETS).validate(source);
}
