/**
 * Claude Code's install adapter definition, {@link claudeDefinition}: its settings file
 * ({@link claudeSettingsPath}), its main `statusLine` plan ({@link planClaudeMainEntry}) and
 * native Vim indicator policy ({@link claudeLayoutShowsVimMode}), the AgentPanelMod it stages
 * ({@link AGENT_PANEL_MOD}), and doctor's Claude-only checks: the mod ({@link inspectAgentPanelMod}),
 * a project `statusLine` that outranks agent-statusbar's ({@link inspectClaudeShadowedStatusLine}), and
 * `disableAllHooks` ({@link inspectClaudeHooksSetting}). `defineInstallAdapter`
 * (`src/install/engine.ts`) turns it into an adapter in `src/install/installer.ts`.
 */

import path from "node:path";
import { ConfigEngine } from "../config/engine";
import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { configuredClaudeConfigDir } from "../providers/claudeConfigDir";
import { PROVIDER_DEFAULT_PRESETS } from "../providers/defaults";
import { discoverRepository } from "../workspace/repository";
import { changeSentence } from "./engine";
import type { EmbeddedFile } from "./pluginFiles";
import { baseEntry, classifyEntry, isObject, planUninstall } from "./settingsIo";
import {
  anyStagedFilePresent,
  holdsBytes,
  homePath,
  resolveStagedBinary,
  stagedCommand,
} from "./staging";
import { SHARED_SETUP_FLAGS } from "./types";
import type {
  AdapterDefinition,
  ClaudeInstallOptions,
  DiagnosticCheck,
  EntryPlan,
  ExistingEntry,
  JsonObject,
  PlannedEntry,
  PluginFiles,
} from "./types";

/** Claude's status-line command for the staged binary at `binaryPath`. */
function claudeCommand(binaryPath: string): string {
  return stagedCommand(binaryPath, "statusline", "claude");
}

/**
 * Default periodic refresh interval in seconds for Claude status-line entries.
 *
 * Claude already re-renders on every event that changes what the HUD shows, so the tick only keeps
 * time-driven facts fresh: clocks, idle Git state, and polled readings such as `battery` and
 * `command` output. 10 s halves the idle cost of 5 s; the 1 s Git TTL stays, since it cannot save a
 * refresh at an interval longer than itself.
 */
const DEFAULT_REFRESH_INTERVAL_SECONDS = 10;

/**
 * Whether Claude's resolved layout shows the Vim mode at every terminal width, which is when
 * hiding Claude's native Vim indicator loses nothing.
 *
 * The `vim` widget is the only widget that draws the Vim mode, so the answer is `true` only
 * when it appears in the base lines and in the replacement lines of every `LayoutBreakpoint`
 * (`src/config/types.ts`). A `vim` widget that only some widths render does not count. The
 * grammar folds a widget's type when it reads one, so a `Vim` that validates resolves to `vim`
 * and counts too.
 *
 * The config resolves exactly as `statusline claude` resolves it: {@link ConfigEngine.resolve}
 * with the provider default presets. A missing config resolves to Claude's default preset, and a
 * malformed or unreadable one to the same default the status line substitutes for it. This reads
 * the config file and writes nothing.
 */
async function claudeLayoutShowsVimMode(
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): Promise<boolean> {
  const { config } = await new ConfigEngine(runtime, PROVIDER_DEFAULT_PRESETS).resolve("claude");
  const lineSets = [config.lines, ...(config.layout?.breakpoints ?? []).map((bp) => bp.lines)];
  return lineSets.every((lines) =>
    lines.some((line) => line.some((widget) => widget.type === "vim")),
  );
}

/**
 * Set, keep, or drop `refreshInterval` on a Claude status-line entry.
 *
 * An explicit interval is written and `null` removes it. Unset keeps whatever an owned entry
 * carries, its absence included, so a `--no-refresh` survives a rerun; only a new or taken-over
 * entry without one gets the default interval.
 */
function applyRefreshInterval(
  entry: JsonObject,
  requested: number | null | undefined,
  existing: ExistingEntry,
): void {
  if (requested === null) {
    delete entry.refreshInterval;
  } else if (requested !== undefined) {
    entry.refreshInterval = requested;
  } else if (existing.kind !== "own") {
    entry.refreshInterval ??= DEFAULT_REFRESH_INTERVAL_SECONDS;
  }
}

