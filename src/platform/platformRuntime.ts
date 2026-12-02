import fs from "node:fs";
import path from "node:path";
import { readBoundedStream, readBoundedWebStream } from "./boundedStdin";
import type { BoundedStdinResult } from "./boundedStdin";
import { errorCode, errorMessage, stripBom } from "./primitives";
import {
  descriptorMayBeTerminal,
  systemHomedir,
  systemHostname,
  systemLoadAverage,
} from "./systemInfo";

export const POSIX_PERMISSIONS = {
  /** Private user-only read/write file permissions (rw-------) */
  PRIVATE_FILE_MODE: 0o600,
  /** Private user-only directory permissions (rwx------) */
  PRIVATE_DIR_MODE: 0o700,
} as const;

/**
 * Filesystem metadata used by repository discovery, append-only readers, and persistent readings.
 *
 * Runtime implementations must report byte sizes and non-following symbolic-link identity.
 * The symbolic-link capability supports the rule that deletion paths never follow, count, or
 * remove through a symbolic link.
 */
export interface FileStat {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  mtimeMs: number;
  /** Size in bytes. Paired with mtimeMs to detect append-only growth vs rewrite. */
  size: number;
  /** Raw filesystem mode, when the runtime exposes it. */
  mode?: number;
}

/**
 * Write guarantees that callers can request from a {@link PlatformRuntime}.
 *
 * A runtime mock must preserve exclusive-create failure and explicit modes because
 * owner-only permissions and exclusively created temporary files are part of reading publication.
 */
export interface WriteFileSyncOptions {
  mode?: number;
  /** Create the file exclusively, failing with EEXIST when it already exists. */
  flag?: "wx";
}

/**
 * Process-execution policy that callers rely on in addition to command arguments.
 *
 * Runtime mocks must preserve the caller-visible output-or-`null` distinction and retain the
 * requested working directory, deadline, and non-zero-exit policy for assertions.
 */
export interface ExecFileSyncOptions {
  /** Kill the child after this many milliseconds. Omitted means wait indefinitely. */
  timeoutMs?: number;
  /** Working directory for the child. Omitted means inherit the current one. */
  cwd?: string;
  /**
   * Treat a completed process as a result whatever its exit code, so only a kill returns null.
   *
   * The default answers one question - "is this output the whole, correct answer?" - and null
   * means no for both reasons a process can fail. That is right for `git status`, where a
   * non-zero exit means the porcelain is not trustworthy. It is wrong for a user's command
   * widget: `rg` with no match, `git diff --quiet`, an unauthenticated `gh` and a battery probe
   * on a desktop all exit non-zero *and* print exactly what they mean to print. Collapsing them
   * into "no result" means nothing is ever published, so a failed collection retries only once per
   * owner TTL, not on every render.
   *
   * With this set, a process that ran to completion yields its stdout; one killed by a signal or
   * by `timeoutMs` still yields null, because its stdout is a prefix of an answer, not an answer.
   */
  allowNonZeroExit?: boolean;
}

/**
 * The complete ambient I/O boundary used by production code and deterministic tests.
 *
 * Implementations and mocks must provide exactly the operations in {@link RUNTIME_METHODS} with
 * the contracts documented here. It is one enforced interface, inventoried by
 * {@link RUNTIME_METHODS}, and its only detached work is relaunching this program.
 */
