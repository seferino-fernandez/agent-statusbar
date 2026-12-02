import type { PresetConfig } from "../presets/types";
import { PROVIDER_DEFAULT_PRESETS } from "../providers/defaults";
import { closestName } from "../text/closestName";
import { quotedList } from "../text/format";
import { createFinding } from "./finding";
import { controlCodeIssue, issue } from "./presentationPrimitives";
import type { AuthoredPresentation, PresentationDiagnostic } from "./presentationPrimitives";
import { validatePowerline, validateTheme } from "./themeGrammar";
import { isTable } from "./types";
import type {
  AgentPanelConfig,
  AuthoredTheme,
  ConfigDiagnostic,
  ConfigScope,
  RawObject,
  WidgetDefaultsTable,
} from "./types";
import { resolveWidgetDefaults } from "./widgetDefaults";
import { HUD_GRAMMAR, resolveAgentPanel, resolveLayoutRows, settled } from "./widgetGrammar";

/**
 * Lists the root keys accepted by a configuration document, `config.toml` or a preset file, and
 * consumed by schema generation, keeping both surfaces on the same vocabulary.
 */
export const GLOBAL_KEYS = new Set([
  "$schema",
  "color",
  "theme",
  "separator",
  "powerline",
  "layout",
  "widgets",
  "agents",
]);

/**
 * Lists the keys accepted within an agent scope. Agent scopes add the native task row and cannot
 * redeclare root schema metadata or nested agents.
 */
export const AGENT_KEYS = new Set(
  [...GLOBAL_KEYS, "agent_panel"].filter((key) => key !== "$schema" && key !== "agents"),
);

/**
 * Lists the layout-table keys shared by validation and schema generation, including mutually
 * exclusive preset and hand-authored layout choices.
 */
export const LAYOUT_KEYS = new Set(["preset", "lines", "breakpoints", "drop_marker_only_rows"]);

/**
 * Whether a scope accepts `agent_panel`: only the agent that has an agent panel.
 *
 * The one statement of the rule. Validation refuses the key anywhere else, and `config show`
 * prints it only for a scope this accepts, so what it prints for any agent validates.
 */
export function acceptsAgentPanel(scope: ConfigDiagnostic["scope"]): boolean {
  return scope === "agent:claude";
}

/** Identifies where every diagnostic from one scope of a document belongs. */
export interface DocumentScope {
  readonly source: string;
  readonly scope: ConfigDiagnostic["scope"];
  readonly basePath: string;
}

/**
 * What one scope names that only the filesystem can answer: the preset its `layout` selects and the
 * theme its `[theme]` selects, each as written.
 *
 * Read whether or not the rest of the scope validated, so a scope with an unrelated mistake is
 * still told that the preset or theme it names is missing, in the same run. Each is present only
 * when it is a non-blank string; a blank or mistyped one is a finding of the grammar or of its
 * `layoutPreset` rule, not a lookup.
 */
export interface ScopeSelections {
  /** `layout.preset`, as written. */
  readonly preset?: string;
  /** `theme.name`, as the theme rule accepted it, and the path it was written at. */
  readonly theme?: { readonly name: string; readonly path: string };
}

/**
 * What differs between the two documents one walker validates: `config.toml`, and a preset file.
 *
 * Nothing about which keys exist or the walker's own codes, which are the document grammar's: whose
 * rows these are, what `layout.preset` means (a selection in `config.toml`, a mistake in a preset
 * file, because a preset cannot select a preset), and what a caller checks after each scope.
 */
export interface DocumentRules {
  /**
   * Whether the `layout` rows this document writes carry the authored-key mark: `true` for
   * `config.toml`, the document on the user's disk, `false` for a preset, shipped or custom, whose
   * descriptor keys are exactly the ones `[widgets.<type>]` is entitled to overwrite.
   */
  readonly markAuthored: boolean;
  /** Checks a scope's `layout` table for its `preset` key. */
  readonly layoutPreset: (
    layout: RawObject,
    scope: DocumentScope,
    diagnostics: Array<ConfigDiagnostic>,
  ) => void;
  /**
   * Runs after each scope that is a table is walked, global first and then each agent in document
   * order, so a caller's own checks (a selected preset, a theme lookup) report scope by scope too:
   * after the walker's findings for that scope's table and before the next scope's, except that the
   * root's `agents` findings follow the global scope's. It is handed the validated names the scope
   * selects, never the table.
   */
  readonly afterScope?: (
    selections: ScopeSelections,
    scope: DocumentScope,
    diagnostics: Array<ConfigDiagnostic>,
  ) => void;
}

