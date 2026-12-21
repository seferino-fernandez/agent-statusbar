/**
 * What agent-statusbar stages beside a provider's settings, and how doctor and uninstall find it again:
 * the one binary every provider runs ({@link stagedBinaryPath}, {@link stageRunningBinary},
 * {@link inspectStagedBinary}, {@link removeStagedBinary}) and a provider's plugin files or mod
 * ({@link stagePluginFiles}, {@link removePluginFiles}, and for plugin files only
 * {@link inspectPluginFiles}). Every staged file, and every settings file through
 * `writeSettingsFile` (`src/install/settingsIo.ts`), is replaced atomically by {@link stageBytes};
 * removal never follows a link ({@link removeStagedFiles}).
 */

import path from "node:path";
import { errorCode, errorMessage, quoteShellArg } from "../platform/primitives";
import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import type { FileStat, PlatformRuntime } from "../platform/platformRuntime";
import type { AgentType } from "../providers/types";
import type { EmbeddedFile } from "./pluginFiles";
import { HOME_REMEDY, NO_HOME_ERROR } from "./types";
import type {
  DiagnosticCheck,
  InstallOptions,
  LeftInPlaceReason,
  PluginFiles,
  StagedArtifact,
  StagedRemoval,
  StageOutcome,
} from "./types";

/** The staged binary's mode: every provider runs it, so it is executable by all. */
const BINARY_MODE = 0o755;

/** A staged plugin file's mode: Antigravity reads it, nothing runs it. */
const PLUGIN_FILE_MODE = 0o644;

/** The name every staging temporary file starts with, beside its target. */
const STAGE_TEMPORARY_PREFIX = ".agent-statusbar.stage-";

/** The doctor check that reports the staged binary. */
const STAGED_BINARY_CHECK = "Staged agent-statusbar Binary";

/** How the user chooses which bytes are staged: only `setup`, run from the binary they want. */
const SETUP_FROM_WANTED_BINARY =
  "'setup' from the agent-statusbar binary you want staged (for example 'agent-statusbar setup claude')";

/** Why the running binary cannot be staged when Bun is running the source: there is none. */
const FROM_SOURCE_ERROR =
  "setup stages the compiled agent-statusbar binary, and this is running from source";

/** `<home>/<segments...>`, or `null` without a home directory. */
export function homePath(runtime: PlatformRuntime, ...segments: Array<string>): string | null {
  const home = runtime.homedir();
  return home ? path.join(home, ...segments) : null;
}

/**
 * Where `setup` stages the compiled agent-statusbar: `<home>/.local/share/agent-statusbar/bin/agent-statusbar`,
 * the one binary both providers run. `null` without a home directory. Path arithmetic only; the
 * file may not exist.
 *
 * `XDG_DATA_HOME` is deliberately not consulted. Doctor decides whether a settings command is
 * agent-statusbar's own by comparing it with the command built from this path, so the path must come out
 * the same in every environment `setup` and `doctor` run in.
 */
export function stagedBinaryPath(
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): string | null {
  return homePath(runtime, ".local", "share", "agent-statusbar", "bin", "agent-statusbar");
}

/**
 * The staged binary path, or why no command can name it. A provider runs the path as one POSIX
 * shell word, and a line break would silently split the command, so a path holding one is refused.
 */
export function resolveStagedBinary(
  runtime: PlatformRuntime,
): { path: string } | { error: string } {
  const binaryPath = stagedBinaryPath(runtime);
  if (binaryPath === null) {
    return { error: NO_HOME_ERROR };
  }
  if (/[\r\n]/.test(binaryPath)) {
    return { error: `The staged binary path must not contain line breaks: ${binaryPath}` };
  }
  return { path: binaryPath };
}

/** A command running the staged binary at `binaryPath` with `args`, the path POSIX-quoted. */
export function stagedCommand(binaryPath: string, ...args: Array<string>): string {
  return [quoteShellArg(binaryPath), ...args].join(" ");
}

/**
 * Every byte of the regular file at `filePath`, through `readFileRangeBytes`. Fewer bytes than its
 * size is a failure, never a shorter file.
 */