export interface PlatformRuntime {
  /**
   * Read a complete UTF-8 file or fail; mocks must follow the final symbolic link like a file read.
   *
   * A failure carries the `fs` error `code`: `ENOENT` when nothing is at the path, `ENOTDIR` when a
   * path component is a file, `EISDIR` for a directory. Callers tell absence from unreadability by it.
   *
   * A leading UTF-8 BOM is dropped, so the text starts with the file's first character after it;
   * mocks must drop it too. A caller that needs the file's exact bytes reads them with
   * {@link readFileRangeBytes}.
   */
  readFileSync(filePath: string): string;
  /**
   * Write a complete UTF-8 file, enforcing an explicit mode and exclusive-create request.
   *
   * A leading BOM (U+FEFF) in `data` is dropped, so the file never starts with one; mocks must drop
   * it too. {@link writeFileBytesSync} is the way to write a BOM.
   *
   * Mocks must reject `flag: "wx"` when the path exists and retain the requested mode. This carries
   * the owner-only file and exclusively created temporary-file guarantees.
   */
  writeFileSync(filePath: string, data: string, options?: WriteFileSyncOptions): void;
  /**
   * Write raw bytes exactly as given, with no encoding and no BOM handling, enforcing an explicit
   * mode and exclusive-create request as {@link writeFileSync} does.
   *
   * For an executable, which only raw bytes with an exact mode can reproduce. Mocks must keep the
   * bytes exactly, so `readFileRangeBytes` reads them back identically and `statSync` reports their
   * byte length, and must reject `flag: "wx"` when the path exists.
   */
  writeFileBytesSync(filePath: string, data: Uint8Array, options?: WriteFileSyncOptions): void;
  /**
   * Inspect the final target of a path, returning `null` when it cannot be inspected.
   * Mocks must report size in bytes rather than JavaScript string length.
   */
  statSync(filePath: string): FileStat | null;
  /**
   * Inspect the named directory entry without following its final symbolic link, returning `null`
   * only when it does not exist (ENOENT); every other failure (unreadable, not a directory, a loop)
   * is thrown.
   *
   * Mocks must preserve the link identity used by the rule that deletion paths never follow
   * symbolic links.
   */
  lstatSync(filePath: string): FileStat | null;
  /**
   * The canonical absolute path, with a symbolic link resolved in every component, or `null` when
   * the path does not resolve (absent, a broken link, a loop, or unreadable).
   *
   * For comparing two spellings of one directory, such as a HOME reached through a link. Mocks
   * must resolve links in intermediate components as well as the final one.
   */
  realpathSync(filePath: string): string | null;
  /** List direct child names, returning an empty list when unreadable; mocks must not return descendants. */
  readdirSync(dirPath: string): Array<string>;
  /**
   * Ensure a directory exists and enforce any explicit mode.
   *
   * Mocks must retain the mode because reading directories must be owner-only.
   */
  mkdirSync(dirPath: string, options?: { recursive?: boolean; mode?: number }): void;
  /** Remove a file or link without failing when removal is impossible; mocks must not follow links. */
  unlinkSync(filePath: string): void;
  /**
   * Remove an *empty* directory, failing if it still holds entries.
   *
   * Deliberately not a recursive remove. The reading-store sweep and doctor's orphan cleanup both
   * call it after listing and emptying the directory themselves. A recursive door on the interface
   * would let a future caller delete a directory it never inspected. Failing loudly on a non-empty
   * directory makes a missed entry observable rather than silently destructive. Mocks must preserve
   * these empty-only semantics for the symbolic-link-safe retention sweep.
   */
  rmdirSync(dirPath: string): void;
  /**
   * Atomically replace `newPath` with `oldPath`; mocks must remove the old name only after the
   * destination can be replaced. This rename is the publication boundary for readings.
   */
  renameSync(oldPath: string, newPath: string): void;

  /**
   * Relaunch this program detached with internal CLI arguments.
   *
   * The only way anything in `src/` starts a background process. Detached work is always this
   * binary running a known internal command, so each adapter keeps whatever private launcher it
   * needs and the interface offers no general "spawn this command list" door through which a cache
   * file could be published under the umask rather than 0o600. Mocks must resolve the same
   * source-or-compiled argv shape and report launch failure as `false`.
   *
   * The production adapter also returns `false` when the process is not this program - a script or
   * test that imported it - because relaunching that process's argv would run the importer again,
   * not this program.
   */
  spawnSelfBackground(args: ReadonlyArray<string>): boolean;
  /**
   * Execute a command synchronously. Returns the output on success, null if the process could
   * not start, timed out, or exited non-zero without `allowNonZeroExit` (distinguishing error from
   * partial output). Returns empty string only if the process succeeded with no output. Mocks must
   * preserve the distinction between `null` and an empty result and record or apply the supplied
   * options.
   */
  execFileSync(command: string, args: Array<string>, options?: ExecFileSyncOptions): string | null;