/**
 * Every finding a document produced, and the document as validated.
 *
 * A scope with an error is never applied, by `config.toml`'s engine or by a preset's, so what it
 * holds then is what the walker kept and is never read.
 */
export interface DocumentValidation {
  readonly diagnostics: Array<ConfigDiagnostic>;
  /**
   * The document as validated: its root scope, with `$schema` and its `agents` scopes in place,
   * every key in the order it was written. `config.toml` and a preset file are documents of one
   * grammar, so this is a preset's whole fragment and the shape `config.toml` writes alike. Absent
   * when the root was not a table.
   */
  readonly document?: PresetConfig;
  /**
   * Each scope that was a table, keyed by scope: the root as `global` (the same object as
   * {@link document}), and each scope of `agents` the grammar knows.
   */
  readonly scopes: ReadonlyMap<ConfigDiagnostic["scope"], ConfigScope>;
}

function documentDiagnostic(
  scope: DocumentScope,
  pathValue: string,
  code: string,
  message: string,
): ConfigDiagnostic {
  return createFinding({
    code,
    severity: "error",
    source: scope.source,
    scope: scope.scope,
    path: pathValue,
    message,
  });
}

/** Promotes a grammar finding to the scope it was found in: the scope's base path, then its own. */
function scopedDiagnostic(entry: PresentationDiagnostic, scope: DocumentScope): ConfigDiagnostic {
  return createFinding({
    ...entry,
    source: scope.source,
    scope: scope.scope,
    path: entry.path === "$" ? scope.basePath : `${scope.basePath}${entry.path.slice(1)}`,
  });
}

/** Checks every key against the allowlist for its scope. */
function validateScopeKeys(
  value: RawObject,
  scope: DocumentScope,
  diagnostics: Array<ConfigDiagnostic>,
): void {
  const allowed = scope.scope === "global" ? GLOBAL_KEYS : AGENT_KEYS;
  for (const key of Object.keys(value)) {
    // `validateAgentPanel` owns this key's finding at every scope, so it is not unknown here.
    if (key === "agent_panel") {
      continue;
    }
    if (!allowed.has(key)) {
      diagnostics.push(
        documentDiagnostic(
          scope,
          `${scope.basePath}.${key}`,
          "config.key.unknown",
          `Unknown configuration key '${key}'.`,
        ),
      );
    }
  }
}

/** Checks the scalars a scope may set: root schema metadata, and each cascade key's type. */
function validateScopeScalars(
  value: RawObject,
  scope: DocumentScope,
  diagnostics: Array<ConfigDiagnostic>,
): void {
  if (
    scope.scope === "global" &&
    value.$schema !== undefined &&
    typeof value.$schema !== "string"
  ) {
    diagnostics.push(
      documentDiagnostic(
        scope,
        `${scope.basePath}.$schema`,
        "config.value.type",
        "'$schema' must be a string.",
      ),
    );
  }
  if (value.color !== undefined && typeof value.color !== "boolean") {
    diagnostics.push(
      documentDiagnostic(
        scope,
        `${scope.basePath}.color`,
        "config.value.type",
        "'color' must be a boolean.",
      ),
    );
  }
}

/**
 * The task row the grammar resolved, in the shape `config.toml` writes it: one row, and the
 * breakpoints that replace it wholesale.
 *
 * The grammar hands over rows, because it is the HUD's grammar over a smaller vocabulary; a task
 * row is the one row in that list. The authored key stays `line`, singular, and so does the
 * scope's member: a task row is one row and the configuration should say so.
 */
function taskRow(authored: AuthoredPresentation): AgentPanelConfig | undefined {
  const row = authored.lines?.[0];
  if (!row) {
    return undefined;
  }
  const normalized: AgentPanelConfig = { line: row };
  if (authored.breakpoints) {
    normalized.breakpoints = authored.breakpoints.flatMap((breakpoint) => {
      const line = breakpoint.lines[0];
      return line ? [{ min_width: breakpoint.min_width, line }] : [];
    });
  }
  return normalized;
}