export function readFileBytes(runtime: PlatformRuntime, filePath: string): Uint8Array {
  const stat = runtime.statSync(filePath);
  if (!stat?.isFile()) {
    throw new Error(`${filePath} is not a readable file`);
  }
  const bytes = runtime.readFileRangeBytes(filePath, 0, stat.size);
  if (bytes.byteLength !== stat.size) {
    throw new Error(`Short read of ${filePath}: ${bytes.byteLength} of ${stat.size} bytes`);
  }
  return bytes;
}

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left.buffer, left.byteOffset, left.byteLength).equals(right);
}

/** Whether `filePath` is a regular file holding exactly `bytes`. Never throws. */
export function holdsBytes(runtime: PlatformRuntime, filePath: string, bytes: Uint8Array): boolean {
  try {
    const stat = runtime.statSync(filePath);
    if (!stat?.isFile() || stat.size !== bytes.byteLength) {
      return false;
    }
    return sameBytes(readFileBytes(runtime, filePath), bytes);
  } catch {
    return false;
  }
}

/**
 * Write `bytes` to `target` with `mode`, atomically, without skipping an existing file or
 * following a symbolic link at `target`.
 *
 * The bytes go to a uniquely named temporary file beside the target, created exclusively with the
 * mode, which is then renamed over the target. The rename replaces any existing file or link at
 * `target` without following a link, and keeps any process holding the old file on its open
 * descriptor. The target is then read back with `lstatSync` to verify it is a regular file holding
 * `bytes`, and a mismatch is an error.
 *
 * The temporary file is removed on any failure after it was created, so none is left behind unless
 * that removal itself fails (`unlinkSync` swallows a failed removal). Throws on failure.
 */
export function writeBytesAtomically(
  runtime: PlatformRuntime,
  target: string,
  bytes: Uint8Array,
  mode: number,
): void {
  const directory = path.dirname(target);
  // Deliberately no mode: `~/.local/share` and Antigravity's plugin tree are shared with other
  // tools, and `mkdirSync` chmods a directory that already exists when given one (as in
  // `writeSettings` in `src/install/settingsIo.ts`).
  runtime.mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `${STAGE_TEMPORARY_PREFIX}${crypto.randomUUID()}`);
  try {
    runtime.writeFileBytesSync(temporary, bytes, { mode, flag: "wx" });
    runtime.renameSync(temporary, target);
    const stat = runtime.lstatSync(target);
    if (
      !stat ||
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size !== bytes.byteLength ||
      !sameBytes(readFileBytes(runtime, target), bytes)
    ) {
      throw new Error(`${target} does not hold the bytes just staged`);
    }
  } catch (error) {
    // An `EEXIST` means the exclusive create found a file it did not make: not ours to remove.
    if (errorCode(error) !== "EEXIST") {
      runtime.unlinkSync(temporary);
    }
    throw error;
  }
}

/**
 * Stage `bytes` at `target` with `mode`, atomically. Staged artifacts and provider settings files
 * (through `writeSettingsFile` in `src/install/settingsIo.ts`) are both replaced this way.
 *
 * A target already holding exactly these bytes is left alone, whatever its mode: the mode is not
 * drift, and an unchanged mtime is how a rerun shows it wrote nothing. Otherwise the bytes are
 * written through {@link writeBytesAtomically}. Throws on failure.
 */
export function stageBytes(
  runtime: PlatformRuntime,
  target: string,
  bytes: Uint8Array,
  mode: number,
): StageOutcome {
  if (holdsBytes(runtime, target, bytes)) {
    return "already current";
  }
  writeBytesAtomically(runtime, target, bytes, mode);
  return "staged";
}

/**
 * Stage the running compiled executable at {@link stagedBinaryPath}, mode 0o755, as `setup` does
 * and `doctor --fix` does for a missing one. Throws from source, without a usable staged path, or
 * when staging fails.
 */