  /**
   * Read an exact byte range without UTF-8 decoding, for byte-oriented scanners. The
   * transcript scanner reads only the bytes appended to a session transcript since the last render
   * through it, instead of re-reading a multi-megabyte JSONL on every statusline refresh. Returns an
   * empty view if the range fails. Mocks must interpret offsets and lengths as bytes, not UTF-16
   * code units.
   */
  readFileRangeBytes(filePath: string, start: number, length: number): Uint8Array;

  /**
   * Read stdin under caller-supplied byte and deadline limits. Exactly `maxBytes` is valid;
   * receiving one byte more, reaching the deadline, or seeing a source error fails the read. Mocks
   * must count UTF-8 bytes and return the same reason categories without exposing partial input.
   */
  readBoundedStdin(
    stdin: NodeJS.ReadableStream | undefined,
    maxBytes: number,
    timeoutMs: number,
  ): Promise<BoundedStdinResult>;
  /** Read one environment variable without exposing a mutable process-wide map; mocks isolate it. */
  env(name: string): string | undefined;
  /** Runtime argv, including executable and entrypoint when supplied; mocks return configured argv. */
  argv(): ReadonlyArray<string>;
  /**
   * The running executable's absolute path when this process is a compiled agent-statusbar, and `null`
   * when Bun is running the source (`bun src/main.ts`, `bun test`).
   *
   * Only the runtime can tell the two apart, so no caller can mistake Bun itself for agent-statusbar.
   * Mocks answer `null` unless a test sets a compiled executable.
   */
  compiledExecutablePath(): string | null;
  /**
   * Current working directory inherited by commands when no explicit cwd is supplied; mocks return
   * the configured directory.
   */
  cwd(): string;
  /**
   * Terminal width: the attached stdout when it is a terminal, else undefined.
   *
   * A `0`, which a pty whose window size was never set reports, is no answer either. Mocks must
   * return the configured width or absence.
   */
  terminalColumns(): number | undefined;
  /** Read the current wall-clock time; mocks must keep it caller-controlled and deterministic. */
  now(): Date;
  /** Resolve the account home directory; mocks must keep the answer independent of the host process. */
  homedir(): string;
  /** Resolve the machine hostname; mocks must keep the answer independent of the host machine. */
  hostname(): string;
  /** Read system load averages; mocks must return deterministic samples independent of the host. */
  loadAverage(): Array<number>;
  /** Operating system platform identifier (`darwin`, `linux`, ...). */
  platform(): NodeJS.Platform;
}

/**
 * Every method on `PlatformRuntime`, as data.
 *
 * The runtime is one undivided interface, and its inventory is enforced as this
 * one list. An overlay cannot discover what to forward by walking a base class:
 * `BunRuntimeAdapter` puts its methods on a prototype, a plain object literal puts them on itself,
 * and neither enumerates reliably. Listing them once here is the cost of those decisions.
 * `satisfies` rejects a name that is not on the interface, and the conditional type below rejects
 * an interface method that is missing from the list, so the two cannot drift apart without failing
 * the typecheck.
 */
export const RUNTIME_METHODS = [
  "readFileSync",
  "writeFileSync",
  "writeFileBytesSync",
  "statSync",
  "lstatSync",
  "realpathSync",
  "readdirSync",
  "mkdirSync",
  "unlinkSync",
  "rmdirSync",
  "renameSync",
  "spawnSelfBackground",
  "execFileSync",
  "readFileRangeBytes",
  "readBoundedStdin",
  "env",
  "argv",
  "compiledExecutablePath",
  "cwd",
  "terminalColumns",
  "now",
  "homedir",
  "hostname",
  "loadAverage",
  "platform",
] as const satisfies ReadonlyArray<keyof PlatformRuntime>;