/**
 * Plan Claude's main `statusLine` entry.
 *
 * A foreign entry is preserved unless replacement is explicit. Unmanaged keys of an entry we write
 * survive the merge.
 */
function planClaudeMainEntry(
  existing: ExistingEntry,
  options: ClaudeInstallOptions,
  command: string,
): EntryPlan {
  if (existing.kind === "foreign" && !options.replaceExisting) {
    return { action: "preserve", wanted: "write" };
  }
  const entry: JsonObject = { ...baseEntry(existing), type: "command", command };
  applyRefreshInterval(entry, options.refreshInterval, existing);
  if (options.padding !== undefined) {
    entry.padding = options.padding;
  }
  entry.hideVimModeIndicator = options.hideVimModeIndicator ?? false;
  return { action: "write", entry };
}

/** How Claude's check names what one managed key holds. */
function claudeOwnership(existing: ExistingEntry): string {
  switch (existing.kind) {
    case "own":
      return "agent-statusbar";
    case "foreign":
      return `custom (${String(existing.entry.command)})`;
    case "none":
      return "missing";
  }
}

/**
 * Claude Code keeps workspace trust per project in its account file,
 * `$CLAUDE_CONFIG_DIR/.claude.json` when that is set, else `~/.claude.json`, a file it "writes for
 * itself" (https://code.claude.com/docs/en/settings) and whose format is not documented. The
 * installer does not parse it, so trust is a hint, pointing at the one documented way to observe
 * it (https://code.claude.com/docs/en/statusline, "Workspace trust required").
 */
const CLAUDE_TRUST_HINT =
  "Claude Code runs no status line until the folder, or a parent whose trust extends to it, " +
  "is trusted; 'claude --debug' logs 'Status line command skipped: workspace trust not accepted'";

/**
 * `allowManagedHooksOnly` takes effect only in managed settings
 * (https://code.claude.com/docs/en/settings-reference#allowmanagedhooksonly), and the installer
 * knows no managed-settings path, so it is a hint rather than a check.
 */
const CLAUDE_MANAGED_HINT =
  "If your organisation manages Claude Code, its managed settings can restrict the status line " +
  "to managed settings with allowManagedHooksOnly; '/status' in Claude Code lists them under " +
  "'Setting sources'";

/**
 * Safe mode is chosen per launch, by `claude --safe-mode` or `CLAUDE_CODE_SAFE_MODE` in Claude's
 * own environment (https://code.claude.com/docs/en/whats-new/2026-w24), so doctor can never see it.
 */
const CLAUDE_SAFE_MODE_HINT =
  "A session started with 'claude --safe-mode' or CLAUDE_CODE_SAFE_MODE runs no custom status line";

/**
 * The hints for Claude's status-line check. Trust and managed settings are always hinted, because
 * doctor can see neither. Safe mode is hinted only when the status-line check otherwise passes: the
 * check is ok, no shadowed-status-line warning already explains why agent-statusbar's does not show, and
 * no `disableAllHooks` warning already explains a missing status line.
 */
function claudeStatusLineHints(
  statusLines: DiagnosticCheck,
  shadowed: DiagnosticCheck | null,
  hooks: DiagnosticCheck | null,
): Array<string> {
  const hints = [CLAUDE_TRUST_HINT, CLAUDE_MANAGED_HINT];
  if (statusLines.status === "ok" && shadowed === null && hooks === null) {
    hints.push(CLAUDE_SAFE_MODE_HINT);
  }
  return hints;
}

/** Claude Code's config directory: `$CLAUDE_CONFIG_DIR`, else `~/.claude`; `null` without either. */
function claudeConfigDir(runtime: PlatformRuntime): string | null {
  return configuredClaudeConfigDir(runtime) ?? homePath(runtime, ".claude");
}

/** Claude Code's user settings file: `<configDir>/settings.json`, or `null` without one. */
function claudeSettingsPath(runtime: PlatformRuntime): string | null {
  const configDir = claudeConfigDir(runtime);
  return configDir === null ? null : path.join(configDir, "settings.json");
}

