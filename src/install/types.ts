/**
 * The InstallationEngine's types: what an adapter is made of ({@link AdapterDefinition},
 * {@link PluginFiles}), what it plans ({@link EntryPlan}, {@link SettingsPlan}), and what `setup`,
 * doctor, a repair and `uninstall` report ({@link ConfigureSettingsResult},
 * {@link DiagnosticCheck}, {@link RepairOutcome}, {@link UninstallResult}), with the constants more
 * than one install module reads. Its only install import is the `EmbeddedFile` type
 * (`src/install/pluginFiles.ts`), so every other install module can import it.
 */

import type { PlatformRuntime } from "../platform/platformRuntime";
import type { AgentType } from "../providers/types";
import type { EmbeddedFile } from "./pluginFiles";

/**
 * The options every install adapter takes. Each adapter extends this with its own provider's
 * options, so an option one provider does not have is a type error in the other's adapter
 * definition, not a value it silently drops. The options value itself performs no I/O.
 */
export interface InstallOptions {
  /** Blank lines above the status line. Unset keeps whatever the entry already has. */
  padding?: number;
  /** Take over a status-line entry that runs another tool's command, instead of preserving it. */
  replaceExisting?: boolean;
  runtime?: PlatformRuntime;
}

/** Antigravity's install options. */
export interface AntigravityInstallOptions extends InstallOptions {
  /**
   * Renders the HUD below the CLI's built-in status line instead of replacing it. Unset keeps what
   * is on disk; off removes the key. Off by default: the HUD already reports model, usage and agent
   * state, so stacking duplicates that and costs a row.
   */
  stackWithDefault?: boolean;
}

/** Claude Code's install options. */
export interface ClaudeInstallOptions extends InstallOptions {
  /**
   * Periodic refresh in seconds. `null` removes the setting. Unset keeps an owned entry's value, or
   * its absence, and gives a new or taken-over entry the 10 s default.
   */
  refreshInterval?: number | null;
  /**
   * Native Vim indicator policy, written on every write of the main entry. Unset derives it from
   * `claudeLayoutShowsVimMode` in `src/install/claude.ts`.
   */
  hideVimModeIndicator?: boolean;
  /**
   * Stage the mod that draws agent-statusbar's row in Claude's agent panel. Unset stages it;
   * off removes a staged one.
   */
  agentPanel?: boolean;
}

/**
 * The provider options `setup` parsed from its flags, before an adapter is chosen. Each adapter's
 * {@link InstallAdapter.setup} reads only the fields of flags in its own
 * {@link InstallAdapter.acceptedFlags}; `setup` refuses every other flag before calling it, so no
 * value set here is ever dropped.
 */
export interface SetupFlags {
  refreshInterval?: number | null;
  padding?: number;
  hideVimModeIndicator?: boolean;
  agentPanel?: boolean;
  stackWithDefault?: boolean;
  replaceExisting?: boolean;
}

/** A status-line entry running another tool's command, which a plan preserved. */
export interface ForeignEntry {
  key: string;
  command: string;
}

/**
 * `already current` when the target already held exactly these bytes and nothing was written,
 * `staged` when at least one file was written.
 */
export type StageOutcome = "staged" | "already current";

/** One thing `setup` staged besides the settings, reported as one line of its output. */
export interface StagedArtifact {
  /** What was staged, as setup's report names it. */
  readonly label: "Binary" | "Plugin files" | "Mod";
  /** The file staged, or the directory the staged files went into. */
  readonly path: string;
  /** `removed` when the plan wanted the files gone and some were there. */
  readonly outcome: StageOutcome | "removed";
}

/**
 * Reports the provider settings path, backup path, command, and per-setting outcome of a setup.
 *
 * Validation refusals leave the provider file untouched. A later filesystem failure can occur
 * after a backup was written, so `success: false` does not promise that no file was touched.
 */
