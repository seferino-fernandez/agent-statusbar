import path from "node:path";
import { readBoundedStream } from "./boundedStdin";
import type { BoundedStdinResult } from "./boundedStdin";
import { stripBom } from "./primitives";
import { spawnSelfBackgroundImpl } from "./platformRuntime";
import type {
  ExecFileSyncOptions,
  FileStat,
  PlatformRuntime,
  WriteFileSyncOptions,
} from "./platformRuntime";

/**
 * Deterministic in-memory {@link PlatformRuntime} for tests of filesystem and ambient I/O policy,
 * and for the scripts that render through the production lifecycle into committed docs
 * (`scripts/generate-config-docs.ts`, `scripts/provider-capability-matrix.ts`). Nothing the binary
 * runs imports it.
 *
 * Its fixtures preserve the interface contracts callers rely on, including byte ranges, final-link
 * following, exclusive writes, empty-only directory removal, and late-bound self-launch behavior.
 */
export class MockPlatformRuntime implements PlatformRuntime {
  private files = new Map<string, MockEntry>();
  private compiledExecutable: string | null = null;
  private backgroundSpawned: Array<Array<string>> = [];
  private execResponses = new Map<string, string>();
  private recordedExecCalls: Array<{
    command: string;
    args: Array<string>;
    options?: ExecFileSyncOptions;
  }> = [];
  private currentTime = new Date();
  private environment: Record<string, string | undefined> = {};
  private runtimeArgv: Array<string> = ["mock-runtime"];
  private currentWorkingDirectory = "/mock/cwd";
  private columns: number | undefined;
  private osPlatform: NodeJS.Platform = "linux";

  constructor(
    options: {
      env?: Record<string, string | undefined>;
      argv?: ReadonlyArray<string>;
      cwd?: string;
      terminalColumns?: number;
      platform?: NodeJS.Platform;
    } = {},
  ) {
    this.environment = { ...options.env };
    if (options.argv) {
      this.runtimeArgv = [...options.argv];
    }
    if (options.cwd !== undefined) {
      this.currentWorkingDirectory = options.cwd;
    }
    this.columns = options.terminalColumns;
    if (options.platform !== undefined) {
      this.osPlatform = options.platform;
    }
  }

  setEnv(name: string, value: string | undefined): void {
    if (value === undefined) {
      delete this.environment[name];
    } else {
      this.environment[name] = value;
    }
  }

  setArgv(argv: ReadonlyArray<string>): void {
    this.runtimeArgv = [...argv];
  }

  setCwd(cwd: string): void {
    this.currentWorkingDirectory = cwd;
  }

  setNow(d: Date): void {
    this.currentTime = d;
  }

  /**
   * Make this runtime a compiled agent-statusbar running from `executablePath`, or `null` for source.
   * Only the path is set; a test that stages it writes the executable's bytes there itself.
   */
  setCompiledExecutablePath(executablePath: string | null): void {
    this.compiledExecutable = executablePath;
  }

  setExecResponse(commandKey: string, response: string): void {
    this.execResponses.set(commandKey, response);
  }

  readFileSync(filePath: string): string {
    const resolvedPath = this.resolveFinalSymlink(filePath);
    const entry = this.files.get(resolvedPath);
    // The `code` is what a caller tells "nothing there" from "there but unreadable" by, as with
    // the real `fs` (see `PlatformRuntime.readFileSync`).
    if (entry?.kind === "directory") {
      throw codedError("EISDIR", `illegal operation on a directory, read '${filePath}'`);
    }
    if (!entry || entry.kind !== "file") {
      throw underFile(resolvedPath, (name) => this.files.get(name)?.kind)
        ? codedError("ENOTDIR", `not a directory, open '${filePath}'`)
        : codedError("ENOENT", `no such file or directory, open '${filePath}'`);
    }
    return withoutBom(entry.bytes ? entry.bytes.toString("utf8") : entry.content);
  }

  writeFileSync(filePath: string, data: string, options?: WriteFileSyncOptions): void {
    this.storeFile(filePath, { content: withoutBom(data) }, options);
  }