/**
 * Checks `agent_panel` against the task vocabulary, and returns the row it resolved.
 *
 * The walkers are the ones {@link resolveScopePresentation} runs for the HUD, over `TASK_GRAMMAR`
 * (`src/config/widgetGrammar.ts`) through {@link resolveAgentPanel}; the only finding
 * this owns is the scope rule's, which is not a grammar fact but a statement about which agent has
 * an agent panel.
 */
function validateAgentPanel(
  value: unknown,
  scope: DocumentScope,
  diagnostics: Array<ConfigDiagnostic>,
): AgentPanelConfig | undefined {
  const pathValue = `${scope.basePath}.agent_panel`;
  if (!acceptsAgentPanel(scope.scope)) {
    diagnostics.push(
      documentDiagnostic(
        scope,
        pathValue,
        "config.subagent.scope",
        "'agent_panel' is supported only under agents.claude.",
      ),
    );
    return undefined;
  }
  const resolution = resolveAgentPanel(value);
  diagnostics.push(
    ...resolution.diagnostics.map((entry) =>
      scopedDiagnostic(entry, { ...scope, basePath: pathValue }),
    ),
  );
  return resolution.value ? taskRow(resolution.value) : undefined;
}

/** The members of `layout.drop_marker_only_rows`. */
const DROP_MARKER_POLICIES: ReadonlySet<string> = new Set(["auto", "always", "never"]);

/** Checks a scope's `layout` table: its type, its keys, and the members of its one enum. */
function validateLayout(
  value: unknown,
  scope: DocumentScope,
  rules: DocumentRules,
  diagnostics: Array<ConfigDiagnostic>,
): RawObject | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isTable(value)) {
    diagnostics.push(
      documentDiagnostic(
        scope,
        `${scope.basePath}.layout`,
        "config.layout.type",
        "'layout' must be an object.",
      ),
    );
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!LAYOUT_KEYS.has(key)) {
      diagnostics.push(
        documentDiagnostic(
          scope,
          `${scope.basePath}.layout.${key}`,
          "config.layout.key.unknown",
          `Unknown layout key '${key}'.`,
        ),
      );
    }
  }
  rules.layoutPreset(value, scope, diagnostics);
  if (
    value.drop_marker_only_rows !== undefined &&
    (typeof value.drop_marker_only_rows !== "string" ||
      !DROP_MARKER_POLICIES.has(value.drop_marker_only_rows))
  ) {
    diagnostics.push(
      documentDiagnostic(
        scope,
        `${scope.basePath}.layout.drop_marker_only_rows`,
        "config.value.enum",
        "'layout.drop_marker_only_rows' must be 'auto', 'always', or 'never'.",
      ),
    );
  }
  return value;
}

/** One scope, walked: what the grammar accepted for each key, and what the scope selects. */
interface WalkedScope {
  /**
   * The table as written, kept for the order its keys were written in and, at the root, for its
   * `agents` table.
   */
  readonly written: RawObject;
  /**
   * What the grammar accepted, by the key it was written under; a value the walker itself refused
   * is absent.
   */
  readonly accepted: Map<string, unknown>;
  readonly selections: ScopeSelections;
}

/**
 * The accepted values of `table`, under its keys and in the order it wrote them.
 *
 * Written order because a scope's keys are its author's: `config presets` names the keys a preset
 * without rows sets in the order it set them.
 */
function inWrittenOrder(table: RawObject, accepted: ReadonlyMap<string, unknown>): RawObject {
  return Object.fromEntries(
    Object.keys(table).flatMap((key) => (accepted.has(key) ? [[key, accepted.get(key)]] : [])),
  );
}

/** The `layout` table as validated: the preset it selects, its rows, and its row policy. */
function acceptedLayout(
  layout: RawObject,
  preset: string | undefined,
  presentation: AuthoredPresentation | null,
): ConfigScope["layout"] {
  const accepted = new Map<string, unknown>();
  if (preset !== undefined) {
    accepted.set("preset", preset);
  }
  if (presentation?.lines) {
    accepted.set("lines", presentation.lines);
  }
  if (presentation?.breakpoints) {
    accepted.set("breakpoints", presentation.breakpoints);
  }
  if (DROP_MARKER_POLICIES.has(layout.drop_marker_only_rows as string)) {
    accepted.set("drop_marker_only_rows", layout.drop_marker_only_rows);
  }
  return inWrittenOrder(layout, accepted);
}