/**
 * The mod that draws agent-statusbar's row in Claude's agent panel, in Claude's skills
 * directory, which Claude Code loads at the next session as `agent-statusbar@skills-dir`. Setup stages it
 * unless `--no-agent-panel` asks it to remove it. A repair stages it where a flagless setup would and
 * the user cannot have said `--no-agent-panel`: when it writes Claude's main entry where there was
 * none. A bare repair does that only when agent-statusbar is set up for Claude by a staged file of this
 * mod; `doctor --fix claude` does it wherever the entry is missing. Otherwise a repair leaves it
 * as it is: a missing mod beside agent-statusbar's main entry is how `--no-agent-panel` looks.
 */
const AGENT_PANEL_MOD: PluginFiles<ClaudeInstallOptions> = {
  label: "Mod",
  noun: "the agent-panel mod",
  checkName: "Claude Code Agent-Panel Mod",
  directory: (runtime) => {
    const configDir = claudeConfigDir(runtime);
    return configDir === null ? null : path.join(configDir, "skills", "agent-statusbar");
  },
  files: async (binaryPath) => (await import("./claudeModFiles")).claudeModFiles(binaryPath),
  action: (options, entries, mode) => {
    if (mode === "setup") {
      return (options.agentPanel ?? true) ? "stage" : "remove";
    }
    const mainMissing = entries.some(
      ({ key, existing }) => key === "statusLine" && existing.kind === "none",
    );
    return mainMissing ? "stage" : "leave";
  },
};

/**
 * What doctor cannot see about the staged mod: the Claude Code version and surface that draw it,
 * the switches that stop every mod loading, and the one command that shows it loaded.
 */
const AGENT_PANEL_MOD_HINTS: ReadonlyArray<string> = [
  "Claude Code 2.1.328 or later draws the mod's rows, in the terminal and VS Code's Focus view; " +
    "until its first batch lands, and wherever no mod runs, Claude Code draws its own agent rows",
  "No mod loads under 'claude --safe-mode', '--bare' or disableAllHooks, or where an " +
    "organisation sets allowManagedModsOnly or leaves skills-directory plugins out of its allowlist",
  "'claude plugin list' shows agent-statusbar@skills-dir as loaded once a session has started with it",
];

/**
 * Doctor's check of the agent-panel mod, judged against the files this agent-statusbar would stage for
 * the staged binary, and whether any of them is there (so the mod runs the staged binary). First
 * match wins:
 *
 * 1. Every file holds exactly the bytes setup would stage: `ok`, with the hints.
 * 2. None is there, and a repair would stage it ({@link AGENT_PANEL_MOD}): `warn`, never fixable.
 *    A repair stages it only where Claude's main entry is missing, so with no file of the mod there
 *    agent-statusbar is not set up for Claude and a bare repair does not attempt it. It carries the
 *    settings check's remedy, `setup claude`, the one that clears both.
 * 3. None is there: `ok`. Beside agent-statusbar's main entry that is how `--no-agent-panel` looks.
 * 4. Otherwise some file is missing or differs: `warn`, naming them; only setup restages it, unless
 *    a repair writes Claude's main entry where there was none and restages it with it.
 *
 * Without a home directory there is no mod to check, and the settings check already fails.
 */
