/**
 * Reading, planning and writing a provider's JSON settings file, the same for every provider.
 * {@link planSettings} reads the file once ({@link readSettings}) and folds the definition's
 * planned entries into a copy ({@link applyEntryPlan}). {@link resolveSettingsDestination} refuses
 * a settings path that is a dangling link or a file with no owner write bit: `configureWith`
 * (`src/install/engine.ts`) runs it before `setup` stages anything, and every write runs it
 * again. {@link writeSettings} re-checks the file against the bytes the plan read
 * ({@link assertSettingsUnchanged}), backs it up when it does not yet hold agent-statusbar's own entry,
 * and replaces it through {@link writeSettingsFile}, which `uninstallSettings`
 * (`src/install/engine.ts`) calls alone after its own re-check. No code here branches on a provider: each one's paths, commands
 * and entries come from its {@link AdapterDefinition}.
 */

import path from "node:path";
import { errorMessage, isPlainObject, stripBom } from "../platform/primitives";
import { POSIX_PERMISSIONS, getDefaultPlatformRuntime } from "../platform/platformRuntime";
import type { FileStat, PlatformRuntime } from "../platform/platformRuntime";
import {
  readFileBytes,
  resolveStagedBinary,
  sameBytes,
  stageBytes,
  writeBytesAtomically,
} from "./staging";
import { NO_HOME_ERROR } from "./types";
import type {
  AdapterDefinition,
  EntryPlan,
  ExistingEntry,
  ForeignEntry,
  InstallOptions,
  JsonObject,
  MergeLog,
  PlannedEntry,
  PlanMode,
  RefusalCause,
  SettingsPlan,
  SettingsTarget,
} from "./types";

/**
 * The keys of a managed entry that say whether it is agent-statusbar's and switched on. Only a planned
 * change to one of these, or a managed entry planned into or out of existence, is drift, so doctor
 * never reports a change to any other key. `refreshInterval`, `padding` and `stack_with_default`
 * are the user's to keep; `hideVimModeIndicator` is rewritten by `setup` and `--fix` from the
 * flag or the layout, but a mismatch is not drift either.
 */
const IDENTITY_KEYS = ["command", "type", "enabled"] as const;

export function isObject(value: unknown): value is JsonObject {
  return isPlainObject(value);
}

export function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Stat `settingsPath` for reading or re-checking before a write.
 *
 * Returns `null` when nothing is at `settingsPath` or when it is a dangling symbolic link.
 * Throws when `lstatSync` found a non-link entry that `statSync` still could not stat, so a
 * stat failure on a real file never masquerades as an absent settings file.
 */
function statSettingsFile(runtime: PlatformRuntime, settingsPath: string): FileStat | null {
  const lstat = runtime.lstatSync(settingsPath);
  if (lstat === null) {
    return null;
  }
  const stat = runtime.statSync(settingsPath);
  if (stat === null) {
    if (lstat.isSymbolicLink()) {
      return null;
    }
    throw new Error(`Could not stat ${settingsPath}`);
  }
  return stat;
}

/**
 * Read the provider settings file as the object the merge starts from.
 *
 * An absent file (or a dangling symbolic link, which {@link resolveSettingsDestination} refuses
 * before any write) is an empty root with no `original`, which is what later tells the write step
 * there is nothing to back up. `original` is the file's exact bytes, a leading UTF-8 BOM included,
 * so a backup restores what was there, and the JSON is parsed from those same bytes, read once,
 * with one leading BOM dropped as `readFileSync` drops it. One read is what lets the write step
 * re-check the file against `original`: the plan was made from exactly those bytes. Content that
 * is not a JSON object is returned as an error rather than thrown, because overwriting it would
 * destroy settings this tool does not own. A failure to stat a non-link entry or to read a file
 * the stat found is left to propagate: it is not a refusal, and the caller reports it without
 * claiming the file is absent or unchanged.
 */
function readSettings(
  runtime: PlatformRuntime,
  settingsPath: string,
): { existing: JsonObject; original?: Uint8Array } | { error: string } {
  const stat = statSettingsFile(runtime, settingsPath);
  if (stat === null) {
    return { existing: {} };
  }
  const original = readOriginalBytes(runtime, settingsPath, stat);
  const decoded = Buffer.from(original).toString("utf8");
  const text = stripBom(decoded);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
    if (!isObject(parsed)) {
      throw new Error("settings root must be a JSON object");
    }
  } catch (error) {
    return {
      error: `Refusing to overwrite invalid settings: ${errorMessage(error)}`,
    };
  }
  return { existing: parsed, original };
}