export interface ConfigureSettingsResult {
  success: boolean;
  settingsPath: string;
  backupPath: string;
  command: string;
  changed?: boolean;
  skipped?: Array<string>;
  /**
   * The foreign entries the plan preserved, untouched, beside whatever else it wrote; on setup's
   * refusal, the ones it was asked to write.
   */
  preserved?: Array<ForeignEntry>;
  /**
   * What was staged or removed before the settings were written, in order, on success. `setup`
   * always sets it, and an artifact's `outcome` is `removed` when `--no-agent-panel` took away a
   * staged AgentPanelMod. A repair sets it only when its plan stages the AgentPanelMod, which it does
   * when Claude's main `statusLine` entry is missing (`AGENT_PANEL_MOD.action` in
   * `src/install/claude.ts`); each artifact's `outcome` says whether bytes were written.
   * `repairWith` (`src/install/engine.ts`) reports it as the outcome's `staged`.
   */
  staged?: Array<StagedArtifact>;
  /**
   * What `setup` failed to stage, beside the reason in `error`. The settings were not written;
   * anything staged before the failure stays staged.
   */
  stageFailure?: string;
  error?: string;
}

/**
 * One read-only finding about the installation, the one check type the installer and `doctor`
 * share. Diagnostics never overwrite the Antigravity or Claude settings file they name.
 */
export interface DiagnosticCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  details: string;
  remedy?: string;
  /**
   * A bare `doctor --fix` repairs the condition this check reports. Set only where the repair's
   * code path really clears it, so `doctor` offers `--fix` only when running it would change the
   * answer, and a bare repair attempts only the adapters whose settings check carries it. A settings check
   * carries it only for a provider agent-statusbar is already set up for, since a bare repair sets up no
   * provider; `doctor --fix <agent>` still sets up the one it names. One exception:
   * from source with nothing staged, `--fix` refuses, so plain `doctor` ends with a build-first
   * tip instead of offering it, though the checks keep `fixable`. When Cache is the only fixable
   * check, that `--fix` still clears it, because the sweep runs before the refusal, then exits 1.
   */
  fixable?: true;
  /**
   * Things doctor cannot observe that would still change what the check means, printed as
   * informational lines under it. A hint is never a status: it does not make the check warn or
   * fail, does not change doctor's closing tip, does not pick an adapter to repair, and does not
   * change doctor's exit status. That is why it is a field beside `status` and not a fourth status
   * value. The check's owner attaches them; doctor only prints them.
   */
  hints?: Array<string>;
}

/**
 * One provider's install: where its settings live, what it writes there, and which `setup` flags
 * apply to it. Parallel to `ProviderAdapter` (`src/providers/adapter.ts`), which renders; `setup`
 * selects one with `installAdapter` (`src/install/installer.ts`) instead of branching on a
 * provider. `setup` is the one per-adapter operation a command calls: diagnosing, repairing and
 * uninstalling are whole-install operations of the engine (`diagnoseInstallation`,
 * `repairInstallation` and `uninstallInstallation` in `src/install/installer.ts`), which iterate
 * the adapters themselves.
 *
 * Every write and every diagnosis goes through one plan per adapter, so the identity changes doctor
 * reports (`identityChanges` in `src/install/settingsIo.ts`) are the ones a repair of that adapter
 * would make. Every command an adapter writes runs the one staged binary, `stagedBinaryPath`
 * (`src/install/staging.ts`), by absolute path.
 */
export interface InstallAdapter {
  readonly agent: AgentType;
  /** The display name of the adapter's settings check. */
  readonly checkName: string;
  /** The `setup` flags this provider accepts; `setup` refuses any other provider flag. */
  readonly acceptedFlags: ReadonlyArray<string>;
  /**
   * The provider's settings file, under the runtime home directory or, for Claude, under
   * `CLAUDE_CONFIG_DIR` when that is set; `null` when there is neither: an empty string is still a
   * `string`, so it could not make a caller decide. Path arithmetic only.
   */
  settingsPath(runtime?: PlatformRuntime): string | null;
  /**
   * `setup <agent>` with these flags: plan; stage the running compiled binary, and this provider's
   * plugin files if it has any; then write the settings when the plan changed them. A refusal
   * stages nothing, and a staging failure writes no settings. From source there is no compiled
   * binary to stage, so staging fails and nothing is written; the `setup` command refuses before
   * it gets here.
   */
  setup(flags: SetupFlags, runtime: PlatformRuntime): Promise<ConfigureSettingsResult>;
}