async function inspectAgentPanelMod(
  runtime: PlatformRuntime,
  settings: DiagnosticCheck,
  entries: ReadonlyArray<PlannedEntry>,
): Promise<{ readonly check: DiagnosticCheck; readonly present: boolean } | null> {
  const directory = AGENT_PANEL_MOD.directory(runtime);
  const binary = resolveStagedBinary(runtime);
  if (directory === null || "error" in binary) {
    return null;
  }
  const name = AGENT_PANEL_MOD.checkName;
  const files = await AGENT_PANEL_MOD.files(binary.path);
  const at = (file: EmbeddedFile) => path.join(directory, file.path);
  const present = anyStagedFilePresent(runtime, directory, files);
  const differing = files
    .filter((file) => !holdsBytes(runtime, at(file), Buffer.from(file.text, "utf8")))
    .map((file) => file.path);
  if (differing.length === 0) {
    return {
      present,
      check: {
        name,
        status: "ok",
        details: `Staged at ${directory}`,
        hints: [...AGENT_PANEL_MOD_HINTS],
      },
    };
  }
  if (!present && AGENT_PANEL_MOD.action({}, entries, "repair") === "stage") {
    return {
      present,
      check: {
        name,
        status: "warn",
        details: `Not staged at ${directory}`,
        ...(settings.remedy ? { remedy: settings.remedy } : {}),
      },
    };
  }
  if (!present) {
    return {
      present,
      check: {
        name,
        status: "ok",
        details:
          `Not staged at ${directory}; 'agent-statusbar setup claude' stages it, and ` +
          "'--no-agent-panel' leaves it out",
      },
    };
  }
  return {
    present,
    check: {
      name,
      status: "warn",
      details: `${directory} differs from this agent-statusbar's mod: ${differing.join(", ")}`,
      remedy: "Run 'agent-statusbar setup claude'",
    },
  };
}

/** One Claude settings file that can carry `disableAllHooks`, named as the Claude docs name it. */
interface ClaudeSettingsLayer {
  readonly layer: "project-local" | "project" | "user";
  readonly path: string;
}

/**
 * The Claude settings files doctor can read, highest precedence first: project-local
 * `.claude/settings.local.json`, project `.claude/settings.json`, then user
 * `$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`
 * (https://code.claude.com/docs/en/settings, "Settings precedence").
 *
 * The shared `.claude/settings.json` is looked up under the directory doctor runs in, which is
 * where Claude Code reads it when launched in the same directory. `settings.local.json` is read
 * where Claude Code reads it, {@link claudeLocalSettingsRoot}: at the git repository root, or at
 * the main checkout's root from a linked worktree, and under the working directory outside a
 * repository or when that root is the home directory. Only that one local file is read: since
 * 2.1.211 the root's file wins over a leftover one in the starting directory, which Claude Code
 * ignores, so doctor ignores it too (https://code.claude.com/docs/en/settings). When the project
 * file is the user file, as it is in the home directory with `CLAUDE_CONFIG_DIR` unset, it is read
 * once, as the user layer. Both comparisons are by real path ({@link sameLocation}), so they hold
 * when HOME or the working directory reaches that directory through a symbolic link.
 *
 * Two layers above project-local are out of doctor's sight: managed settings, whose path doctor
 * does not know, and the command line, `claude --settings '{"disableAllHooks": true}'`, which
 * takes precedence over project and local settings (https://code.claude.com/docs/en/hooks,
 * "Disable or remove hooks") and exists only for that launch.
 */
function claudeSettingsLayers(runtime: PlatformRuntime): Array<ClaudeSettingsLayer> {
  const userPath = claudeSettingsPath(runtime);
  const projectPath = path.join(runtime.cwd(), ".claude", "settings.json");
  const localPath = path.join(claudeLocalSettingsRoot(runtime), ".claude", "settings.local.json");
  const layers: Array<ClaudeSettingsLayer> = [{ layer: "project-local", path: localPath }];
  if (userPath === null || !sameLocation(runtime, projectPath, userPath)) {
    layers.push({ layer: "project", path: projectPath });
  }
  if (userPath !== null) {
    layers.push({ layer: "user", path: userPath });
  }
  return layers;
}

/**
 * The directory whose `.claude/settings.local.json` Claude Code reads for a session started in
 * `runtime.cwd()`.
 *
 * Inside a git repository that is the repository root, found by the same bounded walk the status
 * line uses ({@link discoverRepository}). A linked worktree (`gitDir !== commonDir`) reads the
 * main checkout's root, the parent of a common dir named `.git`; a common dir with any other name,
 * such as a bare repository's `project.git`, has no main checkout beside it, so the worktree's own
 * root stands in. A Jujutsu workspace with no colocated Git directory is not a git repository.
 * Outside a repository, or when the root is the home directory, the working directory is used; "is
 * the home directory" compares real paths.
 */