/**
 * The `stat.size` bytes at `settingsPath`: what the plan parses, what a backup holds, and what
 * the write step re-checks the file against. `readFileRangeBytes` fails open with an empty view,
 * which as a backup would silently replace the user's settings with nothing, so a path that is not
 * a file, an empty file or a short read is first read with `readFileSync` for the error it throws
 * (EISDIR, EACCES), and a read that still comes back short is thrown as the filesystem failure it
 * is.
 */
function readOriginalBytes(
  runtime: PlatformRuntime,
  settingsPath: string,
  stat: FileStat,
): Uint8Array {
  if (!stat.isFile()) {
    if (stat.isDirectory()) {
      runtime.readFileSync(settingsPath);
    }
    throw new Error(`${settingsPath} is not a regular file`);
  }
  const { size } = stat;
  const bytes = runtime.readFileRangeBytes(settingsPath, 0, size);
  if (size === 0 || bytes.length !== size) {
    runtime.readFileSync(settingsPath);
  }
  if (bytes.length !== size) {
    throw new Error(
      `Could not read ${settingsPath} to back it up: got ${bytes.length} of ${size} bytes`,
    );
  }
  return bytes;
}

/**
 * Fold one {@link EntryPlan} into the settings object being built and the outcome log.
 *
 * Every reported sentence is derived from `key`, so the name of the setting that changed cannot
 * drift from the name of the setting reported as changed.
 */
function applyEntryPlan(next: JsonObject, key: string, plan: EntryPlan, log: MergeLog): void {
  switch (plan.action) {
    case "write":
      next[key] = plan.entry;
      return;
    case "remove":
      delete next[key];
      return;
    case "preserve":
      log.skipped.push(`${key} (custom command preserved)`);
      return;
    case "none":
      return;
  }
}

export function classifyEntry(value: unknown, own: string | ReadonlyArray<string>): ExistingEntry {
  if (!isObject(value) || !value.command) {
    return { kind: "none" };
  }
  const matches =
    typeof own === "string"
      ? value.command === own
      : typeof value.command === "string" && own.includes(value.command);
  return matches ? { kind: "own", entry: value } : { kind: "foreign", entry: value };
}

/**
 * `uninstall`'s plan for one managed key: remove an entry agent-statusbar owns, preserve another tool's,
 * and leave a key holding no entry as it is.
 */
export function planUninstall(existing: ExistingEntry): EntryPlan {
  switch (existing.kind) {
    case "own":
      return { action: "remove" };
    case "foreign":
      return { action: "preserve", wanted: "remove" };
    case "none":
      return { action: "none" };
  }
}

/**
 * The entry a write starts from: a copy of an entry agent-statusbar owns or is taking over, so its
 * unmanaged keys survive, and an empty one in place of a value that is not an entry.
 */
export function baseEntry(existing: ExistingEntry): JsonObject {
  return existing.kind === "none" ? {} : { ...existing.entry };
}

/** The foreign entries a plan preserves, with the command each one runs. */
export function foreignEntries(entries: ReadonlyArray<PlannedEntry>): Array<ForeignEntry> {
  return entries.flatMap(({ key, existing, plan }) =>
    plan.action === "preserve" && existing.kind === "foreign"
      ? [{ key, command: String(existing.entry.command) }]
      : [],
  );
}

/** The foreign entries a plan preserved where it wanted to write its own. */
export function keptInsteadOfWritten(entries: ReadonlyArray<PlannedEntry>): Array<ForeignEntry> {
  return foreignEntries(
    entries.filter(({ plan }) => plan.action === "preserve" && plan.wanted === "write"),
  );
}

function shown(value: unknown): string {
  return value === undefined ? "absent" : JSON.stringify(value);
}

/**
 * The identity changes one planned entry makes ({@link IDENTITY_KEYS}): a new entry by its key, a
 * removed one, or each identity key whose value would change, with the value before and after.
 */