/** Compile-time proof that `RUNTIME_METHODS` omits nothing the interface declares. */
const _everyRuntimeMethodIsListed: Exclude<
  keyof PlatformRuntime,
  (typeof RUNTIME_METHODS)[number]
> extends never
  ? true
  : false = true;

/**
 * Build a runtime that behaves like `base` except for the methods in `overrides`.
 *
 * Changing selected methods does not restate the interface: the machine-checked `RUNTIME_METHODS`
 * list keeps the overlay aligned with it, so the overlay cannot silently fall behind when the
 * interface gains a method.
 *
 * Every non-overridden method is a wrapper that resolves `base[method]` *at call time*, not a
 * `.bind` captured at construction. Tests routinely patch a method on a runtime after handing it
 * to the code under test (`runtime.spawnSelfBackground = ...`); an early-bound overlay would keep
 * calling the original and quietly falsify those tests.
 * `withRuntime` builds a plain object with own enumerable properties only, so its prototype is
 * `Object.prototype`: `instanceof` against the base's class is false, and mock-only helpers such as
 * `setNow`, `setEnv`, and `setExecResponse` do not survive the overlay. A test that needs either
 * must reach for the base directly.
 */
export function withRuntime(
  base: PlatformRuntime,
  overrides: Partial<PlatformRuntime>,
): PlatformRuntime {
  const overlay: Record<string, unknown> = {};
  for (const method of RUNTIME_METHODS) {
    if (Object.hasOwn(overrides, method) && overrides[method] !== undefined) {
      const override = overrides[method] as (...args: Array<unknown>) => unknown;
      overlay[method] = (...args: Array<unknown>) => override.apply(overrides, args);
      continue;
    }
    overlay[method] = (...args: Array<unknown>) =>
      (base[method] as (...args: Array<unknown>) => unknown).call(base, ...args);
  }
  return overlay as unknown as PlatformRuntime;
}

/**
 * The XDG base directory named by `variable`, or `undefined` when it is unset, empty, or not an
 * absolute path.
 *
 * The XDG Base Directory specification says a relative value must be ignored, so a caller falls
 * back to the home-directory default exactly as for an unset one, and a path never lands relative
 * to whatever working directory the process happens to run in. Nothing is trimmed: a value with
 * leading whitespace is not absolute, and is ignored too. Every reader of `XDG_CACHE_HOME` and
 * `XDG_CONFIG_HOME` goes through this one rule so none of them can drift.
 */
export function xdgBaseDirectory(
  runtime: PlatformRuntime,
  variable: "XDG_CACHE_HOME" | "XDG_CONFIG_HOME",
): string | undefined {
  const value = runtime.env(variable);
  return value && path.isAbsolute(value) ? value : undefined;
}

/** Shared raw byte-range read for the filesystem-backed adapters. */
function readFileRangeBytesImpl(filePath: string, start: number, length: number): Buffer {
  if (length <= 0 || start < 0) {
    return Buffer.alloc(0);
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, start);
    return buffer.subarray(0, bytesRead);
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // A descriptor that will not close does not change what the read returns.
      }
    }
  }
}

function projectStat(stat: fs.Stats): FileStat {
  return {
    isFile: () => stat.isFile(),
    isDirectory: () => stat.isDirectory(),
    isSymbolicLink: () => stat.isSymbolicLink(),
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    mode: stat.mode,
  };
}

/** `Bun.stdin` as a stream, or nothing when this process has no readable stdin to open. */
function bunStdinStream(): ReadableStream<Uint8Array> | undefined {
  try {
    return Bun.stdin.stream();
  } catch {
    return undefined;
  }
}