function claudeLocalSettingsRoot(runtime: PlatformRuntime): string {
  const cwd = runtime.cwd();
  const identity = discoverRepository(cwd, runtime);
  if (!identity || identity.gitDir === "") {
    return cwd;
  }
  const { worktreeRoot, gitDir, commonDir } = identity;
  const root =
    gitDir !== commonDir && path.basename(commonDir) === ".git"
      ? path.dirname(commonDir)
      : worktreeRoot;
  const home = runtime.homedir();
  return home && sameLocation(runtime, home, root) ? cwd : root;
}

/**
 * Whether two paths name the same filesystem entry, by real path, so a HOME or a working directory
 * reached through a symbolic link (macOS's `/tmp` is `/private/tmp`) still matches the directory
 * it points at. A path whose real path cannot be read, such as a settings file that does not exist
 * yet, is compared by `path.resolve` instead.
 */
function sameLocation(runtime: PlatformRuntime, left: string, right: string): boolean {
  const canonical = (filePath: string) => runtime.realpathSync(filePath) ?? path.resolve(filePath);
  return canonical(left) === canonical(right);
}

/**
 * Warn when Claude Code's settings files leave `disableAllHooks` `true`, which stops it running
 * agent-statusbar's status line; otherwise return no check.
 *
 * This key does not follow ordinary precedence. Since 2.1.353 a `true` in user settings wins over a
 * project's `.claude/settings.json`, but not over `settings.local.json` (Claude Code's changelog;
 * the hooks page still says a project's `false` overrides it). Observed on 2.1.354, a user `false`
 * does not win the same way: a project's `true` still turns hooks off. So among the layers doctor
 * can read, {@link claudeSettingsLayers}, a project-local boolean decides it, and without one a
 * `true` in either other layer does. The warning names that layer and file; that function says
 * which files Claude Code may read that doctor does not. With `true` outside managed settings, Claude runs only a
 * managed `statusLine`, "and with no managed `statusLine` the status line is disabled"
 * (https://code.claude.com/docs/en/statusline, "Troubleshooting").
 *
 * `allowManagedHooksOnly` is deliberately not read. Its scope is managed settings only
 * (https://code.claude.com/docs/en/settings-reference#allowmanagedhooksonly), so the same key in
 * any file here has no effect, and doctor knows no managed path; Claude's status-line check hints
 * at it instead ({@link CLAUDE_MANAGED_HINT}).
 *
 * Only a skipped status line of agent-statusbar's own is worth a warning, so the check is gated on the
 * user layer holding agent-statusbar's own `statusLine`, judged against the staged binary's command as
 * the status-line check judges it. A staged mod alone gives no check: the mod check's own hints
 * ({@link AGENT_PANEL_MOD_HINTS}), attached when the staged mod matches this build, already name
 * `disableAllHooks`, and this warning talks about the status line. A user layer without it, with
 * another tool's, or that is missing or will not parse gives no check: the status-line check
 * already says agent-statusbar's entry is missing, or that another tool's line is Claude's. Without a
 * home directory, where there is no staged binary, there is no check, as there is no
 * shadowed-status-line check ({@link inspectClaudeShadowedStatusLine}).
 *
 * A missing file, a file that will not parse, and a non-boolean value leave the decision to the
 * other layers: the user file's own parse failure is already reported by {@link claudeDefinition}'s
 * check, and this check reports only what Claude would act on. The check
 * has its own name so that `doctor --fix`, which rewrites `statusLine`, never takes it for a
 * status-line fault: removing the key is the user's edit to make, not agent-statusbar's.
 */
function inspectClaudeHooksSetting(
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): DiagnosticCheck | null {
  const owned = claudeUserEntries(runtime);
  if (owned === null || owned.main !== "own") {
    return null;
  }
  for (const { layer, path: settingsPath } of owned.layers) {
    if (runtime.statSync(settingsPath) === null) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(runtime.readFileSync(settingsPath));
    } catch {
      continue;
    }
    if (!isObject(parsed) || typeof parsed.disableAllHooks !== "boolean") {
      continue;
    }
    if (!parsed.disableAllHooks) {
      if (layer === "project-local") {
        return null;
      }
      continue;
    }
    return {
      name: "Claude Code Hooks",
      status: "warn",
      details:
        `disableAllHooks is true in ${layer} settings (${settingsPath}), ` +
        "so Claude Code skips agent-statusbar's status line",
      remedy: `Remove disableAllHooks from ${settingsPath}, or set it to false`,
    };
  }
  return null;
}