/**
 * A scope's presentation, and the `[theme]` table as the theme rule accepted it.
 *
 * The theme is handed back even when an error elsewhere withheld the presentation, because the
 * name it selects is looked up either way: a scope with a typo in its rows still hears that its
 * theme does not exist.
 */
interface ScopePresentation {
  readonly value: AuthoredPresentation | null;
  readonly diagnostics: ReadonlyArray<PresentationDiagnostic>;
  readonly theme?: AuthoredTheme;
}

/**
 * Validate and normalize the HUD presentation one configuration scope writes: `separator`,
 * `theme` and `powerline` at the scope's root, and `lines` and `breakpoints` under its `layout`.
 *
 * Paths are the scope's own (`$.layout.lines[0][1]`), so a finding names the key where the author
 * wrote it. Which keys the scope may hold at all is {@link validateScopeKeys}'s question, not this
 * one's.
 */
function resolveScopePresentation(
  scope: RawObject,
  layout: RawObject | undefined,
  markAuthored: boolean,
): ScopePresentation {
  const diagnostics: Array<PresentationDiagnostic> = [];
  const value: AuthoredPresentation = {};
  if (scope.separator !== undefined) {
    if (typeof scope.separator !== "string") {
      diagnostics.push(
        issue("presentation.value.type", "$.separator", "'separator' must be a string."),
      );
    } else {
      const refused = controlCodeIssue(scope.separator, "$.separator", "separator");
      if (refused) {
        diagnostics.push(refused);
      } else {
        value.separator = scope.separator;
      }
    }
  }
  if (scope.theme !== undefined) {
    value.theme = validateTheme(scope.theme, diagnostics);
  }
  if (scope.powerline !== undefined) {
    value.powerline = validatePowerline(scope.powerline, diagnostics);
  }

  resolveLayoutRows(value, layout, "$.layout", HUD_GRAMMAR, markAuthored, diagnostics);

  // Whether an empty separator fuses cells is not this scope's to say: a preset beneath it or a
  // scope above it may set the other half. `emptySeparatorFinding` (`src/config/authoredEngine.ts`)
  // judges it on the scopes that render, merged.
  return { ...settled(value, diagnostics), ...(value.theme ? { theme: value.theme } : {}) };
}

/**
 * Validates one scope and resolves what it contributes: each value the grammar accepted, and the
 * names it selects for its caller's lookups.
 */
function validateScope(
  value: unknown,
  scope: DocumentScope,
  rules: DocumentRules,
  diagnostics: Array<ConfigDiagnostic>,
): WalkedScope | null {
  if (!isTable(value)) {
    diagnostics.push(
      documentDiagnostic(
        scope,
        scope.basePath,
        "config.scope.type",
        "Configuration scope must be an object.",
      ),
    );
    return null;
  }

  validateScopeKeys(value, scope, diagnostics);
  validateScopeScalars(value, scope, diagnostics);
  const taskLine =
    value.agent_panel === undefined
      ? undefined
      : validateAgentPanel(value.agent_panel, scope, diagnostics);
  const layout = validateLayout(value.layout, scope, rules, diagnostics);

  // The per-type descriptor defaults: a sibling of `layout`, not a member of it, so their
  // paths are `$.widgets.<type>.<key>`.
  let widgets: WidgetDefaultsTable | undefined;
  if (value.widgets !== undefined) {
    const resolution = resolveWidgetDefaults(value.widgets);
    diagnostics.push(...resolution.diagnostics.map((entry) => scopedDiagnostic(entry, scope)));
    widgets = resolution.value ?? undefined;
  }

  const presentation = resolveScopePresentation(value, layout, rules.markAuthored);
  diagnostics.push(...presentation.diagnostics.map((entry) => scopedDiagnostic(entry, scope)));

  const preset =
    typeof layout?.preset === "string" && layout.preset.trim() ? layout.preset : undefined;
  const themeName = presentation.theme?.name;

  const accepted = new Map<string, unknown>();
  if (scope.scope === "global" && typeof value.$schema === "string") {
    accepted.set("$schema", value.$schema);
  }
  if (typeof value.color === "boolean") {
    accepted.set("color", value.color);
  }
  const hud = presentation.value;
  if (hud?.separator !== undefined) {
    accepted.set("separator", hud.separator);
  }
  if (hud?.theme !== undefined) {
    accepted.set("theme", hud.theme);
  }
  if (hud?.powerline !== undefined) {
    accepted.set("powerline", hud.powerline);
  }
  if (layout) {
    accepted.set("layout", acceptedLayout(layout, preset, hud));
  }
  if (widgets) {
    accepted.set("widgets", widgets);
  }
  if (taskLine) {
    accepted.set("agent_panel", taskLine);
  }

  return {
    written: value,
    accepted,
    selections: {
      ...(preset === undefined ? {} : { preset }),
      ...(themeName === undefined
        ? {}
        : { theme: { name: themeName, path: `${scope.basePath}.theme.name` } }),
    },
  };
}