/**
 * What one adapter's dry run found: its settings check, every check it reports in order (the
 * settings check first, with its hints, then the adapter's own checks, then its plugin-files
 * check), and whether the provider runs agent-statusbar.
 */
export interface AdapterDiagnosis {
  /** The settings check alone, whose `status` and `fixable` decide whether a bare repair runs. */
  readonly settings: DiagnosticCheck;
  readonly checks: ReadonlyArray<DiagnosticCheck>;
  /**
   * The settings on disk hold at least one command the plan classifies as agent-statusbar's own, or the
   * adapter's own checks found something else that runs the staged binary (Claude's AgentPanelMod),
   * so the provider runs the staged binary and the engine checks it.
   */
  readonly runsStagedBinary: boolean;
  /**
   * agent-statusbar is set up for the provider: its settings hold an entry the plan classifies as
   * agent-statusbar's own, or a file it stages for the provider (Claude's AgentPanelMod, Antigravity's
   * plugin files) is at its staged path. The staged binary does not count: every provider shares
   * it. Only then is the settings check's identity change fixable.
   */
  readonly setUp: boolean;
  /**
   * The plugin-files check (`inspectPluginFiles` in `src/install/staging.ts`), for an adapter that
   * stages plugin files and runs agent-statusbar's own command; otherwise `null`. A repair restages them
   * when its `fixable` is set and `agent` is unset or names the adapter, or whenever the repair
   * configured the adapter (`repairInstallation` in `src/install/installer.ts`).
   */
  readonly plugin: DiagnosticCheck | null;
}

/**
 * One adapter as the engine sees it: the {@link InstallAdapter} `setup` reaches, beside the
 * diagnose, repair and uninstall that only the engine's whole-install operations call.
 */
export interface EngineAdapter {
  readonly adapter: InstallAdapter;
  /** The {@link EngineAdapter.repair} plan against the file on disk, written nowhere. */
  diagnose(runtime: PlatformRuntime): Promise<AdapterDiagnosis>;
  /**
   * A flagless `setup` in repair mode, applied to the settings and to Claude's AgentPanelMod
   * (`AGENT_PANEL_MOD.action` in `src/install/claude.ts`): the caller stages the binary first, and
   * restages the plugin files after (`repairInstallation` in `src/install/installer.ts`).
   */
  repair(runtime: PlatformRuntime): Promise<AdapterRepairOutcome>;
  /**
   * `setup`'s staging of this provider's plugin files, for a repair: the outcome when it wrote a
   * file or failed, `null` when the provider has none or every one was already current.
   */
  restagePluginFiles(runtime: PlatformRuntime): Promise<PluginFilesRepairOutcome | null>;
  /**
   * This provider's share of the uninstall: remove every settings entry the uninstall plan
   * classifies as agent-statusbar's own, preserve every foreign one, then remove this provider's staged
   * plugin files if it has any. A settings file setup would refuse as invalid is not touched, and
   * the plugin files are still removed. Writes no backup. The staged binary is shared by every
   * provider, so `uninstallInstallation` (`src/install/installer.ts`) removes it once.
   */
  uninstall(runtime: PlatformRuntime): Promise<UninstallResult>;
}

/**
 * What a repair did for one adapter it attempted. A kept foreign entry is a failure: the rest of
 * the adapter's plan was applied, but the provider still runs another tool's command.
 */
export type AdapterRepairOutcome =
  | {
      readonly kind: "configured";
      readonly agent: AgentType;
      readonly settingsPath: string;
      /**
       * The files the repair staged, or found already current, beside the settings, when its plan
       * stages any.
       */
      readonly staged?: ReadonlyArray<StagedArtifact>;
    }
  | {
      readonly kind: "kept-foreign";
      readonly agent: AgentType;
      readonly settingsPath: string;
      readonly preserved: ReadonlyArray<ForeignEntry>;
      /** What each kept entry runs, as one sentence. */
      readonly details: string;
      /** The takeover remedy, the sentence `setup`'s refusal prints. */
      readonly remedy: string;
    }
  | { readonly kind: "failed"; readonly agent: AgentType; readonly error: string }
  /** Skipped, with nothing written, because the binary its settings would name was not staged. */
  | { readonly kind: "not-repaired"; readonly agent: AgentType };

