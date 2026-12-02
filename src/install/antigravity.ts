/**
 * Antigravity's install adapter definition, {@link antigravityDefinition}: its settings file,
 * `~/.gemini/antigravity-cli/settings.json`, its one `statusLine` entry as `setup` and a repair
 * plan it ({@link planAntigravityEntry}), and the plugin files it stages, `pluginFiles`
 * (`src/install/pluginFiles.ts`). `defineInstallAdapter` (`src/install/engine.ts`) turns it into
 * an adapter in `src/install/installer.ts`.
 */

import path from "node:path";
import { antigravityAppDataDir } from "../providers/antigravityAppDataDir";
import { changeSentence, foreignSentence } from "./engine";
import { baseEntry, classifyEntry, planUninstall } from "./settingsIo";
import { stagedCommand } from "./staging";
import { SHARED_SETUP_FLAGS } from "./types";
import type {
  AdapterDefinition,
  AntigravityInstallOptions,
  EntryPlan,
  ExistingEntry,
  JsonObject,
  PlanMode,
} from "./types";

/** Antigravity's status-line command for the staged binary at `binaryPath`. */
function antigravityCommand(binaryPath: string): string {
  return stagedCommand(binaryPath, "statusline");
}

/**
 * Plan Antigravity's `statusLine` entry.
 *
 * A foreign entry is preserved unless replacement is explicit. Keys of the block we do not manage
 * are preserved, so a hand-tuned padding survives a rerun that did not pass `--padding`. Stacking
 * is kept as it is unless asked, and turning it off removes the key rather than writing `false`.
 * `setup` writes `enabled: true`, since an explicit setup is a request to run the HUD. In repair
 * mode agent-statusbar's own entry switched off with `enabled: false`, Antigravity's documented off
 * switch, keeps `false`; an absent or non-boolean `enabled` is still planned `true`.
 */
function planAntigravityEntry(
  existing: ExistingEntry,
  options: AntigravityInstallOptions,
  mode: PlanMode,
  command: string,
): EntryPlan {
  if (existing.kind === "foreign" && !options.replaceExisting) {
    return { action: "preserve", wanted: "write" };
  }
  const enabled = !(mode === "repair" && switchedOff(existing));
  const entry: JsonObject = { ...baseEntry(existing), type: "command", command, enabled };
  if (options.padding !== undefined) {
    entry.padding = options.padding;
  }
  if (options.stackWithDefault !== undefined) {
    if (options.stackWithDefault) {
      entry.stack_with_default = true;
    } else {
      delete entry.stack_with_default;
    }
  }
  return { action: "write", entry };
}

/** Whether an entry is agent-statusbar's own Antigravity line switched off with `enabled: false`. */
function switchedOff(existing: ExistingEntry): boolean {
  return existing.kind === "own" && existing.entry.enabled === false;
}

/**
 * Antigravity's install: `~/.gemini/antigravity-cli/settings.json`, one `statusLine` entry running
 * the staged binary by absolute path, with `enabled: true`; doctor and `--fix` keep an own entry's
 * `enabled: false` ({@link planAntigravityEntry}). Its `setup` also stages the embedded
 * `plugin.json` and bundled skill into `~/.gemini/antigravity-cli/plugins/agent-statusbar/`, which doctor
 * checks as `Antigravity Plugin Files` once that entry is agent-statusbar's own and `--fix` restages.
 */
export const antigravityDefinition: AdapterDefinition<AntigravityInstallOptions> = {
  agent: "antigravity",
  checkName: "Antigravity CLI Settings",
  acceptedFlags: [...SHARED_SETUP_FLAGS, "--stack-with-default", "--no-stack-with-default"],
  settingsPath: (runtime) => {
    const dir = antigravityAppDataDir(runtime);
    return dir ? path.join(dir, "settings.json") : null;
  },
  command: antigravityCommand,
  fromFlags: (flags) => ({
    padding: flags.padding,
    replaceExisting: flags.replaceExisting,
    stackWithDefault: flags.stackWithDefault,
  }),
  withDefaults: async (options) => options,
  planEntries: (settings, options, binaryPath, mode) => {
    const command = antigravityCommand(binaryPath);
    const existing = classifyEntry(settings.statusLine, command);
    const plan =
      mode === "uninstall"
        ? planUninstall(existing)
        : planAntigravityEntry(existing, options, mode, command);
    return [{ key: "statusLine", existing, plan }];
  },
  details: (summary) => {
    if (summary.foreign.length > 0) {
      return foreignSentence(summary.foreign);
    }
    if (summary.changes.length > 0) {
      return changeSentence(summary);
    }
    const found = `Found statusLine: ${summary.target.command}`;
    return summary.entries.some(({ existing }) => switchedOff(existing))
      ? `${found} (enabled = false: Antigravity shows its built-in status line; 'agent-statusbar setup antigravity' turns it back on)`
      : found;
  },
  artifact: {
    kind: "pluginFiles",
    files: {
      label: "Plugin files",
      noun: "plugin files",
      checkName: "Antigravity Plugin Files",
      directory: (runtime) => {
        const dir = antigravityAppDataDir(runtime);
        return dir ? path.join(dir, "plugins", "agent-statusbar") : null;
      },
      files: async (binaryPath) => (await import("./pluginFiles")).pluginFiles(binaryPath),
      // Only setup stages them here; a repair restages them after the settings, through
      // `restagePluginFilesWith` (`src/install/engine.ts`).
      action: (_options, _entries, mode) => (mode === "setup" ? "stage" : "leave"),
    },
  },
};