/**
 * Validates one configuration document, global scope and every agent scope, against the one
 * document grammar, and returns it as validated.
 *
 * `config.toml` and a preset file are both documents of this grammar, so the same mistake gets
 * the same code in both, at the path as written in the file it was made in. {@link DocumentRules}
 * says the little that differs. Lookups that need the filesystem (the preset a scope selects,
 * the theme it names) are the caller's, through {@link DocumentRules.afterScope}.
 */
export function validateConfigDocument(
  document: unknown,
  source: string,
  rules: DocumentRules,
): DocumentValidation {
  const diagnostics: Array<ConfigDiagnostic> = [];
  const scopes = new Map<ConfigDiagnostic["scope"], ConfigScope>();
  const globalScope: DocumentScope = { source, scope: "global", basePath: "$" };
  const global = validateScope(document, globalScope, rules, diagnostics);
  if (!global) {
    return { diagnostics, scopes };
  }
  // The root's `agents` is filled in as each agent scope is walked below, so the root can take its
  // place in written order now. Only a registered agent name reaches it, so plain assignment
  // cannot meet `__proto__`.
  const agentScopes: Record<string, ConfigScope> = {};
  const agents = global.written.agents;
  if (isTable(agents)) {
    global.accepted.set("agents", agentScopes);
  }
  const root = inWrittenOrder(global.written, global.accepted) as PresetConfig;
  scopes.set("global", root);
  rules.afterScope?.(global.selections, globalScope, diagnostics);

  if (agents === undefined) {
    return { diagnostics, document: root, scopes };
  }
  if (!isTable(agents)) {
    diagnostics.push(
      documentDiagnostic(
        globalScope,
        "$.agents",
        "config.agents.type",
        "'agents' must be an object.",
      ),
    );
    return { diagnostics, document: root, scopes };
  }
  for (const [agent, value] of Object.entries(agents)) {
    if (!Object.hasOwn(PROVIDER_DEFAULT_PRESETS, agent)) {
      const suggestion = closestName(agent, Object.keys(PROVIDER_DEFAULT_PRESETS));
      diagnostics.push(
        documentDiagnostic(
          globalScope,
          `$.agents.${agent}`,
          "config.agents.unknown",
          suggestion
            ? `Unknown agent '${agent}'. Did you mean '${suggestion}'?`
            : `Unknown agent '${agent}'; expected ${quotedList(Object.keys(PROVIDER_DEFAULT_PRESETS))}.`,
        ),
      );
      continue;
    }
    const agentScope: DocumentScope = {
      source,
      scope: `agent:${agent}`,
      basePath: `$.agents.${agent}`,
    };
    const walked = validateScope(value, agentScope, rules, diagnostics);
    if (!walked) {
      continue;
    }
    const resolved = inWrittenOrder(walked.written, walked.accepted) as ConfigScope;
    agentScopes[agent] = resolved;
    scopes.set(agentScope.scope, resolved);
    rules.afterScope?.(walked.selections, agentScope, diagnostics);
  }
  return { diagnostics, document: root, scopes };
}
