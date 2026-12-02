import type { ConfigDiagnostic, ConfigScope } from "../config/types";

/**
 * A preset: a fragment of the configuration document. Its root scope, and the `agents.<name>`
 * scopes beneath it, each a {@link ConfigScope} like the scopes of `config.toml`; for one render it
 * resolves to the root followed by the rendering agent's own scope, folded the way `config.toml`'s
 * global and agent scopes fold, at the bottom of the scope that selects it.
 *
 * Validated and normalized, its keys in the order it wrote them. It never carries `layout.preset`:
 * a preset cannot select a preset.
 */
export interface PresetConfig extends ConfigScope {
  readonly $schema?: string;
  readonly agents?: Readonly<Record<string, ConfigScope>>;
}

/**
 * Classifies a failure to obtain a preset document: no such preset, an unreadable file, or one
 * that is not TOML. A finding about a document's content is not among them; it carries the code
 * the same content gets in `config.toml`.
 */
export type PresetDiagnosticCode = "preset.not_found" | "preset.read" | "preset.parse";

/**
 * Source-addressed finding produced while resolving a preset. Warnings may accompany a usable
 * preset, while any error prevents the validated payload from entering the configuration
 * cascade.
 */
export interface PresetDiagnostic {
  /**
   * A {@link PresetDiagnosticCode}, or the `config.*` or `presentation.*` code a finding about the
   * document's content gets, which is {@link ConfigDiagnostic}'s open string.
   */
  code: ConfigDiagnostic["code"];
  severity: "error" | "warning";
  source: string;
  path: string;
  message: string;
}

/**
 * Validated preset that may enter the configuration cascade. Resolution metadata is retained for
 * reporting but is not itself applied as configuration; only {@link fragment} is.
 */
export interface ResolvedPreset {
  status: "resolved";
  source: string;
  diagnostics: ReadonlyArray<PresetDiagnostic>;
  /** The preset document, validated and normalized, its keys in the order it wrote them. */
  fragment: PresetConfig;
}

/**
 * Unusable preset lookup or validation result. It carries no partial fragment, so an active failed
 * resolution triggers configuration fallback instead of overriding defaults with the fields that
 * happened to validate.
 */
export interface FailedPresetResolution {
  status: "failed";
  source: string;
  diagnostics: ReadonlyArray<PresetDiagnostic>;
}

/**
 * Result of preset discovery and validation. Consumers discriminate on `status`: a resolved
 * result may still report warnings, while a failed result supplies no configuration overrides.
 */
export type PresetResolution = ResolvedPreset | FailedPresetResolution;

/**
 * Canonical name union for the shipped preset table, re-exported here for preset consumers. It is
 * `keyof typeof BUILTIN_PRESETS`, derived beside that table so the names cannot drift out of sync.
 * It covers only built-ins; custom preset names and file paths remain runtime strings resolved by
 * the preset loader.
 */
export type { BuiltinPresetName } from "./data";