  /** Keeps a private copy of the bytes, so a caller mutating its buffer later changes nothing. */
  writeFileBytesSync(filePath: string, data: Uint8Array, options?: WriteFileSyncOptions): void {
    this.storeFile(filePath, { content: "", bytes: Buffer.from(data) }, options);
  }

  private storeFile(
    filePath: string,
    data: { content: string; bytes?: Buffer },
    options?: WriteFileSyncOptions,
  ): void {
    if (options?.flag === "wx" && this.files.has(filePath)) {
      const error = new Error(
        `EEXIST: file already exists, open '${filePath}'`,
      ) as NodeJS.ErrnoException;
      error.code = "EEXIST";
      throw error;
    }
    const resolvedPath =
      this.files.get(filePath)?.kind === "symlink" ? this.resolveFinalSymlink(filePath) : filePath;
    const parent = path.dirname(resolvedPath);
    if (parent && parent !== filePath && !this.files.has(parent)) {
      this.mkdirSync(parent, { recursive: true });
    }
    const existingMode = this.files.get(resolvedPath)?.mode;
    this.files.set(resolvedPath, {
      ...data,
      mode: options?.mode ?? existingMode,
      mtimeMs: this.currentTime.getTime(),
      kind: "file",
    });
  }

  statSync(filePath: string): FileStat | null {
    let resolvedPath: string;
    try {
      resolvedPath = this.resolveFinalSymlink(filePath);
    } catch {
      return null;
    }
    const entry = this.files.get(resolvedPath);
    if (!entry) {
      return null;
    }
    return this.mockStat(entry);
  }

  lstatSync(filePath: string): FileStat | null {
    const entry = this.files.get(filePath);
    return entry ? this.mockStat(entry) : null;
  }

  /**
   * `fs.realpathSync` over the in-memory filesystem: walk the path one component at a time and
   * splice a link's target in where the link stood, so a link in an intermediate component resolves
   * as well as the final one.
   *
   * The mock records only the directories it was asked to create, so a non-link component is taken
   * as a directory without proof; only the fully resolved path must name an entry, or be the parent
   * of one. More than 40 link hops is a loop (`ELOOP`), and like a missing path it answers `null`.
   */
  realpathSync(filePath: string): string | null {
    const pending = path.resolve(this.currentWorkingDirectory, filePath).split("/").filter(Boolean);
    let resolved = "/";
    let hops = 0;
    for (let part = pending.shift(); part !== undefined; part = pending.shift()) {
      const candidate = path.join(resolved, part);
      const entry = this.files.get(candidate);
      if (entry?.kind !== "symlink") {
        resolved = candidate;
        continue;
      }
      if (++hops > 40) {
        return null;
      }
      const target = path.resolve(resolved, entry.content);
      pending.unshift(...target.split("/").filter(Boolean));
      resolved = "/";
    }
    const prefix = resolved === "/" ? "/" : `${resolved}/`;
    const exists =
      this.files.has(resolved) || [...this.files.keys()].some((key) => key.startsWith(prefix));
    return exists ? resolved : null;
  }

  /** Test helper for constructing symbolic-link fixtures in the in-memory filesystem. */
  symlinkSync(target: string, filePath: string): void {
    if (this.files.has(filePath)) {
      const error = new Error(`EEXIST: file already exists, symlink '${filePath}'`);
      Object.assign(error, { code: "EEXIST" });
      throw error;
    }
    const parent = path.dirname(filePath);
    if (!this.files.has(parent)) {
      this.mkdirSync(parent, { recursive: true });
    }
    this.files.set(filePath, {
      content: target,
      mtimeMs: this.currentTime.getTime(),
      kind: "symlink",
    });
  }

  private mockStat(entry: MockEntry): FileStat {
    return {
      isFile: () => entry.kind === "file",
      isDirectory: () => entry.kind === "directory",
      isSymbolicLink: () => entry.kind === "symlink",
      mtimeMs: entry.mtimeMs,
      size: entry.kind === "directory" ? 0 : entryBytes(entry).byteLength,
      mode: entry.mode,
    };
  }