/** What a repair did to the staged binary, when it acted at all. */
type StagedBinaryRepairOutcome =
  | { readonly kind: "staged"; readonly path: string }
  | { readonly kind: "staging-failed"; readonly error: string };

/**
 * What a repair did to one adapter's plugin files, when it acted at all: staged the files that were
 * missing or held other bytes into `path`, or failed with `error` (a file staged before the
 * failure stays staged).
 */
export type PluginFilesRepairOutcome =
  | { readonly kind: "plugin-files-staged"; readonly agent: AgentType; readonly path: string }
  | {
      readonly kind: "plugin-files-failed";
      readonly agent: AgentType;
      readonly path: string;
      readonly error: string;
    };

/** One step of `repairInstallation`, in the order it happened. */
export type RepairOutcome =
  | StagedBinaryRepairOutcome
  | AdapterRepairOutcome
  | PluginFilesRepairOutcome;

/** What one adapter's share of `uninstallInstallation` did. */
export interface UninstallResult {
  readonly agent: AgentType;
  /** The settings file, or `""` when {@link InstallAdapter.settingsPath} is `null`. */
  readonly settingsPath: string;
  /** The managed keys removed from the settings file. */
  readonly removed: ReadonlyArray<string>;
  /** The foreign entries left in place, untouched. */
  readonly preserved: ReadonlyArray<ForeignEntry>;
  /** Why the settings file was not read or written, and what the user can do about it. */
  readonly refusal?: { readonly error: string; readonly remedy?: string };
  /** The plugin files removed, for an adapter that stages any. */
  readonly plugin?: StagedRemoval;
}

/**
 * Why a staged directory was left in place: it is a link (never entered or removed, or a runtime
 * that cannot tell), it still holds something (another tool's file, or a staged file it failed to
 * remove), or it is not a directory.
 */
export type LeftInPlaceReason = "symbolic link" | "not empty" | "not a directory";

/**
 * What one removal of staged files did: the paths it removed, in order, the directory it left in
 * place and why, and the paths it failed to remove.
 */
export interface StagedRemoval {
  readonly removed: ReadonlyArray<string>;
  readonly leftInPlace?: { readonly path: string; readonly reason: LeftInPlaceReason };
  readonly failed: ReadonlyArray<string>;
}

/**
 * What `diagnoseInstallation` (`src/install/installer.ts`) found. Its ordered checks and the agents
 * agent-statusbar is set up for are all a caller sees; the rest is what `repairInstallation`
 * (`src/install/installer.ts`) reads back from it, so a repair acts on the diagnosis it was given
 * and never diagnoses again.
 */
export interface InstallationDiagnosis {
  readonly checks: ReadonlyArray<DiagnosticCheck>;
  /** The agents agent-statusbar is set up for ({@link AdapterDiagnosis.setUp}), in the engine's order. */
  readonly setUpFor: ReadonlyArray<AgentType>;
}

/** What `uninstallInstallation` did: each adapter's share in order, then the staged binary. */
export interface InstallationUninstall {
  readonly adapters: ReadonlyArray<UninstallResult>;
  readonly stagedBinary: StagedRemoval;
}

export type JsonObject = Record<string, unknown>;

/**
 * The three fields every {@link ConfigureSettingsResult} carries whether the setup succeeds or is
 * refused. They are resolved before any file is read, so a refusal can still name the file it
 * declined to touch and the command it would have written.
 */
export interface SettingsTarget {
  settingsPath: string;
  backupPath: string;
  command: string;
}

/** The per-setting outcomes reported back as `skipped`. */
export interface MergeLog {
  skipped: Array<string>;
}

/**
 * What a merge decided to do with one managed command entry: one variant per outcome, so a plan
 * cannot claim two of them at once.
 *
 * Planning is separated from application so each provider's rules are a pure function of the entry
 * already on disk, the requested options and the plan mode; only `applyEntryPlan`
 * (`src/install/settingsIo.ts`) touches the settings object, and it is also the only place that
 * spells an outcome sentence. `preserve` is a command owned by another tool, with `wanted` naming
 * what the plan would have done to an entry of its own there; `none` is a removal with nothing to
 * remove.
 */
