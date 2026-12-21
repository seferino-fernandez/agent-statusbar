/**
 * The InstallationEngine's adapter lifecycle, one code path for every provider.
 * {@link defineInstallAdapter} turns an {@link AdapterDefinition} into an {@link EngineAdapter}:
 * `setup` and `repair` plan, stage and write through {@link configureWith}, `diagnose` dry-runs
 * the repair plan through {@link diagnoseWith}, and `uninstall` reverses it through
 * {@link uninstallWith}. A definition supplies only the facts that differ between providers. No
 * provider module is imported here, so {@link changeSentence} and {@link foreignSentence}, which
 * the definitions' `details` call, live here and are exported.
 */

import path from "node:path";
import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import {
  assertSettingsUnchanged,
  foreignEntries,
  identityChanges,
  keptInsteadOfWritten,
  planSettings,
  resolveSettingsDestination,
  sameJson,
  SettingsChangedError,
  writeSettings,
  writeSettingsFile,
} from "./settingsIo";
import {
  anyStagedFilePresent,
  inspectLegacyPluginDir,
  inspectPluginFiles,
  legacyPluginDirectory,
  removePluginFiles,
  removeStagedFiles,
  resolveStagedBinary,
  setupOrFixRemedy,
  stagePluginFiles,
  stagedBinaryPath,
  stageRunningBinary,
} from "./staging";
import { HOME_REMEDY, NO_HOME_ERROR } from "./types";
import { errorMessage } from "../platform/primitives";
import type {
  AdapterDefinition,
  AdapterDiagnosis,
  AdapterRepairOutcome,
  ConfigureSettingsResult,
  DiagnosticCheck,
  EngineAdapter,
  ForeignEntry,
  InstallOptions,
  PlanMode,
  PlanSummary,
  PluginFiles,
  PluginFilesRepairOutcome,
  SettingsPlan,
  SettingsTarget,
  StagedArtifact,
  UninstallResult,
} from "./types";

type StageResult = { staged: Array<StagedArtifact> } | { failure: string; error: string };

/**
 * A plan's staging: the running binary when `stageBinary` is set (`setup`), then the adapter's
 * plugin files or its mod as their {@link PluginFiles.action} says ({@link stagePluginFiles}, which
 * `doctor --fix` also restages Antigravity's plugin files through). Returns what was staged or
 * removed, or what could not be and why; a file staged before a failure stays staged.
 */
async function stageFor<Options extends InstallOptions>(
  definition: AdapterDefinition<Options>,
  planned: Extract<SettingsPlan, { kind: "planned" }>,
  options: Options,
  mode: PlanMode,
  stageBinary: boolean,
): Promise<StageResult> {
  const { runtime, binaryPath, entries } = planned;
  const staged: Array<StagedArtifact> = [];
  if (stageBinary) {
    try {
      staged.push(stageRunningBinary(runtime));
    } catch (error) {
      return { failure: "the agent-statusbar binary", error: errorMessage(error) };
    }
  }
  const plugin = definition.artifact?.files;
  const action = plugin?.action(options, entries, mode) ?? "leave";
  if (plugin === undefined || action === "leave") {
    return { staged };
  }
  const outcome = await applyPluginFiles(plugin, runtime, binaryPath, action);
  if ("failure" in outcome) {
    return outcome;
  }
  staged.push(...outcome.staged);
  return { staged };
}

/**
 * Stage an adapter's plugin files, or remove exactly the paths it stages and the directories that
 * leaves empty ({@link removeStagedFiles}). A removal that found nothing to remove reports nothing.
 */
async function applyPluginFiles<Options extends InstallOptions>(
  plugin: PluginFiles<Options>,
  runtime: PlatformRuntime,
  binaryPath: string,
  action: "stage" | "remove",
): Promise<StageResult> {
  const directory = plugin.directory(runtime);
  if (directory === null) {
    return { failure: plugin.noun, error: NO_HOME_ERROR };
  }
  const failure = `${plugin.noun} in ${directory}`;
  try {
    if (action === "remove") {
      const removal = removeStagedFiles(
        runtime,
        directory,
        (await plugin.files(binaryPath)).map((file) => path.join(directory, file.path)),
      );
      if (removal.failed.length > 0) {
        return { failure, error: `could not remove ${removal.failed.join(", ")}` };
      }
      return removal.removed.length > 0
        ? { staged: [{ label: plugin.label, path: directory, outcome: "removed" }] }
        : { staged: [] };
    }
    return { staged: [await stagePluginFiles(plugin, directory, runtime, binaryPath)] };
  } catch (error) {
    return { failure, error: errorMessage(error) };
  }
}