export function identityChanges({ key, existing, plan }: PlannedEntry): Array<string> {
  if (plan.action === "remove") {
    return [`${key} (removed)`];
  }
  if (plan.action !== "write") {
    return [];
  }
  if (existing.kind === "none") {
    return [key];
  }
  return IDENTITY_KEYS.values()
    .filter((field) => !sameJson(existing.entry[field], plan.entry[field]))
    .map(
      (field) => `${key}.${field} (${shown(existing.entry[field])} → ${shown(plan.entry[field])})`,
    )
    .toArray();
}

/** A refusal: the provider settings file is untouched and nothing changed. */
function refused(target: SettingsTarget, error: string, cause: RefusalCause): SettingsPlan {
  return { kind: "refused", result: { success: false, ...target, changed: false, error }, cause };
}

/**
 * Plan one adapter's managed entries against the settings file on disk, writing nothing.
 *
 * The target is resolved before any file is read, so a refusal can still name the file and the
 * command. A failure to read a file the stat found is `failed`, not a refusal; one that stops the
 * stat plans the file as absent.
 */
export async function planSettings<Options extends InstallOptions>(
  definition: AdapterDefinition<Options>,
  options: Options,
  mode: PlanMode,
): Promise<SettingsPlan> {
  const runtime = options.runtime ?? getDefaultPlatformRuntime();
  const settingsPath = definition.settingsPath(runtime);
  if (settingsPath === null) {
    return refused({ settingsPath: "", backupPath: "", command: "" }, NO_HOME_ERROR, "home");
  }
  const backupPath = `${settingsPath}.bak`;
  const binary = resolveStagedBinary(runtime);
  if ("error" in binary) {
    return refused({ settingsPath, backupPath, command: "" }, binary.error, "home");
  }
  const target: SettingsTarget = {
    settingsPath,
    backupPath,
    command: definition.command(binary.path),
  };

  try {
    // Uninstall writes no entry, so it derives no option: Claude's default reads the authored
    // config, which uninstall leaves alone and must not need.
    const planOptions =
      mode === "uninstall" ? options : await definition.withDefaults(options, runtime);
    const loaded = readSettings(runtime, settingsPath);
    if ("error" in loaded) {
      return refused(target, loaded.error, "settings");
    }
    const next = structuredClone(loaded.existing);
    const entries = definition.planEntries(loaded.existing, planOptions, binary.path, mode);
    const log: MergeLog = { skipped: [] };
    for (const { key, plan } of entries) {
      applyEntryPlan(next, key, plan, log);
    }
    return {
      kind: "planned",
      runtime,
      target,
      binaryPath: binary.path,
      original: loaded.original,
      existing: loaded.existing,
      next,
      entries,
      log,
    };
  } catch (error) {
    return { kind: "failed", target, error: errorMessage(error) };
  }
}

/** A settings file that is no longer what the plan read: replacing it would lose the change. */
export class SettingsChangedError extends Error {
  constructor(settingsPath: string) {
    super(
      `${settingsPath} changed after agent-statusbar read it, so agent-statusbar left it as it is; run the command again`,
    );
    this.name = "SettingsChangedError";
  }
}

/**
 * Throw a {@link SettingsChangedError} unless the settings file still holds `original`, the bytes
 * the plan was made from, or is still absent when `original` is `undefined`. Another tool (Claude
 * Code, Antigravity, a dotfile manager) may have written it since the plan read it, and replacing
 * it now would lose that write. A change made after this check and before the rename is not caught.
 * A failure to stat a non-link entry or to read the file once it is found propagates as it is; a
 * missing path or dangling symbolic link reads as the file being gone.
 */
export function assertSettingsUnchanged(
  runtime: PlatformRuntime,
  target: SettingsTarget,
  original: Uint8Array | undefined,
): void {
  const stat = statSettingsFile(runtime, target.settingsPath);
  const current = stat === null ? undefined : readFileBytes(runtime, target.settingsPath);
  const unchanged =
    current === undefined || original === undefined
      ? current === original
      : sameBytes(current, original);
  if (!unchanged) {
    throw new SettingsChangedError(target.settingsPath);
  }
}

/**
 * Resolve the settings path to the file a write would replace, throwing when it is a symbolic link
 * that does not resolve or a file with no owner write bit. A path with nothing at it, or whose stat
 * reports no mode, passes. `configureWith` (`src/install/engine.ts`) runs it when the plan changes
 * the file, before `setup` stages the binary or any mod or plugin file; {@link writeSettings} and
 * {@link writeSettingsFile} run it again at the write, for a file that changed in between.
 */