export function stageRunningBinary(
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): StagedArtifact {
  const executable = runtime.compiledExecutablePath();
  if (executable === null) {
    throw new Error(FROM_SOURCE_ERROR);
  }
  const binary = resolveStagedBinary(runtime);
  if ("error" in binary) {
    throw new Error(binary.error);
  }
  const outcome = stageBytes(runtime, binary.path, readFileBytes(runtime, executable), BINARY_MODE);
  return { label: "Binary", path: binary.path, outcome };
}

/**
 * `doctor --fix`'s staging: stage the running binary only when this is a compiled agent-statusbar and
 * nothing at all is at the staged path. Returns `null` when there is nothing to do; throws when
 * staging fails.
 *
 * A staged binary with other bytes is left alone: only `setup`, run from the binary the user wants,
 * chooses which bytes are staged, so an older agent-statusbar cannot downgrade it through `--fix`.
 */
export function stageMissingBinary(
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): StagedArtifact | null {
  if (runtime.compiledExecutablePath() === null || !stagedBinaryMissing(runtime)) {
    return null;
  }
  return stageRunningBinary(runtime);
}

/**
 * Whether nothing at all is at {@link stagedBinaryPath}, a link not followed: what
 * {@link stageMissingBinary} stages over, and what makes `doctor --fix` refuse from source. `false`
 * without a home directory, since there is then no staged path to be missing.
 */
export function stagedBinaryMissing(
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): boolean {
  const binaryPath = stagedBinaryPath(runtime);
  return binaryPath !== null && stagedEntry(runtime, binaryPath) === null;
}

/**
 * What is at the staged path without following a link: `null` for nothing, an `Error` when it
 * cannot be inspected (a path component that is a file), which is something, not nothing.
 */