/** The identity changes of a dry run, as a sentence naming the file. */
export function changeSentence({ target, exists, changes }: PlanSummary): string {
  return exists
    ? `setup would write ${changes.join(", ")} in ${target.settingsPath}`
    : `Not found at ${target.settingsPath}; setup would create it with ${changes.join(", ")}`;
}

/**
 * What each preserved foreign entry runs, as one sentence: `statusLine runs <command>, a command
 * agent-statusbar's setup does not write`. Setup's refusal, Antigravity's settings check and a repair's
 * kept-foreign outcome all use it.
 */
export function foreignSentence(foreign: ReadonlyArray<ForeignEntry>): string {
  return `${foreign.map(({ key, command }) => `${key} runs ${command}`).join(" and ")}, a command agent-statusbar's setup does not write`;
}

/**
 * The remedy for a settings file `setup` and `doctor --fix` both refuse to overwrite (invalid JSON,
 * or a root that is not an object) or cannot read, and for one `uninstall` could not rewrite.
 * Naming either command would send the user to a refusal, so this names the file and the edit only
 * they can make.
 */
function byHandRemedy(settingsPath: string): string {
  return `Repair or remove ${settingsPath} by hand, then rerun 'agent-statusbar doctor'`;
}

/**
 * The remedy for foreign entries a plan preserved: the explicit takeover. A takeover saves the
 * file to `.bak` before it replaces the foreign entry, and a later change to agent-statusbar's own entry
 * writes no backup ({@link writeSettings}), so the `.bak` it names keeps the replaced command. The
 * one place the sentence is built: `setup`'s refusal, the settings check, and a repair's
 * kept-foreign outcome all carry it.
 */
function takeoverRemedy<Options extends InstallOptions>(
  definition: AdapterDefinition<Options>,
  target: SettingsTarget,
  foreign: ReadonlyArray<ForeignEntry>,
): string {
  const replaced = foreign.length === 1 ? "that status-line command" : "those commands";
  return (
    `Run 'agent-statusbar setup ${definition.agent} --replace-existing' ` +
    `(this replaces ${replaced} and keeps ${path.basename(target.backupPath)})`
  );
}

/**
 * Plan; when `stage` is set (`setup`), stage the running binary; stage or remove the provider's
 * plugin files as its {@link PluginFiles.action} says; then write when the plan changed the file. A
 * refused or failed plan stages nothing, and a staging failure writes no settings, so no settings
 * file ever names a binary setup did not stage.
 *
 * When the plan changes the file, its destination is checked before anything is staged
 * ({@link resolveSettingsDestination}): a dangling link or a file with no owner write bit fails
 * with that check's message, staging and writing nothing, in setup and repair alike. A file the plan
 * leaves as it is is never checked, so a read-only file that already holds the plan succeeds.
 *
 * In setup mode, a foreign entry the plan wanted to write is a refusal: keeping it would leave the
 * provider running no agent-statusbar while setup reported success. Repair mode keeps every foreign entry
 * in `preserved`, which {@link repairWith} turns into its kept-foreign outcome.
 */