export type EntryPlan =
  | { action: "write"; entry: JsonObject }
  | { action: "remove" }
  | { action: "preserve"; wanted: "write" | "remove" }
  | { action: "none" };

/**
 * What one managed key holds on disk, judged against the command this plan would write for it:
 *
 * - `none`: not an entry. The value is not an object, or its `command` is falsy, so a setup or
 *   repair plan writes a new entry over it.
 * - `own`: an object whose `command` is exactly the command this plan writes for the key.
 * - `foreign`: an object with any other truthy `command`, whatever its `type` says. It belongs to
 *   another tool and is preserved unless replacement is explicit.
 */
export type ExistingEntry =
  | { readonly kind: "none" }
  | { readonly kind: "own"; readonly entry: JsonObject }
  | { readonly kind: "foreign"; readonly entry: JsonObject };

/** One managed key's plan, beside what it held on disk. */
export interface PlannedEntry {
  readonly key: string;
  readonly existing: ExistingEntry;
  readonly plan: EntryPlan;
}

/**
 * `setup` plans every managed entry. `repair`, used by `doctor` and `doctor --fix`, plans exactly
 * as a flagless `setup` does, except that agent-statusbar's own Antigravity entry keeps `enabled: false`,
 * the user's off switch, where `setup` writes `true`; it also differs in what it stages
 * ({@link PluginFiles.action}). `uninstall` reverses setup (`planUninstall` in
 * `src/install/settingsIo.ts`) and reads no options.
 */
export type PlanMode = "setup" | "repair" | "uninstall";

/** What a dry run found, for an adapter to describe in its check's details. */
export interface PlanSummary {
  readonly target: SettingsTarget;
  readonly exists: boolean;
  /** The settings object on disk. */
  readonly existing: JsonObject;
  readonly entries: ReadonlyArray<PlannedEntry>;
  readonly foreign: ReadonlyArray<ForeignEntry>;
  readonly changes: ReadonlyArray<string>;
}

type PluginFilesAction = "stage" | "remove" | "leave";

/**
 * Files one provider stages beside the binary, in a directory of their own, which `uninstall`
 * removes: Antigravity's plugin files or Claude's mod. `files` is a dynamic `import()`, so their
 * text reaches memory only when `setup`, `doctor` or `uninstall` needs it, never on a render.
 */
export interface PluginFiles<Options extends InstallOptions> {
  /** How setup's report and, for Claude's mod, doctor's repair name them. */
  readonly label: StagedArtifact["label"];
  /** How a staging failure names them: `Failed to stage <noun> in <directory>`. */
  readonly noun: string;
  /** The display name of doctor's check of the staged files. */
  readonly checkName: string;
  /**
   * The directory the files' relative paths are under, or `null` when there is none: no home
   * directory and, for Claude's mod, no `CLAUDE_CONFIG_DIR`.
   */
  directory(runtime: PlatformRuntime): string | null;
  /**
   * A retired staging directory from an earlier release, if any. When present and holding any of
   * this plugin's files, `doctor` flags it as fixable drift and `setup`, `doctor --fix` and
   * `uninstall` safely remove the known staged files from it without following symlinks.
   */
  legacyDirectory?(runtime: PlatformRuntime): string | null;
  /** The files, for the staged binary at `binaryPath`. */
  files(binaryPath: string): Promise<ReadonlyArray<EmbeddedFile>>;
  /**
   * What a `setup` or `repair` with these options and this plan does to the files: stage them,
   * remove them, or leave whatever is there.
   */
  action(options: Options, entries: ReadonlyArray<PlannedEntry>, mode: PlanMode): PluginFilesAction;
}

/**
 * What an install adapter is made of. `defineInstallAdapter` (`src/install/engine.ts`) builds the
 * adapter from it, so the read, the plan, the write and the dry run are one code path for every
 * provider and only these facts differ.
 */