/**
 * Warn when the user settings hold agent-statusbar's own `statusLine` and a project or project-local
 * `statusLine` that runs another command outranks it; otherwise return no check.
 *
 * Claude Code reads `statusLine` from any settings file
 * (https://code.claude.com/docs/en/settings-reference, "statusLine"), and project-local settings
 * outrank project settings, which outrank user settings
 * (https://code.claude.com/docs/en/settings, "Settings precedence"). Setup writes only the user
 * file, so another `statusLine` in either project layer replaces the HUD in that project while
 * the status-line check, which reads the user file, is ok.
 *
 * Only agent-statusbar's own entry in the user layer can be shadowed. A user layer with no entry, with
 * another tool's, or that is missing or will not parse gives no check: nothing of agent-statusbar's is
 * replaced, and the remedy would have the user delete a working project status line. Otherwise
 * the project-local and project layers of {@link claudeSettingsLayers} are walked in that order.
 * A missing file, a file that will not parse, and a layer whose
 * `statusLine` is not an entry ({@link classifyEntry}'s `none`) leave the decision to the next
 * layer; the first layer carrying an entry decides it. agent-statusbar's own command there shadows
 * nothing, whatever a lower layer holds; another command warns, naming the layer, the file and
 * the command. Own is judged against the staged binary's command, as the status-line check judges
 * it, so without a home directory, where there is no staged binary, there is no check.
 *
 * The check has its own name so that `doctor --fix`, which rewrites the user file's `statusLine`,
 * never takes it for a status-line fault: removing the project entry is the user's edit to make.
 * Antigravity reads its `statusLine` from its user settings file alone, so it has no such check.
 */
function inspectClaudeShadowedStatusLine(runtime: PlatformRuntime): DiagnosticCheck | null {
  const owned = claudeUserEntries(runtime);
  if (owned === null || owned.main !== "own") {
    return null;
  }
  for (const { layer, path: settingsPath } of owned.layers) {
    if (layer === owned.user.layer) {
      continue;
    }
    const entry = readClaudeStatusLine(runtime, settingsPath, owned.own);
    if (entry.kind === "none") {
      continue;
    }
    if (entry.kind === "own") {
      return null;
    }
    return {
      name: "Claude Code Project Status Line",
      status: "warn",
      details:
        `statusLine in ${layer} settings (${settingsPath}) runs ${String(entry.entry.command)}, ` +
        "and outranks the user settings' statusLine in this project",
      remedy: `Remove statusLine from ${settingsPath}`,
    };
  }
  return null;
}

/**
 * What agent-statusbar owns in the Claude user settings, the one reading both
 * {@link inspectClaudeHooksSetting} and {@link inspectClaudeShadowedStatusLine} gate on: the
 * layers of {@link claudeSettingsLayers}, the user layer among them, agent-statusbar's own command for
 * the staged binary, and how the user file's `statusLine` compares with it
 * ({@link readClaudeStatusLine}). `null` without a staged binary path, as without a home
 * directory, or without a user layer.
 */
function claudeUserEntries(runtime: PlatformRuntime): {
  readonly layers: ReadonlyArray<ClaudeSettingsLayer>;
  readonly user: ClaudeSettingsLayer;
  readonly own: string;
  readonly main: ExistingEntry["kind"];
} | null {
  const binary = resolveStagedBinary(runtime);
  if ("error" in binary) {
    return null;
  }
  const own = claudeCommand(binary.path);
  const layers = claudeSettingsLayers(runtime);
  const user = layers.find(({ layer }) => layer === "user");
  if (user === undefined) {
    return null;
  }
  return {
    layers,
    user,
    own,
    main: readClaudeStatusLine(runtime, user.path, own).kind,
  };
}

/**
 * The `statusLine` entry of the Claude settings file at `settingsPath`, judged against agent-statusbar's
 * own command `own`; a missing file, one that will not parse and one that holds no object hold no
 * entry ({@link classifyEntry}'s `none`).
 */