  private resolveFinalSymlink(filePath: string): string {
    let currentPath = filePath;
    const visited = new Set<string>();
    let entry = this.files.get(currentPath);
    while (entry?.kind === "symlink") {
      if (visited.has(currentPath)) {
        const error = new Error(`ELOOP: too many symbolic links encountered, '${filePath}'`);
        Object.assign(error, { code: "ELOOP" });
        throw error;
      }
      visited.add(currentPath);
      const target = entry.content;
      currentPath = path.isAbsolute(target)
        ? path.normalize(target)
        : path.resolve(path.dirname(currentPath), target);
      entry = this.files.get(currentPath);
    }
    return currentPath;
  }

  readdirSync(dirPath: string): Array<string> {
    let resolvedDir = dirPath;
    if (this.files.get(dirPath)?.kind === "symlink") {
      try {
        resolvedDir = this.resolveFinalSymlink(dirPath);
      } catch {
        return [];
      }
      if (this.files.get(resolvedDir)?.kind !== "directory") {
        return [];
      }
    }
    const results: Array<string> = [];
    const normalizedDir = resolvedDir.endsWith("/") ? resolvedDir : resolvedDir + "/";
    for (const p of this.files.keys()) {
      if (p.startsWith(normalizedDir)) {
        const rest = p.slice(normalizedDir.length);
        const firstSegment = rest.split("/")[0];
        if (firstSegment && !results.includes(firstSegment)) {
          results.push(firstSegment);
        }
      }
    }
    return results;
  }

  mkdirSync(dirPath: string, options?: { recursive?: boolean; mode?: number }): void {
    if (this.files.get(dirPath)?.kind === "directory" && options?.mode === undefined) {
      return;
    }
    this.files.set(dirPath, {
      content: "",
      mode: options?.mode,
      mtimeMs: this.currentTime.getTime(),
      kind: "directory",
    });
  }

  unlinkSync(filePath: string): void {
    this.files.delete(filePath);
  }

  /**
   * Node's `rmdirSync` semantics, because the sweep's correctness rests on them.
   *
   * A mock that quietly forgot a non-empty directory would let a sweep that unlinked only some of
   * a container's files still look like a clean removal, and the leak this method exists to close
   * would come back with a passing test beside it.
   */
  rmdirSync(dirPath: string): void {
    const entry = this.files.get(dirPath);
    if (!entry) {
      const error = new Error(`ENOENT: no such file or directory, rmdir '${dirPath}'`);
      Object.assign(error, { code: "ENOENT" });
      throw error;
    }
    if (entry.kind !== "directory") {
      const error = new Error(`ENOTDIR: not a directory, rmdir '${dirPath}'`);
      Object.assign(error, { code: "ENOTDIR" });
      throw error;
    }
    const prefix = dirPath.endsWith("/") ? dirPath : `${dirPath}/`;
    for (const candidate of this.files.keys()) {
      if (!candidate.startsWith(prefix)) {
        continue;
      }
      const error = new Error(`ENOTEMPTY: directory not empty, rmdir '${dirPath}'`);
      Object.assign(error, { code: "ENOTEMPTY" });
      throw error;
    }
    this.files.delete(dirPath);
  }

  renameSync(oldPath: string, newPath: string): void {
    const source = this.files.get(oldPath);
    if (!source) {
      const error = new Error(`ENOENT: no such file or directory, rename '${oldPath}'`);
      Object.assign(error, { code: "ENOENT" });
      throw error;
    }
    const destination = this.files.get(newPath);
    if (destination?.kind === "directory") {
      const error = new Error(`EISDIR: illegal operation on a directory, rename '${newPath}'`);
      Object.assign(error, { code: "EISDIR" });
      throw error;
    }
    const parent = this.files.get(path.dirname(newPath));
    if (!parent || parent.kind !== "directory") {
      const error = new Error(`ENOENT: no such file or directory, rename '${newPath}'`);
      Object.assign(error, { code: "ENOENT" });
      throw error;
    }
    this.files.set(newPath, source);
    this.files.delete(oldPath);
  }

  /** Adapter-private, and the seam tests assert detached work through. */
  spawnBackground(cmd: Array<string>): boolean {
    this.backgroundSpawned.push(cmd);
    return true;
  }