/**
 * Production implementation of {@link PlatformRuntime} using Bun and Node-compatible primitives.
 *
 * It supplies the behavior against which mocks are checked, including exact requested modes,
 * byte-oriented ranges, source-or-compiled self-relaunch, and fail-open optional observations.
 */
export class BunRuntimeAdapter implements PlatformRuntime {
  readFileSync(filePath: string): string {
    return stripBom(fs.readFileSync(filePath, "utf8"));
  }

  /**
   * Ensure an explicit mode when replacing an existing file: it is a permission invariant, not
   * merely a creation preference, because create-time modes leave pre-existing world-readable
   * files alone. agent-statusbar's owner-only 0o600 exclusive creates need no follow-up chmod syscall
   * when the ambient umask preserves owner bits; other requested modes retain exact-mode repair.
   */
  writeFileSync(filePath: string, data: string, options?: WriteFileSyncOptions): void {
    const cleanData = stripBom(data);
    if (options?.flag !== undefined) {
      fs.writeFileSync(filePath, cleanData, {
        encoding: "utf8",
        mode: options.mode,
        flag: options.flag,
      });
    } else if (options?.mode !== undefined) {
      fs.writeFileSync(filePath, cleanData, { encoding: "utf8", mode: options.mode });
    } else {
      fs.writeFileSync(filePath, cleanData, "utf8");
    }
    const exactOwnerOnlyExclusiveCreate =
      options?.flag === "wx" &&
      options.mode === POSIX_PERMISSIONS.PRIVATE_FILE_MODE &&
      (process.umask() & options.mode) === 0;
    if (options?.mode !== undefined && !exactOwnerOnlyExclusiveCreate) {
      fs.chmodSync(filePath, options.mode);
    }
  }

  /**
   * Every requested mode is applied exactly with a follow-up chmod, since the create-time mode is
   * filtered through the umask and an executable's mode is part of what is written.
   */
  writeFileBytesSync(filePath: string, data: Uint8Array, options?: WriteFileSyncOptions): void {
    fs.writeFileSync(filePath, data, { mode: options?.mode, flag: options?.flag ?? "w" });
    if (options?.mode !== undefined) {
      fs.chmodSync(filePath, options.mode);
    }
  }

  /**
   * One syscall, not two: an `existsSync` probe before `statSync` doubles the cost of the single
   * most frequent filesystem call on the render path and still races, since the file can vanish
   * between the two. A missing path is exactly what the catch is for.
   */
  statSync(filePath: string): FileStat | null {
    try {
      return projectStat(fs.statSync(filePath));
    } catch {
      return null;
    }
  }