function readClaudeStatusLine(
  runtime: PlatformRuntime,
  settingsPath: string,
  own: string,
): ExistingEntry {
  if (runtime.statSync(settingsPath) === null) {
    return { kind: "none" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(runtime.readFileSync(settingsPath));
  } catch {
    return { kind: "none" };
  }
  return isObject(parsed) ? classifyEntry(parsed.statusLine, own) : { kind: "none" };
}

/**
 * Claude's install: `$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`, and the
 * main `statusLine` running the staged binary by absolute path, so which binary Claude runs does
 * not depend on the PATH Claude Code was launched with; and the agent-panel mod
 * ({@link AGENT_PANEL_MOD}), which runs the same binary. Its checks are the status-line check,
 * carrying its hints, then the shadowed-status-line check when a project layer's `statusLine`
 * outranks agent-statusbar's own user entry, then the mod check, then the `disableAllHooks` check when
 * that setting would stop Claude running agent-statusbar's own user entry.
 */
export const claudeDefinition: AdapterDefinition<ClaudeInstallOptions> = {
  agent: "claude",
  checkName: "Claude Code Status Lines",
  acceptedFlags: [
    ...SHARED_SETUP_FLAGS,
    "--refresh-interval",
    "--no-refresh",
    "--hide-vim-mode-indicator",
    "--show-vim-mode-indicator",
    "--agent-panel",
    "--no-agent-panel",
  ],
  settingsPath: claudeSettingsPath,
  command: claudeCommand,
  fromFlags: (flags) => ({
    padding: flags.padding,
    replaceExisting: flags.replaceExisting,
    refreshInterval: flags.refreshInterval,
    hideVimModeIndicator: flags.hideVimModeIndicator,
    agentPanel: flags.agentPanel,
  }),
  // An explicit flag wins in both directions. Otherwise Claude's native indicator is hidden only
  // when the layout draws the Vim mode at every width, so rerunning setup after a layout change
  // corrects the key.
  withDefaults: async (options, runtime) => ({
    ...options,
    hideVimModeIndicator: options.hideVimModeIndicator ?? (await claudeLayoutShowsVimMode(runtime)),
  }),
  planEntries: (settings, options, binaryPath, mode) => {
    const command = claudeCommand(binaryPath);
    const main = classifyEntry(settings.statusLine, command);
    return [
      {
        key: "statusLine",
        existing: main,
        plan:
          mode === "uninstall" ? planUninstall(main) : planClaudeMainEntry(main, options, command),
      },
    ];
  },
  // The on-disk values, not the planned ones: a `hideVimModeIndicator` the layout no longer
  // matches is not drift, so the check shows what Claude Code is reading now.
  details: (summary) => {
    const { entries, changes } = summary;
    const onDisk = (key: string): ExistingEntry =>
      entries.find((planned) => planned.key === key)?.existing ?? { kind: "none" };
    const main = onDisk("statusLine");
    const refresh = main.kind === "none" ? undefined : main.entry.refreshInterval;
    const hideVim = main.kind === "none" ? undefined : main.entry.hideVimModeIndicator;
    const shape = [
      `main=${claudeOwnership(main)}`,
      `refresh=${typeof refresh === "number" ? `${refresh}s` : "event-only"}`,
      `native-vim=${hideVim === true ? "hidden" : "shown"}`,
    ].join(", ");
    return changes.length > 0 ? `${shape}; ${changeSentence(summary)}` : shape;
  },
  // The hints ride on the status-line check they qualify; the shadowed-status-line and hooks checks
  // each have their own name so that `doctor --fix`, which rewrites `statusLine`, never takes
  // either for a status-line fault. A staged mod runs the staged binary, so it has the binary
  // checked as a settings entry would.
  checks: async (settings, runtime, entries) => {
    const shadowed = inspectClaudeShadowedStatusLine(runtime);
    const hooks = inspectClaudeHooksSetting(runtime);
    const mod = await inspectAgentPanelMod(runtime, settings, entries);
    const statusLines = { ...settings, hints: claudeStatusLineHints(settings, shadowed, hooks) };
    return {
      checks: [statusLines, shadowed, mod?.check ?? null, hooks].filter((check) => check !== null),
      runsStagedBinary: mod?.present ?? false,
    };
  },
  artifact: { kind: "mod", files: AGENT_PANEL_MOD },
};