export function resolveSettingsDestination(
  runtime: PlatformRuntime,
  target: SettingsTarget,
): string {
  const resolved = runtime.realpathSync(target.settingsPath);
  if (resolved === null && runtime.lstatSync(target.settingsPath)?.isSymbolicLink()) {
    throw new Error(`${target.settingsPath} is a symbolic link that does not resolve`);
  }
  const destination = resolved ?? target.settingsPath;
  const mode = runtime.statSync(destination)?.mode;
  if (mode !== undefined && (mode & 0o200) === 0) {
    throw new Error(`${target.settingsPath} is read-only; agent-statusbar will not replace it`);
  }
  return destination;
}

/**
 * Write the settings object alone, mode 0600, with no backup. `uninstall` writes through this: it
 * leaves every `.bak` exactly as it found it, and it only rewrites a file it read, re-checked
 * against the plan's `original` with {@link assertSettingsUnchanged} just before; `setup` and
 * `doctor --fix` reach it through {@link writeSettings}, which re-checks first.
 *
 * The file is replaced atomically through {@link stageBytes}: a sibling temporary file renamed over
 * it, so a crash or a full disk mid-write leaves the old settings whole. A settings path that is a
 * symbolic link (a dotfile manager's) is resolved first, so the temporary file sits beside the
 * link's target, the rename replaces the target, and the link stays a link. A link that does not
 * resolve is refused rather than written through, and so is a settings file with no owner write
 * bit: the rename would otherwise replace a file the user made read-only and reset its mode.
 * Throws on failure.
 */
export function writeSettingsFile(
  runtime: PlatformRuntime,
  target: SettingsTarget,
  next: JsonObject,
): void {
  const destination = resolveSettingsDestination(runtime, target);
  stageBytes(
    runtime,
    destination,
    Buffer.from(JSON.stringify(next, null, 2) + "\n"),
    POSIX_PERMISSIONS.PRIVATE_FILE_MODE,
  );
}

/**
 * Write the merged settings, first saving the file's bytes to `.bak` when it does not yet hold
 * agent-statusbar's own entry.
 *
 * The file holds agent-statusbar's own entry when any of the plan's `entries` was classified `own`;
 * then no backup is written and an earlier `.bak` is left byte for byte as it is, so the backup
 * stays the last version of the file that was not agent-statusbar's: a later change to agent-statusbar's own
 * entry never overwrites the saved copy of another tool's status line. Otherwise (a file with no
 * status line, another tool's entry being taken over, or an entry agent-statusbar wrote for a different
 * staged path) the file's bytes replace any earlier backup. An absent file has nothing to back up.
 *
 * Only called when the merge changed something, so an idempotent rerun writes no file at all.
 * First the file is re-checked against `original` ({@link assertSettingsUnchanged}): one that
 * changed since the plan read it is refused before anything, a backup included, is written. The
 * backup is written atomically at mode `0600` through {@link writeBytesAtomically}, so a symlink
 * or loosely-permissioned file at `.bak` is always replaced without following the link even when
 * it already holds the same bytes. The settings file itself is then replaced atomically by
 * {@link writeSettingsFile}: through a sibling temporary file and a rename, through a symbolic
 * link to its target, and a dangling link is refused.
 */
export function writeSettings(
  runtime: PlatformRuntime,
  target: SettingsTarget,
  original: Uint8Array | undefined,
  next: JsonObject,
  entries: ReadonlyArray<PlannedEntry>,
): void {
  assertSettingsUnchanged(runtime, target, original);
  const parentDir = path.dirname(target.settingsPath);
  // Deliberately no mode here. The settings file is ours, but its parent directory is not:
  // it is Claude's config directory or `~/.gemini/antigravity-cli/`, shared with Claude Code
  // and the Antigravity CLI. `mkdirSync` chmods even a directory that already exists, so passing
  // a mode would retighten a directory another tool owns.
  if (runtime.statSync(parentDir) === null) {
    runtime.mkdirSync(parentDir, { recursive: true });
  }
  resolveSettingsDestination(runtime, target);
  const holdsOwnEntry = entries.some(({ existing }) => existing.kind === "own");
  if (original !== undefined && !holdsOwnEntry) {
    writeBytesAtomically(runtime, target.backupPath, original, POSIX_PERMISSIONS.PRIVATE_FILE_MODE);
  }
  writeSettingsFile(runtime, target, next);
}