  lstatSync(filePath: string): FileStat | null {
    try {
      return projectStat(fs.lstatSync(filePath));
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  realpathSync(filePath: string): string | null {
    try {
      return fs.realpathSync(filePath);
    } catch {
      return null;
    }
  }

  readdirSync(dirPath: string): Array<string> {
    try {
      return fs.readdirSync(dirPath);
    } catch {
      return [];
    }
  }

  /**
   * Ensure an explicit mode even for an existing directory: it is a permission invariant, not
   * merely a creation preference, because create-time modes leave world-readable directories alone.
   */
  mkdirSync(dirPath: string, options?: { recursive?: boolean; mode?: number }): void {
    fs.mkdirSync(dirPath, { recursive: options?.recursive ?? true, mode: options?.mode });
    if (options?.mode !== undefined) {
      fs.chmodSync(dirPath, options.mode);
    }
  }

  unlinkSync(filePath: string): void {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Removal is best-effort: a file already gone or not removable is not reported.
    }
  }

  /**
   * Unlike `unlinkSync` this does not swallow: a directory that refuses to go is either not empty
   * or not ours, and the sweep's caller has to be able to tell those from a successful removal.
   */
  rmdirSync(dirPath: string): void {
    fs.rmdirSync(dirPath);
  }

  renameSync(oldPath: string, newPath: string): void {
    fs.renameSync(oldPath, newPath);
  }

  /**
   * Adapter-private: `spawnSelfBackground` is the only door the interface offers to it.
   *
   * Bun throws synchronously when a spawn fails, such as for a missing executable, so the catch is
   * the only failure report there is: a `Bun.spawn` subprocess has no `.on` for an error listener.
   */
  spawnBackground(cmd: Array<string>): boolean {
    if (cmd.length === 0) {
      return false;
    }
    try {
      const child = Bun.spawn(cmd, {
        detached: true,
        stdio: ["ignore", "ignore", "ignore"],
        windowsHide: true,
      });
      child.unref();
      return true;
    } catch (error) {
      // oxlint-disable-next-line no-console -- a failed spawn is reported on stderr through console.error, which its test reads; callers act on the returned boolean
      console.error(`Failed to spawn ${cmd[0]}: ${errorMessage(error)}`);
      return false;
    }
  }

  spawnSelfBackground(args: ReadonlyArray<string>): boolean {
    return processIsThisProgram() ? spawnSelfBackgroundImpl(this, args) : false;
  }

  execFileSync(command: string, args: Array<string>, options?: ExecFileSyncOptions): string | null {
    try {
      const proc = Bun.spawnSync([command, ...args], {
        stdout: "pipe",
        stderr: "ignore",
        windowsHide: true,
        cwd: options?.cwd,
        timeout: options?.timeoutMs,
      });
      if (options?.allowNonZeroExit) {
        // A process that exited owns its whole stdout, whatever code it exited with. One that
        // was signalled - which is how `timeoutMs` ends a child - left a prefix behind, and Bun
        // reports that as a signal with no exit code.
        const exited =
          (proc.signalCode === undefined || proc.signalCode === null) &&
          typeof proc.exitCode === "number";
        return exited ? proc.stdout.toString("utf8") : null;
      }
      if (!proc.success) {
        return null;
      }
      return proc.stdout.toString("utf8");
    } catch {
      // `Bun.spawnSync` throws when the command cannot start, such as a missing executable:
      // that is no output, which the caller must not mistake for an empty one.
      return null;
    }
  }

  readFileRangeBytes(filePath: string, start: number, length: number): Uint8Array {
    return readFileRangeBytesImpl(filePath, start, length);
  }

  readBoundedStdin(
    stdin: NodeJS.ReadableStream | undefined,
    maxBytes: number,
    timeoutMs: number,
  ): Promise<BoundedStdinResult> {
    // An explicitly supplied source is read as the Node stream it is - including an explicit
    // `null`, which is a caller saying there is no stdin. Only the default, "read this process's
    // own stdin", goes through Bun, which is what keeps `process.stdin` off the render path.
    if (stdin !== undefined) {
      return readBoundedStream(stdin, maxBytes, timeoutMs);
    }
    return readBoundedWebStream(bunStdinStream(), maxBytes, timeoutMs);
  }

  env(name: string): string | undefined {
    return process.env[name];
  }

  argv(): ReadonlyArray<string> {
    return normalizeBunArgv(Bun.argv, process.execPath);
  }

  compiledExecutablePath(): string | null {
    return isCompiledEntrypoint(Bun.argv[1]) ? process.execPath : null;
  }

  cwd(): string {
    return process.cwd();
  }

  terminalColumns(): number | undefined {
    const columns = attachedStdoutColumns();
    return typeof columns === "number" && columns > 0 ? columns : undefined;
  }

  now(): Date {
    return new Date();
  }

  homedir(): string {
    return process.env.HOME || systemHomedir() || "";
  }

  hostname(): string {
    return systemHostname();
  }

  loadAverage(): Array<number> {
    return systemLoadAverage();
  }

  platform(): NodeJS.Platform {
    return process.platform;
  }
}

/**
 * How wide stdout is, asked only of a stdout that could have an answer.
 *
 * `process.stdout.columns` is a number exactly when descriptor 1 is a terminal, so the guard costs
 * nothing in answers and saves the cost of building Bun's Node stream shim every time stdout is a
 * pipe - which is every Claude Code statusline render. `descriptorMayBeTerminal` carries the
 * measurements and why it is an `fstat` rather than an `isatty`.
 */
function attachedStdoutColumns(): number | undefined {
  return descriptorMayBeTerminal(STDOUT_DESCRIPTOR) ? process.stdout?.columns : undefined;
}

/** Descriptor 1, the one `process.stdout` wraps. */
const STDOUT_DESCRIPTOR = 1;

/**
 * Whether Bun's entrypoint argument is the virtual one a compiled executable runs from. Under
 * source it is the script's own path instead.
 */
function isCompiledEntrypoint(entrypoint: string | undefined): boolean {
  return entrypoint?.startsWith("/$bunfs/") ?? false;
}

/**
 * Replace Bun's virtual compiled entrypoint with the executable that can be relaunched.
 * Non-compiled argv is returned unchanged, preserving the source entrypoint for self-launch.
 */
export function normalizeBunArgv(
  argv: ReadonlyArray<string>,
  executable: string,
): ReadonlyArray<string> {
  return isCompiledEntrypoint(argv[1]) ? [executable, executable, ...argv.slice(2)] : argv;
}

/**
 * Whether this process is the program itself, not something that imported it: the compiled
 * executable, or Bun running `src/main.ts`.
 *
 * A self-relaunch replays argv, and argv is this program only when this program is what was
 * launched. A benchmark, script or test that imports the render path has its own file at
 * `argv[1]`, so relaunching it would run that script again with `__refresh` arguments it never
 * reads. A script that renders would then launch the next copy of itself, and nothing ends that
 * chain: each copy takes a claim in whatever cache directory it was given and hands it on.
 *
 * Asked only when a refresh is about to be launched, so it adds nothing to a render that has none.
 * The compiled case is settled first because `import.meta.dir` names no real directory there.
 */
function processIsThisProgram(): boolean {
  return (
    isCompiledEntrypoint(Bun.argv[1]) || Bun.main === path.join(import.meta.dir, "..", "main.ts")
  );
}

function resolveSelfBackgroundCommand(
  runtimeArgv: ReadonlyArray<string>,
  args: ReadonlyArray<string>,
): Array<string> | null {
  if (args.length === 0) {
    return null;
  }
  const executable = runtimeArgv[0];
  if (!executable) {
    return null;
  }

  const normalizedExecutable = executable.replaceAll("\\", "/");
  const executableName = normalizedExecutable.slice(normalizedExecutable.lastIndexOf("/") + 1);
  if (executableName === "agent-statusbar" || executableName === "agent-statusbar.exe") {
    return [executable, ...args];
  }

  const sourceEntrypoint = runtimeArgv[1];
  return sourceEntrypoint ? [executable, sourceEntrypoint, ...args] : null;
}

/** What relaunching this binary needs of an adapter: its argv, and its private child launcher. */
interface BackgroundLauncher {
  argv(): ReadonlyArray<string>;
  spawnBackground(cmd: Array<string>): boolean;
}

export function spawnSelfBackgroundImpl(
  runtime: BackgroundLauncher,
  args: ReadonlyArray<string>,
): boolean {
  const command = resolveSelfBackgroundCommand(runtime.argv(), args);
  if (!command) {
    return false;
  }
  try {
    return runtime.spawnBackground(command);
  } catch {
    return false;
  }
}

let cachedPlatformRuntime: PlatformRuntime | null = null;

/**
 * Return the process-wide production runtime, constructing one {@link BunRuntimeAdapter} lazily.
 * Repeated calls share the same adapter.
 */
export function getDefaultPlatformRuntime(): PlatformRuntime {
  if (!cachedPlatformRuntime) {
    cachedPlatformRuntime = new BunRuntimeAdapter();
  }
  return cachedPlatformRuntime;
}