  spawnSelfBackground(args: ReadonlyArray<string>): boolean {
    return spawnSelfBackgroundImpl(this, args);
  }

  execFileSync(command: string, args: Array<string>, options?: ExecFileSyncOptions): string | null {
    const key = `${command} ${args.join(" ")}`.trim();
    this.recordedExecCalls.push({ command, args, options });
    const response = this.execResponses.get(key) ?? this.execResponses.get(command);
    return response !== undefined ? response : null;
  }

  /** Every `spawnBackground` call in order, for tests that assert on detached work. */
  getBackgroundSpawns(): ReadonlyArray<Array<string>> {
    return this.backgroundSpawned;
  }

  /** Every `execFileSync` call in order, so a test can assert on the options it was given. */
  getExecCalls(): ReadonlyArray<{
    command: string;
    args: Array<string>;
    options?: ExecFileSyncOptions;
  }> {
    return this.recordedExecCalls;
  }

  // Slices on bytes, matching the real adapters: offsets recorded against a UTF-8 file
  // would be wrong if interpreted as UTF-16 code-unit indices.
  readFileRangeBytes(filePath: string, start: number, length: number): Uint8Array {
    let resolvedPath: string;
    try {
      resolvedPath = this.resolveFinalSymlink(filePath);
    } catch {
      return Buffer.alloc(0);
    }
    const entry = this.files.get(resolvedPath);
    if (!entry || entry.kind !== "file" || length <= 0 || start < 0) {
      return Buffer.alloc(0);
    }
    return Buffer.from(entryBytes(entry).subarray(start, start + length));
  }

  private stdinContent = "";

  setStdin(content: string): void {
    this.stdinContent = content;
  }

  readBoundedStdin(
    stdin: NodeJS.ReadableStream | undefined,
    maxBytes: number,
    timeoutMs: number,
  ): Promise<BoundedStdinResult> {
    if (stdin !== undefined) {
      return readBoundedStream(stdin, maxBytes, timeoutMs);
    }
    return Buffer.byteLength(this.stdinContent, "utf8") <= maxBytes
      ? Promise.resolve({ ok: true, input: this.stdinContent })
      : Promise.resolve({ ok: false, reason: "overflow" });
  }

  env(name: string): string | undefined {
    return this.environment[name];
  }

  argv(): ReadonlyArray<string> {
    return this.runtimeArgv;
  }

  compiledExecutablePath(): string | null {
    return this.compiledExecutable;
  }

  cwd(): string {
    return this.currentWorkingDirectory;
  }

  terminalColumns(): number | undefined {
    return this.columns;
  }

  now(): Date {
    return this.currentTime;
  }

  homedir(): string {
    return "/mock/home";
  }

  hostname(): string {
    return "mock-host";
  }

  loadAverage(): Array<number> {
    return [0, 0, 0];
  }

  platform(): NodeJS.Platform {
    return this.osPlatform;
  }
}

/**
 * One in-memory filesystem entry. A file written as text keeps it in `content`; one written by
 * `writeFileBytesSync` keeps its exact bytes in `bytes`, which then win over `content`. A link's
 * `content` is its target.
 */
interface MockEntry {
  content: string;
  bytes?: Buffer;
  mode?: number;
  mtimeMs: number;
  kind: "file" | "directory" | "symlink";
}

/** A file entry's bytes: exactly what was written as bytes, or its text encoded as UTF-8. */
function entryBytes(entry: MockEntry): Buffer {
  return entry.bytes ?? Buffer.from(entry.content, "utf8");
}

/** Does some ancestor of `filePath` name a file, which `fs` reports as ENOTDIR? */
function underFile(filePath: string, kindOf: (name: string) => string | undefined): boolean {
  for (let dir = path.dirname(filePath); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (kindOf(dir) === "file") {
      return true;
    }
  }
  return false;
}

/** An `fs`-shaped error: `CODE: message`, with `code` set. */
function codedError(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

/** `text` without one leading UTF-8 BOM, as `PlatformRuntime`'s text reads and writes see it. */
function withoutBom(text: string): string {
  return stripBom(text);
}