function stagedEntry(runtime: PlatformRuntime, binaryPath: string): FileStat | Error | null {
  try {
    return runtime.lstatSync(binaryPath);
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/** `lstatSync`, with a path that cannot be inspected (a file as a path component) as `null`. */
export function lstatOrNull(runtime: PlatformRuntime, filePath: string): FileStat | null {
  const entry = stagedEntry(runtime, filePath);
  return entry instanceof Error ? null : entry;
}

/**
 * Whether any of `files` is at its staged path under `directory`, judged without following a link
 * ({@link lstatOrNull}), so a dangling link there counts and an empty `directory` does not.
 */
export function anyStagedFilePresent(
  runtime: PlatformRuntime,
  directory: string,
  files: ReadonlyArray<EmbeddedFile>,
): boolean {
  return files.some((file) => lstatOrNull(runtime, path.join(directory, file.path)) !== null);
}

/** Whether `directory` is a directory and not a link to one, judged without following it. */
function isRealDirectory(runtime: PlatformRuntime, directory: string): boolean {
  const stat = lstatOrNull(runtime, directory);
  return stat !== null && !stat.isSymbolicLink() && stat.isDirectory();
}

/** Why a directory {@link removeStagedFiles} stopped at is still there. */
function leftReason(stat: FileStat): LeftInPlaceReason {
  if (stat.isSymbolicLink()) {
    return "symbolic link";
  }
  return stat.isDirectory() ? "not empty" : "not a directory";
}

/**
 * An adapter's legacy plugin directory when it is distinct from the current plugin directory, or
 * `null` when the adapter has none or both resolve to the same path.
 */
export function legacyPluginDirectory<Options extends InstallOptions>(
  plugin: PluginFiles<Options>,
  runtime: PlatformRuntime,
  currentDirectory: string | null = plugin.directory(runtime),
): string | null {
  const legacy = plugin.legacyDirectory?.(runtime) ?? null;
  return legacy !== null && legacy !== currentDirectory ? legacy : null;
}

/** One non-removable entry encountered while walking a legacy plugin directory. */
interface LegacyObstacle {
  readonly phrase: string;
  readonly byHand: string;
}

/**
 * Result of walking a legacy plugin directory top-down with `lstatSync` (never following links).
 *
 * `removable` lists the known staged paths that are regular files under real directories (safe
 * for `setup`, `doctor --fix`, and `uninstall` to unlink). `obstacles` lists any non-removable
 * entry at the legacy root, an intermediate subdirectory, or a known file path (symbolic links,
 * directories at file paths, non-directory intermediates, or uninspectable entries), which
 * `doctor` reports as a non-fixable `fail` with a by-hand remedy.
 */
export interface LegacyPluginInspection {
  readonly removable: ReadonlyArray<string>;
  readonly obstacles: ReadonlyArray<LegacyObstacle>;
}

/**
 * Inspect `legacyDirectory` top-down with `lstatSync` for any of `files`, never following a
 * symbolic link at the root, at an intermediate directory, or at a file path.
 */
export function inspectLegacyPluginDir(
  runtime: PlatformRuntime,
  legacyDirectory: string,
  files: ReadonlyArray<EmbeddedFile>,
): LegacyPluginInspection {
  const root = stagedEntry(runtime, legacyDirectory);
  if (root === null) {
    return { removable: [], obstacles: [] };
  }
  if (root instanceof Error) {
    return {
      removable: [],
      obstacles: [
        {
          phrase: `legacy plugin directory ${legacyDirectory} cannot be inspected: ${root.message}`,
          byHand: `check the permissions of ${legacyDirectory}`,
        },
      ],
    };
  }
  if (root.isSymbolicLink()) {
    return {
      removable: [],
      obstacles: [
        {
          phrase: `legacy plugin path ${legacyDirectory} is a symbolic link`,
          byHand: `remove ${legacyDirectory}`,
        },
      ],
    };
  }
  if (!root.isDirectory()) {
    return {
      removable: [],
      obstacles: [
        {
          phrase: `legacy plugin path ${legacyDirectory} is not a directory`,
          byHand: `remove ${legacyDirectory}`,
        },
      ],
    };
  }

  const removable: Array<string> = [];
  const obstacles: Array<LegacyObstacle> = [];
  const seenObstacles = new Set<string>();
  const addObstacle = (key: string, obstacle: LegacyObstacle): void => {
    if (seenObstacles.has(key)) {
      return;
    }
    seenObstacles.add(key);
    obstacles.push(obstacle);
  };

  for (const file of files) {
    const subdirs: Array<string> = [];
    let parent = legacyDirectory;
    for (const part of path.dirname(file.path).split("/")) {
      if (part !== ".") {
        parent = path.join(parent, part);
        subdirs.push(parent);
      }
    }
    let blocked = false;
    for (const subdir of subdirs) {
      const entry = stagedEntry(runtime, subdir);
      if (entry === null) {
        blocked = true;
        break;
      }
      if (entry instanceof Error) {
        addObstacle(subdir, {
          phrase: `legacy path ${subdir} cannot be inspected: ${entry.message}`,
          byHand: `check the permissions of ${legacyDirectory}`,
        });
        blocked = true;
        break;
      }
      if (entry.isSymbolicLink()) {
        addObstacle(subdir, {
          phrase: `legacy path ${subdir} is a symbolic link`,
          byHand: `remove ${subdir}`,
        });
        blocked = true;
        break;
      }
      if (!entry.isDirectory()) {
        addObstacle(subdir, {
          phrase: `legacy path ${subdir} is not a directory`,
          byHand: `remove ${subdir}`,
        });
        blocked = true;
        break;
      }
    }
    if (blocked) {
      continue;
    }
    const target = path.join(legacyDirectory, file.path);
    const entry = stagedEntry(runtime, target);
    if (entry === null) {
      continue;
    }
    if (entry instanceof Error) {
      addObstacle(target, {
        phrase: `legacy path ${target} cannot be inspected: ${entry.message}`,
        byHand: `check the permissions of ${legacyDirectory}`,
      });
      continue;
    }
    if (entry.isSymbolicLink()) {
      addObstacle(target, {
        phrase: `legacy path ${target} is a symbolic link`,
        byHand: `remove ${target}`,
      });
      continue;
    }
    if (entry.isDirectory()) {
      addObstacle(target, {
        phrase: `legacy path ${target} is a directory`,
        byHand: `remove ${target}`,
      });
      continue;
    }
    if (!entry.isFile()) {
      addObstacle(target, {
        phrase: `legacy path ${target} is not a regular file`,
        byHand: `remove ${target}`,
      });
      continue;
    }
    removable.push(target);
  }

  return { removable, obstacles };
}

/**
 * Unlink each of `files` that is a file (or a link when `unlinkSymlinks` is true, unlinked by its
 * own path and never followed), then remove the directories between them and `boundary`, deepest
 * first and `boundary` last, each only while it is empty. No directory above `boundary` is
 * removed, and a directory still holding anything stays. A file is left alone when it is a
 * directory, when it is a link and `unlinkSymlinks` is false, when the runtime cannot tell a link
 * from a file, or when `boundary` or a directory below it on the way to the file is not a real
 * directory: the walk never goes through a link.
 *
 * `unlinkSync` swallows its failures, so whether a path went is read back with `lstatSync`.
 */
export function removeStagedFiles(
  runtime: PlatformRuntime,
  boundary: string,
  files: ReadonlyArray<string>,
  options: { readonly unlinkSymlinks?: boolean } = {},
): StagedRemoval {
  const unlinkSymlinks = options.unlinkSymlinks ?? true;
  const removed: Array<string> = [];
  const failed: Array<string> = [];
  const directories = new Set<string>();
  const within = (dir: string) => dir === boundary || dir.startsWith(boundary + path.sep);
  for (const file of files) {
    const ancestors: Array<string> = [];
    for (let dir = path.dirname(file); within(dir); dir = path.dirname(dir)) {
      ancestors.push(dir);
      if (dir === boundary) {
        break;
      }
    }
    for (const dir of ancestors) {
      directories.add(dir);
    }
    if (!ancestors.every((dir) => isRealDirectory(runtime, dir))) {
      continue;
    }
    const stat = lstatOrNull(runtime, file);
    if (stat === null) {
      continue;
    }
    if (stat.isSymbolicLink() ? !unlinkSymlinks : !stat.isFile()) {
      continue;
    }
    runtime.unlinkSync(file);
    if (lstatOrNull(runtime, file) === null) {
      removed.push(file);
    } else {
      failed.push(file);
    }
  }
  const deepestFirst = [...directories].sort(
    (left, right) => right.split(path.sep).length - left.split(path.sep).length,
  );
  for (const directory of deepestFirst) {
    if (!isRealDirectory(runtime, directory) || runtime.readdirSync(directory).length > 0) {
      continue;
    }
    try {
      runtime.rmdirSync(directory);
      removed.push(directory);
    } catch {
      // Not empty after all, or not ours to remove: it stays.
    }
  }
  const left = lstatOrNull(runtime, boundary);
  if (left === null) {
    return { removed, failed };
  }
  return { removed, failed, leftInPlace: { path: boundary, reason: leftReason(left) } };
}

/**
 * Remove an adapter's staged plugin files, exactly the paths `setup` stages, and the directories
 * under its plugin directory that this leaves empty. A plugin directory still holding anything
 * else is left in place. Legacy plugin directories only remove regular files (never links).
 * The paths do not depend on the binary path, so an empty one is passed.
 */
export async function removePluginFiles<Options extends InstallOptions>(
  plugin: PluginFiles<Options>,
  runtime: PlatformRuntime,
): Promise<StagedRemoval> {
  const directory = plugin.directory(runtime);
  const legacyDirectory = legacyPluginDirectory(plugin, runtime, directory);
  if (directory === null && legacyDirectory === null) {
    return { removed: [], failed: [] };
  }
  const embedded = await plugin.files("");
  const primary =
    directory !== null
      ? removeStagedFiles(
          runtime,
          directory,
          embedded.map((file) => path.join(directory, file.path)),
        )
      : { removed: [], failed: [] };
  if (legacyDirectory === null) {
    return primary;
  }
  const legacy = removeStagedFiles(
    runtime,
    legacyDirectory,
    embedded.map((file) => path.join(legacyDirectory, file.path)),
    { unlinkSymlinks: false },
  );
  const removed = [...primary.removed, ...legacy.removed];
  const failed = [...primary.failed, ...legacy.failed];
  const leftInPlace = primary.leftInPlace ?? legacy.leftInPlace;
  return leftInPlace ? { removed, failed, leftInPlace } : { removed, failed };
}

/**
 * `uninstall`'s removal of the staged binary every provider runs: unlink it when it is a file or a
 * link, never following a link, then remove its `bin/` and `agent-statusbar/` directories while each is
 * empty. `~/.local/share` itself is never touched. Safe while the staged binary is the running
 * process: unlinking removes the name, and the process keeps the file it opened.
 */
export function removeStagedBinary(
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): StagedRemoval {
  const binaryPath = stagedBinaryPath(runtime);
  if (binaryPath === null) {
    return { removed: [], failed: [] };
  }
  return removeStagedFiles(runtime, path.dirname(path.dirname(binaryPath)), [binaryPath]);
}

/**
 * Stage every one of an adapter's plugin files under `directory` through {@link stageBytes}, as
 * `setup` and `doctor --fix` both do: a file already holding the build's bytes is left alone, and
 * a file staged before a failure stays staged. Throws on failure.
 */
export async function stagePluginFiles<Options extends InstallOptions>(
  plugin: PluginFiles<Options>,
  directory: string,
  runtime: PlatformRuntime,
  binaryPath: string,
): Promise<StagedArtifact> {
  let wrote = false;
  const embedded = await plugin.files(binaryPath);
  for (const file of embedded) {
    const target = path.join(directory, file.path);
    const bytes = Buffer.from(file.text, "utf8");
    if (stageBytes(runtime, target, bytes, PLUGIN_FILE_MODE) === "staged") {
      wrote = true;
    }
  }
  const legacyDirectory = legacyPluginDirectory(plugin, runtime, directory);
  if (legacyDirectory !== null) {
    const legacy = inspectLegacyPluginDir(runtime, legacyDirectory, embedded);
    if (legacy.removable.length > 0) {
      const cleanup = removeStagedFiles(runtime, legacyDirectory, legacy.removable, {
        unlinkSymlinks: false,
      });
      if (cleanup.failed.length > 0) {
        throw new Error(
          `could not remove legacy plugin files in ${legacyDirectory}: ${cleanup.failed.join(", ")}`,
        );
      }
      if (cleanup.removed.length > 0) {
        wrote = true;
      }
    }
  }
  return { label: plugin.label, path: directory, outcome: wrote ? "staged" : "already current" };
}

/** The remedy for a fault both a flagless `setup <agent>` and `doctor --fix` clear. */
export function setupOrFixRemedy(agent: AgentType): string {
  return `Run 'agent-statusbar setup ${agent}' or 'agent-statusbar doctor --fix'`;
}

/**
 * Doctor's check of an adapter's staged plugin files, against the bytes this agent-statusbar carries.
 * Each file is judged by {@link pluginFileFault}; a file is fixable exactly when
 * {@link stageBytes}, which `setup` and `doctor --fix` stage through, would replace it:
 *
 * - Holding exactly those bytes, through a link too, contributes nothing. The mode is not
 *   compared, as {@link stageBytes} does not restage for it.
 * - Missing, or not a directory and holding other bytes (a regular file, a link, live or dangling,
 *   a FIFO): a `warn`, fixable, because the rename replaces it. Unlike a stale binary, a stale
 *   plugin file is fixable: the build carries the plugin's bytes.
 * - A directory at the file's path, a component above it that is not a directory and does not
 *   link to one, or a component that cannot be inspected: a `fail`, never fixable, with a
 *   by-hand remedy, because staging cannot replace it.
 * - Legacy plugin files under `legacyDirectory` are walked top-down with `lstatSync`
 *   ({@link inspectLegacyPluginDir}): regular files under real directories are a fixable `warn`,
 *   whereas symbolic links (at any level) or directories at file paths are a non-fixable `fail`
 *   with a by-hand remedy.
 *
 * `ok` when every file is current and no legacy files or obstacles remain. Otherwise the details
 * name the directory and each file at fault; any `fail` makes the check `fail`, its remedy the
 * distinct by-hand steps in order in the form `byHandRemedy` (`src/install/engine.ts`) gives, and
 * else it is the fixable `warn`. `null` without a home directory, where there is no plugin
 * directory to check.
 */
export async function inspectPluginFiles<Options extends InstallOptions>(
  agent: AgentType,
  plugin: PluginFiles<Options>,
  runtime: PlatformRuntime,
  binaryPath: string,
): Promise<DiagnosticCheck | null> {
  const directory = plugin.directory(runtime);
  if (directory === null) {
    return null;
  }
  const faults: Array<string> = [];
  // The by-hand steps the `fail` rows need, in order and once each.
  const byHand = new Set<string>();
  const embedded = await plugin.files(binaryPath);
  for (const file of embedded) {
    const fault = pluginFileFault(runtime, directory, file);
    if (fault === null) {
      continue;
    }
    faults.push(`${file.path} ${fault.phrase}`);
    if (fault.byHand !== undefined) {
      byHand.add(fault.byHand);
    }
  }
  const legacyDirectory = legacyPluginDirectory(plugin, runtime, directory);
  const legacy =
    legacyDirectory !== null
      ? inspectLegacyPluginDir(runtime, legacyDirectory, embedded)
      : { removable: [], obstacles: [] };
  const legacyRemovable = legacy.removable.length > 0;
  for (const obstacle of legacy.obstacles) {
    byHand.add(obstacle.byHand);
  }
  const name = plugin.checkName;
  if (faults.length === 0 && !legacyRemovable && legacy.obstacles.length === 0) {
    return {
      name,
      status: "ok",
      details: `${directory} holds this agent-statusbar's plugin files`,
    };
  }
  const parts: Array<string> = [];
  if (faults.length > 0) {
    parts.push(`In ${directory}, ${faults.join(" and ")}`);
  }
  if (legacyRemovable && legacyDirectory !== null) {
    parts.push(`legacy plugin files remain in ${legacyDirectory}`);
  }
  for (const obstacle of legacy.obstacles) {
    parts.push(obstacle.phrase);
  }
  const details = parts.join("; ");
  if (byHand.size > 0) {
    const steps = [...byHand].join(" and ");
    const remedy = `${steps.charAt(0).toUpperCase()}${steps.slice(1)} by hand, then rerun 'agent-statusbar doctor'`;
    return { name, status: "fail", details, remedy };
  }
  return { name, status: "warn", details, remedy: setupOrFixRemedy(agent), fixable: true };
}

/**
 * What is wrong with one staged plugin file, or `null` when it holds the build's bytes: the phrase
 * that follows its path in the details, and for a fault staging cannot clear, the by-hand step
 * (lower-case, as it may not lead).
 *
 * The path is walked top-down from the plugin directory's parent, `plugins/` (the settings check
 * already proves the directory above it resolves to one), and the first component that decides
 * stops the walk. A component above the file counts as a directory when it is one or links to one,
 * since `mkdirSync` and the rename go through it. The file itself is judged with
 * `runtime.lstatSync`, so a link there, even to a directory, is something the rename replaces.
 */
function pluginFileFault(
  runtime: PlatformRuntime,
  directory: string,
  file: EmbeddedFile,
): { readonly phrase: string; readonly byHand?: string } | null {
  const uninspectable = (err: Error) => ({
    phrase: `cannot be inspected: ${err.message}`,
    byHand: `check the permissions of ${directory}`,
  });
  const target = path.join(directory, file.path);
  // `plugins/`, the plugin directory, then each directory under it on the way to the file.
  const above = [path.dirname(directory), directory];
  let parent = directory;
  for (const part of path.dirname(file.path).split("/")) {
    if (part !== ".") {
      parent = path.join(parent, part);
      above.push(parent);
    }
  }
  for (const component of above) {
    const entry = stagedEntry(runtime, component);
    // An absent component leaves everything under it absent, so walking on to the file's own
    // `runtime.lstatSync` gives the same "is missing" row as stopping here would.
    if (entry === null) {
      continue;
    }
    if (entry instanceof Error) {
      return uninspectable(entry);
    }
    if (entry.isDirectory() || runtime.statSync(component)?.isDirectory() === true) {
      continue;
    }
    return {
      phrase: `is under ${component}, which is not a directory`,
      byHand: `remove ${component}`,
    };
  }
  const entry = stagedEntry(runtime, target);
  if (entry === null) {
    return { phrase: "is missing" };
  }
  if (entry instanceof Error) {
    return uninspectable(entry);
  }
  if (entry.isDirectory()) {
    return { phrase: "is a directory", byHand: `remove ${target}` };
  }
  if (holdsBytes(runtime, target, Buffer.from(file.text, "utf8"))) {
    return null;
  }
  return { phrase: "differs from this agent-statusbar's" };
}

/**
 * Doctor's check of the staged binary every provider configured with agent-statusbar's own command runs.
 * First match wins:
 *
 * 1. Nothing at the path: `fail`. Fixable when doctor runs compiled, because `--fix` then stages
 *    the running binary; from source the remedy is to build and run setup.
 * 2. Something that is not an executable regular file: `fail`, never fixable.
 * 3. Compiled, with bytes that differ from the running executable: `warn`, never fixable. Only
 *    `setup` from the binary the user wants restages it.
 * 4. Compiled and identical: `ok`.
 * 5. From source, present and executable: `ok`, with the byte comparison reported as skipped.
 */
export function inspectStagedBinary(
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): DiagnosticCheck {
  const name = STAGED_BINARY_CHECK;
  const binaryPath = stagedBinaryPath(runtime);
  if (binaryPath === null) {
    return { name, status: "fail", details: NO_HOME_ERROR, remedy: HOME_REMEDY };
  }
  const executable = runtime.compiledExecutablePath();
  const notABinary = (details: string): DiagnosticCheck => ({
    name,
    status: "fail",
    details,
    remedy: `Remove ${binaryPath}, then run ${SETUP_FROM_WANTED_BINARY}`,
  });

  const entry = stagedEntry(runtime, binaryPath);
  if (entry === null) {
    return executable !== null
      ? {
          name,
          status: "fail",
          details: `Not found at ${binaryPath}`,
          remedy:
            "Run 'agent-statusbar doctor --fix', or 'setup' from the agent-statusbar binary you want staged",
          fixable: true,
        }
      : {
          name,
          status: "fail",
          details: `Not found at ${binaryPath}`,
          remedy:
            "Build agent-statusbar and run its setup: 'bun run build' then " +
            "'dist/agent-statusbar setup <agent>'",
        };
  }
  if (entry instanceof Error) {
    return notABinary(`${binaryPath} cannot be inspected: ${entry.message}`);
  }
  const stat = runtime.statSync(binaryPath);
  if (!stat?.isFile()) {
    return notABinary(`${binaryPath} is not a regular file`);
  }
  if (stat.mode !== undefined && (stat.mode & 0o111) === 0) {
    return notABinary(`${binaryPath} is not executable`);
  }
  if (executable === null) {
    return {
      name,
      status: "ok",
      details: `${binaryPath} is executable; byte comparison skipped because doctor is running from source`,
    };
  }
  let staged: Uint8Array;
  try {
    staged = readFileBytes(runtime, binaryPath);
  } catch (error) {
    return notABinary(`${binaryPath} could not be read: ${errorMessage(error)}`);
  }
  let running: Uint8Array;
  try {
    running = readFileBytes(runtime, executable);
  } catch (error) {
    // The staged copy is not at fault, so the details name the binary doctor is running and the
    // remedy is to rerun doctor from one it can read.
    return {
      name,
      status: "fail",
      details: `The running agent-statusbar (${executable}) could not be read to compare: ${errorMessage(error)}`,
      remedy: "Rerun 'agent-statusbar doctor' from an agent-statusbar binary you can read",
    };
  }
  if (!sameBytes(staged, running)) {
    return {
      name,
      status: "warn",
      details: `${binaryPath} differs from the running agent-statusbar (${executable})`,
      remedy: `Run ${SETUP_FROM_WANTED_BINARY}`,
    };
  }
  return {
    name,
    status: "ok",
    details: `${binaryPath} matches the running agent-statusbar (${executable})`,
  };
}