async function configureWith<Options extends InstallOptions>(
  definition: AdapterDefinition<Options>,
  options: Options,
  mode: PlanMode,
  stage: boolean,
): Promise<ConfigureSettingsResult> {
  const planned = await planSettings(definition, options, mode);
  switch (planned.kind) {
    case "refused":
      return planned.result;
    case "failed":
      return { success: false, ...planned.target, error: planned.error };
    case "planned": {
      const { runtime, target, original, existing, next, entries, log } = planned;
      const kept = mode === "setup" ? keptInsteadOfWritten(entries) : [];
      if (kept.length > 0) {
        return {
          success: false,
          ...target,
          changed: false,
          preserved: kept,
          error:
            `Refusing to replace a foreign status line: ${foreignSentence(kept)}. ` +
            takeoverRemedy(definition, target, kept),
        };
      }
      const changed = !sameJson(existing, next);
      if (changed) {
        try {
          resolveSettingsDestination(runtime, target);
        } catch (error) {
          return { success: false, ...target, changed: false, error: errorMessage(error) };
        }
      }
      const outcome = await stageFor(definition, planned, options, mode, stage);
      if ("failure" in outcome) {
        return {
          success: false,
          ...target,
          changed: false,
          stageFailure: outcome.failure,
          error: outcome.error,
        };
      }
      const { staged } = outcome;
      try {
        if (changed) {
          writeSettings(runtime, target, original, next, entries);
        }
      } catch (error) {
        return { success: false, ...target, error: errorMessage(error) };
      }
      return {
        success: true,
        ...target,
        changed,
        ...log,
        preserved: foreignEntries(entries),
        ...(stage || staged.length > 0 ? { staged } : {}),
      };
    }
  }
}

/**
 * Dry-run the adapter's repair plan against the file on disk and report what it would do. First
 * match wins: a refused or failed plan fails with setup's own message and a by-hand
 * remedy, or {@link HOME_REMEDY} for a `home` refusal; a preserved foreign entry warns, not
 * fixable, naming the takeover; an identity change warns, fixable when agent-statusbar is set up for the
 * provider and otherwise naming `setup <agent>`; else ok.
 *
 * agent-statusbar is set up for the provider when any entry on disk is one the plan classified as
 * agent-statusbar's own, or when any file it stages for the provider is at its staged path
 * ({@link stagedFilesPresent}). The staged binary does not count: every provider shares it.
 *
 * The same plan says whether the provider runs the staged binary: whether any entry on disk is
 * agent-statusbar's own. The adapter's own {@link AdapterDefinition.checks} then attach its hints, add
 * its other checks, and can report something else that runs the staged binary (a staged
 * AgentPanelMod). When the provider is set up (`runsOwnCommand` or staged/legacy plugin files on
 * disk), has no foreign managed entry in settings, and stages plugin files, their check
 * ({@link inspectPluginFiles}) comes last; a provider running a foreign status line or not set up
 * at all gets none.
 */
async function diagnoseWith<Options extends InstallOptions>(
  definition: AdapterDefinition<Options>,
  runtime: PlatformRuntime,
): Promise<AdapterDiagnosis> {
  const planned = await planSettings(
    definition,
    { ...definition.fromFlags({}), runtime },
    "repair",
  );
  const entries = planned.kind === "planned" ? planned.entries : [];
  const runsOwnCommand = entries.some(({ existing }) => existing.kind === "own");
  const setUp = runsOwnCommand || (await stagedFilesPresent(definition, runtime));
  const settings = settingsCheck(definition, planned, setUp);
  const own = (await definition.checks?.(settings, runtime, entries)) ?? {
    checks: [settings],
    runsStagedBinary: false,
  };
  const hasForeign = entries.some(({ existing }) => existing.kind === "foreign");
  const binaryForPlugin =
    planned.kind === "planned"
      ? planned.binaryPath
      : (() => {
          const resolved = resolveStagedBinary(runtime);
          return "path" in resolved ? resolved.path : null;
        })();
  const plugin =
    setUp && !hasForeign && binaryForPlugin !== null && definition.artifact?.kind === "pluginFiles"
      ? await inspectPluginFiles(
          definition.agent,
          definition.artifact.files,
          runtime,
          binaryForPlugin,
        )
      : null;
  const checks = [...own.checks, ...(plugin ? [plugin] : [])];
  return {
    settings,
    checks,
    runsStagedBinary: own.runsStagedBinary || runsOwnCommand,
    setUp,
    plugin,
  };
}

/**
 * Whether any file the provider stages beside the binary (Claude's mod, Antigravity's plugin files)
 * is at its staged path, judged without following a link ({@link anyStagedFilePresent}). Only the
 * files' paths are read, and they do not depend on the binary path, so an empty one is passed.
 */
