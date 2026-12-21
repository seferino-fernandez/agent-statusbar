/**
 * The InstallationEngine's two adapters, assembled, and the whole-install operations that run
 * through them. `defineInstallAdapter` (`src/install/engine.ts`) wraps `antigravityDefinition`
 * (`src/install/antigravity.ts`) and `claudeDefinition` (`src/install/claude.ts`). `setup` reaches
 * one adapter through {@link installAdapter}; `doctor` calls {@link diagnoseInstallation} and
 * {@link repairInstallation}, and `uninstall` calls {@link uninstallInstallation}. Each visits the
 * adapters in {@link ENGINE_ADAPTERS} order and checks, stages or removes the one binary they
 * share: a diagnosis and an uninstall after the adapters, a repair before them.
 */

import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import { errorMessage } from "../platform/primitives";
import type { PlatformRuntime } from "../platform/platformRuntime";
import type { AgentType } from "../providers/types";
import { antigravityDefinition } from "./antigravity";
import { claudeDefinition } from "./claude";
import { defineInstallAdapter } from "./engine";
import { inspectStagedBinary, removeStagedBinary, stageMissingBinary } from "./staging";
import type {
  DiagnosticCheck,
  EngineAdapter,
  InstallAdapter,
  InstallationDiagnosis,
  InstallationUninstall,
  RepairOutcome,
  UninstallResult,
} from "./types";

const antigravityEngineAdapter = defineInstallAdapter(antigravityDefinition);

/** Antigravity's install adapter, as `setup` reaches it. */
export const antigravityInstall: InstallAdapter = antigravityEngineAdapter.adapter;

const claudeEngineAdapter = defineInstallAdapter(claudeDefinition);

/** Claude's install adapter, as `setup` reaches it. */
export const claudeInstall: InstallAdapter = claudeEngineAdapter.adapter;

/** Every adapter in the engine's order, which is the order its checks and outcomes come in. */
const ENGINE_ADAPTERS: ReadonlyArray<EngineAdapter> = Object.freeze([
  antigravityEngineAdapter,
  claudeEngineAdapter,
]);

/** Every install adapter, one per {@link AgentType}, in the engine's order. */
export const INSTALL_ADAPTERS: ReadonlyArray<InstallAdapter> = Object.freeze(
  ENGINE_ADAPTERS.map(({ adapter }) => adapter),
);

/** The agent of every install adapter, in the engine's order: what `doctor --fix` may name. */
export const INSTALL_AGENTS: ReadonlyArray<AgentType> = Object.freeze(
  INSTALL_ADAPTERS.map(({ agent }) => agent),
);

const INSTALL_ADAPTERS_BY_AGENT: Readonly<Record<AgentType, InstallAdapter>> = Object.freeze({
  antigravity: antigravityInstall,
  claude: claudeInstall,
});

export function installAdapter(agent: AgentType): InstallAdapter {
  return INSTALL_ADAPTERS_BY_AGENT[agent];
}

/** What a repair needs from the diagnosis it is given, kept out of the caller's sight. */
interface DiagnosisFacts {
  readonly runtime: PlatformRuntime;
  /** Every adapter beside its settings check and its plugin-files check, in the engine's order. */
  readonly adapters: ReadonlyArray<{
    readonly engineAdapter: EngineAdapter;
    readonly settings: DiagnosticCheck;
    readonly plugin: DiagnosticCheck | null;
  }>;
  /** The staged-binary check, when some provider runs the staged binary. */
  readonly stagedBinary: DiagnosticCheck | null;
}

/** Each diagnosis's facts, keyed by the diagnosis {@link diagnoseInstallation} returned. */
const DIAGNOSIS_FACTS = new WeakMap<InstallationDiagnosis, DiagnosisFacts>();

/**
 * Diagnose the whole installation, writing nothing. The checks come in the engine's order: each
 * adapter's checks (Antigravity's settings check, then its plugin-files check when Antigravity is
 * set up — own command or staged/legacy plugin files — and does not point at a foreign status line;
 * Claude's status-line check with its hints, then its shadowed-status-line check, its mod check and
 * its hooks check when there are any), then the staged-binary check when some adapter's dry run
 * found agent-statusbar's own command in its settings or Claude's staged AgentPanelMod. A binary
 * nothing runs is never checked. Beside the checks it names the agents agent-statusbar is set up
 * for.
 */