export interface AdapterDefinition<Options extends InstallOptions> {
  readonly agent: AgentType;
  readonly checkName: string;
  readonly acceptedFlags: ReadonlyArray<string>;
  settingsPath(runtime: PlatformRuntime): string | null;
  /** The main command this provider writes for the staged binary at `binaryPath`. */
  command(binaryPath: string): string;
  /** This provider's options from `setup`'s flags; only its `acceptedFlags`' fields. */
  fromFlags(flags: SetupFlags): Options;
  /** Fill the options a flag did not set and this provider derives. */
  withDefaults(options: Options, runtime: PlatformRuntime): Promise<Options>;
  /**
   * Plan every managed entry against the settings object on disk, each running the staged binary
   * at `binaryPath`. Pure.
   */
  planEntries(
    settings: JsonObject,
    options: Options,
    binaryPath: string,
    mode: PlanMode,
  ): Array<PlannedEntry>;
  /** The check's details for a dry run that was planned, not refused or failed. */
  details(summary: PlanSummary): string;
  /**
   * Every check this provider reports besides the plugin-files check the engine appends
   * (`diagnoseWith` in `src/install/engine.ts`), in order, given its settings check and the repair
   * plan's entries (none when the plan was refused or failed): that check first, with any hints it
   * carries, then any check of its own, and whether something besides the settings runs the staged
   * binary. Without one, the settings check alone stands in for them.
   */
  checks?(
    settings: DiagnosticCheck,
    runtime: PlatformRuntime,
    entries: ReadonlyArray<PlannedEntry>,
  ): Promise<{ readonly checks: Array<DiagnosticCheck>; readonly runsStagedBinary: boolean }>;
  /**
   * The files this provider stages beside the binary, if it stages any, and which repair rule they
   * follow; one field, so no provider stages both kinds.
   * - `pluginFiles`: doctor checks them and `doctor --fix` restages them (`inspectPluginFiles` in
   *   `src/install/staging.ts`, `repairInstallation` in `src/install/installer.ts`). Their bytes
   *   are the build's, with the staged binary's path written into the skill's commands.
   * - `mod`: a Claude Code mod (`AGENT_PANEL_MOD` in `src/install/claude.ts`). It has its own check
   *   and is staged only as its {@link PluginFiles.action} says, never through the plugin-files
   *   check and restage, which
   *   would ignore `--no-agent-panel`.
   */
  readonly artifact?:
    | { readonly kind: "pluginFiles"; readonly files: PluginFiles<Options> }
    | { readonly kind: "mod"; readonly files: PluginFiles<Options> };
}

/**
 * Why a plan was refused before anything was written: no home directory to find the file or the
 * binary by, or a staged binary path no command can name (`home`), or a settings file setup will
 * not overwrite (`settings`).
 */
export type RefusalCause = "home" | "settings";

export type SettingsPlan =
  | {
      readonly kind: "refused";
      readonly result: ConfigureSettingsResult;
      readonly cause: RefusalCause;
    }
  | { readonly kind: "failed"; readonly target: SettingsTarget; readonly error: string }
  | {
      readonly kind: "planned";
      readonly runtime: PlatformRuntime;
      readonly target: SettingsTarget;
      /** The staged binary every planned command runs. */
      readonly binaryPath: string;
      /**
       * The settings file's exact bytes, which `existing` was parsed from, for the re-check just
       * before the write and for a backup when the file does not yet hold agent-statusbar's own entry, or
       * `undefined` when it was absent.
       */
      readonly original: Uint8Array | undefined;
      readonly existing: JsonObject;
      readonly next: JsonObject;
      readonly entries: ReadonlyArray<PlannedEntry>;
      readonly log: MergeLog;
    };

/** The flags both providers accept. */
export const SHARED_SETUP_FLAGS = ["--padding", "--replace-existing"] as const;

export const HOME_REMEDY = "Set HOME to your home directory, then rerun 'agent-statusbar doctor'";

/**
 * Setup's refusal without a home directory. The staged binary every provider runs lives under it,
 * so even a settings file under `CLAUDE_CONFIG_DIR` cannot get past it.
 */
export const NO_HOME_ERROR = "Home directory is unavailable; set HOME";