async function stagedFilesPresent<Options extends InstallOptions>(
  definition: AdapterDefinition<Options>,
  runtime: PlatformRuntime,
): Promise<boolean> {
  const plugin = definition.artifact?.files;
  if (plugin === undefined) {
    return false;
  }
  const directory = plugin.directory(runtime);
  const legacyDirectory = legacyPluginDirectory(plugin, runtime, directory);
  if (directory === null && legacyDirectory === null) {
    return false;
  }
  const embedded = await plugin.files("");
  if (directory !== null && anyStagedFilePresent(runtime, directory, embedded)) {
    return true;
  }
  if (legacyDirectory !== null) {
    const legacy = inspectLegacyPluginDir(runtime, legacyDirectory, embedded);
    return legacy.removable.length > 0 || legacy.obstacles.length > 0;
  }
  return false;
}

/**
 * One adapter's repair: a flagless `setup` in repair mode, applied to the settings and to Claude's
 * AgentPanelMod, as a typed outcome; `repairInstallation` (`src/install/installer.ts`) stages the
 * binary before it and the plugin files after it. A foreign entry it kept is its own outcome and a
 * failure, carrying the takeover remedy `setup`'s refusal prints; the rest of the plan was still
 * applied.
 */
async function repairWith<Options extends InstallOptions>(
  definition: AdapterDefinition<Options>,
  runtime: PlatformRuntime,
): Promise<AdapterRepairOutcome> {
  const { agent } = definition;
  const result = await configureWith(
    definition,
    { ...definition.fromFlags({}), runtime },
    "repair",
    false,
  );
  if (!result.success) {
    return { kind: "failed", agent, error: result.error ?? "" };
  }
  const preserved = result.preserved ?? [];
  if (preserved.length > 0) {
    return {
      kind: "kept-foreign",
      agent,
      settingsPath: result.settingsPath,
      preserved,
      details: foreignSentence(preserved),
      remedy: takeoverRemedy(definition, result, preserved),
    };
  }
  const staged = result.staged ?? [];
  return {
    kind: "configured",
    agent,
    settingsPath: result.settingsPath,
    ...(staged.length > 0 ? { staged } : {}),
  };
}

/**
 * One adapter's plugin files restaged for a repair through {@link stagePluginFiles}: `null` when it
 * has none, when there is no home directory, or when every file already held the build's bytes.
 * Its mod is never restaged here ({@link AdapterDefinition.artifact}).
 */
async function restagePluginFilesWith<Options extends InstallOptions>(
  definition: AdapterDefinition<Options>,
  runtime: PlatformRuntime,
): Promise<PluginFilesRepairOutcome | null> {
  if (definition.artifact?.kind !== "pluginFiles") {
    return null;
  }
  const plugin = definition.artifact.files;
  const directory = plugin.directory(runtime);
  const binaryPath = stagedBinaryPath(runtime);
  if (directory === null || binaryPath === null) {
    return null;
  }
  const { agent } = definition;
  try {
    // The skill names the staged binary (`AdapterDefinition.artifact`), as `setup` stages it.
    const staged = await stagePluginFiles(plugin, directory, runtime, binaryPath);
    return staged.outcome === "staged"
      ? { kind: "plugin-files-staged", agent, path: directory }
      : null;
  } catch (error) {
    return { kind: "plugin-files-failed", agent, path: directory, error: errorMessage(error) };
  }
}

/**
 * The settings check {@link diagnoseWith} reports for one dry run. An identity change is fixable
 * only when agent-statusbar is `setUp` for the provider: a bare `doctor --fix` repairs no provider it is
 * not set up for, so there the remedy is `setup <agent>` alone.
 */