export async function diagnoseInstallation(
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): Promise<InstallationDiagnosis> {
  const checks: Array<DiagnosticCheck> = [];
  const adapters: Array<{
    engineAdapter: EngineAdapter;
    settings: DiagnosticCheck;
    plugin: DiagnosticCheck | null;
  }> = [];
  let runsStagedBinary = false;
  const setUpFor: Array<AgentType> = [];
  for (const engineAdapter of ENGINE_ADAPTERS) {
    const diagnosis = await engineAdapter.diagnose(runtime);
    // Frozen copies, so a caller changing a settings or plugin-files check it was given cannot
    // change what repair attempts; the staged-binary check below is shared as it is.
    const plugin = diagnosis.plugin ? Object.freeze({ ...diagnosis.plugin }) : null;
    adapters.push({ engineAdapter, settings: Object.freeze({ ...diagnosis.settings }), plugin });
    checks.push(...diagnosis.checks);
    runsStagedBinary ||= diagnosis.runsStagedBinary;
    if (diagnosis.setUp) {
      setUpFor.push(engineAdapter.adapter.agent);
    }
  }
  const stagedBinary = runsStagedBinary ? inspectStagedBinary(runtime) : null;
  if (stagedBinary) {
    checks.push(stagedBinary);
  }
  const diagnosis: InstallationDiagnosis = Object.freeze({
    checks: Object.freeze(checks),
    setUpFor: Object.freeze(setUpFor),
  });
  DIAGNOSIS_FACTS.set(diagnosis, { runtime, adapters, stagedBinary });
  return diagnosis;
}

/**
 * Repair the installation `diagnosis` describes, through the runtime it was diagnosed with.
 *
 * Without `agent` it attempts exactly the adapters whose settings check is not ok and is fixable:
 * repairing one it cannot clear either fails (an invalid settings file) or leaves the answer
 * unchanged (a foreign entry it keeps). A settings check is fixable only for an agent agent-statusbar is
 * already set up for (`AdapterDiagnosis.setUp`), so it attempts no adapter agent-statusbar is not set up
 * for: it never sets one up. With `agent` it attempts that adapter whatever its check says, so the
 * user can see why, setting it up when it is not.
 *
 * Before any adapter, it stages a missing binary when it will attempt an adapter or when the
 * staged-binary check is fixable ({@link stageMissingBinary}), so no settings file it writes names
 * a binary that is not there. When it attempts none and that check is not fixable, it stages none.
 * From source it cannot stage one, so `doctor --fix` refuses before calling it while the binary is
 * missing (`stagedBinaryMissing` in `src/install/staging.ts`). If staging fails, nothing else is
 * written: every adapter it would have attempted is `not-repaired`. Otherwise every attempted
 * adapter is repaired in order, and one that fails never stops the next.
 *
 * After an adapter's settings, its plugin files are restaged as `setup` stages them when its repair
 * configured it, so a provider `doctor --fix <agent>` sets up has them too, or when its
 * plugin-files check is fixable and `agent` is unset or names it. A repair that kept a foreign
 * entry or failed does not by itself restage them: a kept foreign entry means agent-statusbar is not what
 * the provider runs.
 *
 * Returns the outcomes in order: the staged binary's when it acted, then for each adapter in the
 * engine's order its repair's when attempted and its plugin files' when they were staged or failed.
 */
export async function repairInstallation(
  diagnosis: InstallationDiagnosis,
  agent?: AgentType,
): Promise<Array<RepairOutcome>> {
  const facts = DIAGNOSIS_FACTS.get(diagnosis);
  if (facts === undefined) {
    throw new Error("repairInstallation takes a diagnosis that diagnoseInstallation returned");
  }
  const attempted = facts.adapters
    .filter(({ engineAdapter, settings }) =>
      agent !== undefined
        ? engineAdapter.adapter.agent === agent
        : settings.status !== "ok" && settings.fixable === true,
    )
    .map(({ engineAdapter }) => engineAdapter);
  const outcomes: Array<RepairOutcome> = [];
  if (attempted.length > 0 || facts.stagedBinary?.fixable) {
    try {
      const staged = stageMissingBinary(facts.runtime);
      if (staged !== null) {
        outcomes.push({ kind: "staged", path: staged.path });
      }
    } catch (error) {
      outcomes.push({ kind: "staging-failed", error: errorMessage(error) });
      for (const engineAdapter of attempted) {
        outcomes.push({ kind: "not-repaired", agent: engineAdapter.adapter.agent });
      }
      return outcomes;
    }
  }
  for (const { engineAdapter, plugin } of facts.adapters) {
    let configured = false;
    if (attempted.includes(engineAdapter)) {
      const repaired = await engineAdapter.repair(facts.runtime);
      outcomes.push(repaired);
      configured = repaired.kind === "configured";
    }
    const named = agent === undefined || engineAdapter.adapter.agent === agent;
    if (configured || (named && plugin?.fixable === true)) {
      const restaged = await engineAdapter.restagePluginFiles(facts.runtime);
      if (restaged !== null) {
        outcomes.push(restaged);
      }
    }
  }
  return outcomes;
}

/**
 * Uninstall the whole installation: reverse every adapter's plan in uninstall mode and remove its
 * plugin files, then remove the staged binary every provider shares ({@link removeStagedBinary}).
 * The cache root is not the installer's: `UninstallCommand` (`src/commands/uninstall.ts`) removes
 * it through `removeDefaultCacheRoot` (`src/readings/cacheRootRemoval.ts`).
 */
export async function uninstallInstallation(
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): Promise<InstallationUninstall> {
  const adapters: Array<UninstallResult> = [];
  for (const engineAdapter of ENGINE_ADAPTERS) {
    adapters.push(await engineAdapter.uninstall(runtime));
  }
  return { adapters, stagedBinary: removeStagedBinary(runtime) };
}