function settingsCheck<Options extends InstallOptions>(
  definition: AdapterDefinition<Options>,
  planned: SettingsPlan,
  setUp: boolean,
): DiagnosticCheck {
  const name = definition.checkName;
  switch (planned.kind) {
    case "refused": {
      const { result, cause } = planned;
      const remedy = cause === "home" ? HOME_REMEDY : byHandRemedy(result.settingsPath);
      return { name, status: "fail", details: result.error ?? "", remedy };
    }
    case "failed":
      return {
        name,
        status: "fail",
        details: planned.error,
        remedy: byHandRemedy(planned.target.settingsPath),
      };
    case "planned": {
      const { target, original, existing, entries } = planned;
      const foreign = foreignEntries(entries);
      const changes = entries.flatMap(identityChanges);
      const details = definition.details({
        target,
        exists: original !== undefined,
        existing,
        entries,
        foreign,
        changes,
      });
      if (foreign.length > 0) {
        return {
          name,
          status: "warn",
          details,
          remedy: takeoverRemedy(definition, target, foreign),
        };
      }
      if (changes.length > 0) {
        try {
          resolveSettingsDestination(planned.runtime, target);
        } catch (error) {
          return {
            name,
            status: "fail",
            details: errorMessage(error),
            remedy: byHandRemedy(target.settingsPath),
          };
        }
      }
      if (changes.length > 0 && !setUp) {
        return {
          name,
          status: "warn",
          details,
          remedy: `Run 'agent-statusbar setup ${definition.agent}'`,
        };
      }
      if (changes.length > 0) {
        return {
          name,
          status: "warn",
          details,
          remedy: setupOrFixRemedy(definition.agent),
          fixable: true,
        };
      }
      return { name, status: "ok", details };
    }
  }
}

/**
 * One adapter's uninstall: plan with `planUninstall` (`src/install/settingsIo.ts`), rewrite the
 * settings without a backup only when an entry was removed, then remove the plugin files or the
 * mod whatever the settings held.
 */
async function uninstallWith<Options extends InstallOptions>(
  definition: AdapterDefinition<Options>,
  runtime: PlatformRuntime,
): Promise<UninstallResult> {
  const planned = await planSettings(
    definition,
    { ...definition.fromFlags({}), runtime },
    "uninstall",
  );
  const settings = uninstallSettings(planned);
  const plugin = definition.artifact?.files;
  if (plugin === undefined) {
    return { agent: definition.agent, ...settings };
  }
  return { agent: definition.agent, ...settings, plugin: await removePluginFiles(plugin, runtime) };
}

/** The settings half of {@link uninstallWith}. */
function uninstallSettings(planned: SettingsPlan): Omit<UninstallResult, "agent" | "plugin"> {
  switch (planned.kind) {
    case "refused": {
      const { result, cause } = planned;
      const remedy = cause === "home" ? undefined : byHandRemedy(result.settingsPath);
      return {
        settingsPath: result.settingsPath,
        removed: [],
        preserved: [],
        refusal: { error: result.error ?? "", ...(remedy ? { remedy } : {}) },
      };
    }
    case "failed":
      return {
        settingsPath: planned.target.settingsPath,
        removed: [],
        preserved: [],
        refusal: { error: planned.error, remedy: byHandRemedy(planned.target.settingsPath) },
      };
    case "planned": {
      const { runtime, target, original, next, entries } = planned;
      const removed = entries.filter(({ plan }) => plan.action === "remove").map(({ key }) => key);
      const preserved = foreignEntries(entries);
      if (removed.length > 0) {
        try {
          assertSettingsUnchanged(runtime, target, original);
          writeSettingsFile(runtime, target, next);
        } catch (error) {
          // A file that changed since the read needs only a rerun, not a repair by hand.
          const remedy =
            error instanceof SettingsChangedError ? undefined : byHandRemedy(target.settingsPath);
          return {
            settingsPath: target.settingsPath,
            removed: [],
            preserved,
            refusal: { error: errorMessage(error), ...(remedy ? { remedy } : {}) },
          };
        }
      }
      return { settingsPath: target.settingsPath, removed, preserved };
    }
  }
}

export function defineInstallAdapter<Options extends InstallOptions>(
  definition: AdapterDefinition<Options>,
): EngineAdapter {
  return {
    adapter: {
      agent: definition.agent,
      checkName: definition.checkName,
      acceptedFlags: definition.acceptedFlags,
      settingsPath: (runtime = getDefaultPlatformRuntime()) => definition.settingsPath(runtime),
      setup: (flags, runtime) =>
        configureWith(definition, { ...definition.fromFlags(flags), runtime }, "setup", true),
    },
    repair: (runtime) => repairWith(definition, runtime),
    restagePluginFiles: (runtime) => restagePluginFilesWith(definition, runtime),
    diagnose: (runtime) => diagnoseWith(definition, runtime),
    uninstall: (runtime) => uninstallWith(definition, runtime),
  };
}
