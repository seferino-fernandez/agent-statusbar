import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const COMPARISON_SCHEMA_VERSION = 1;
/**
 * The measured environment's version. It changes whenever what a timed render does changes, so that
 * rows taken under different environments are never compared like-for-like even though each is
 * internally sound. Every record carries the version it was measured under, which is what keeps the
 * older rows readable instead of merely wrong.
 */
const SCENARIO_SCHEMA_VERSION = "agent-statusbar-statusline-cold-warm/v8";

/** The checkout this engine belongs to; an authored record names its config file relative to it. */
const REPO_ROOT = path.resolve(import.meta.dir, "../..");

/**
 * The `COLUMNS` every Claude render is handed, as Claude Code itself passes it to a status-line
 * command. Not 80, which is the fallback width and would make a render that ignored `COLUMNS` look
 * like one that read it; not 84, which the Antigravity fixture pins as `terminal_width`.
 */
export const CLAUDE_COLUMNS = 120;
export const BLOCK_ORDERS = [
  ["ref", "tip"],
  ["tip", "ref"],
  ["ref", "tip"],
] as const;

type Side = "ref" | "tip";
type ScenarioName = "cold" | "warm";
type ProviderName = "claude" | "antigravity";
/**
 * Whether a render reads a config file. `bare` hands both sides `AGENT_STATUSBAR_CONFIG=/dev/null`;
 * `authored` hands both the committed `testdata/bench/authored-config.toml`, so the authored
 * configuration path is what gets timed.
 */
type ConfigMode = "bare" | "authored";
/** What a comparison varies: two commits under one Bun, or one commit under two Bun binaries. */
type Axis = "commit" | "bun";

interface ScenarioPolicy {
  readonly scope: "local-review-only";
  readonly performanceIsCiGate: false;
  readonly improvement: {
    readonly minimumMs: number;
    readonly requiresAllBlocksFaster: boolean;
  };
  readonly regressionAttention: {
    readonly minimumPercent: number;
    readonly minimumMs: number;
    readonly requiresBoth: boolean;
    readonly minimumSlowerBlocks?: number;
  };
}

export const COLD_POLICY: ScenarioPolicy = Object.freeze({
  scope: "local-review-only",
  performanceIsCiGate: false,
  improvement: Object.freeze({
    minimumMs: 0.25,
    requiresAllBlocksFaster: true,
  }),
  regressionAttention: Object.freeze({
    minimumPercent: 5,
    minimumMs: 0.5,
    requiresBoth: true,
  }),
});

export const WARM_POLICY: ScenarioPolicy = Object.freeze({
  scope: "local-review-only",
  performanceIsCiGate: false,
  improvement: Object.freeze({
    minimumMs: 0.1,
    requiresAllBlocksFaster: true,
  }),
  regressionAttention: Object.freeze({
    minimumPercent: 10,
    minimumMs: 0.2,
    requiresBoth: true,
    minimumSlowerBlocks: 2,
  }),
});

const SCENARIO_POLICIES = Object.freeze({ cold: COLD_POLICY, warm: WARM_POLICY });

/**
 * The Bun axis's verdict policy. A Bun change is judged on median retired instructions rather than
 * wall time: on the machine this was calibrated on, median instructions repeat within +/-0.05%
 * between identical builds while wall time moves +/-0.3 ms, so instructions settle the few-percent
 * change a Bun release makes and wall time cannot. A scenario's delta beyond `thresholdPercent` of
 * ref, either way, is a verdict.
 */
interface BunAxisPolicy {
  readonly scope: "local-review-only";
  readonly performanceIsCiGate: false;
  readonly metric: "instructions";
  readonly thresholdPercent: number;
}

export const BUN_AXIS_POLICY: BunAxisPolicy = Object.freeze({
  scope: "local-review-only",
  performanceIsCiGate: false,
  metric: "instructions",
  thresholdPercent: 1,
});

interface EnvironmentFingerprint {
  os: string;
  osRelease: string;
  arch: string;
  cpu: string;
  logicalCores: number;
  memoryBytes: number;
  bunVersion: string;
  nodeVersion: string;
  powerMode: string | null;
  hyperfineVersion: string;
}

export interface TimingSummary {
  meanMs: number;
  medianMs: number;
  stddevMs: number | null;
  minMs: number;
  maxMs: number;
  runs: number;
  /**
   * The block's median retired instructions and CPU cycles, `null` when Hyperfine did not report
   * the counter. Report-only on the commit axis; judged on the Bun axis.
   */
  medianInstructions?: number | null;
  medianCpuCycles?: number | null;
}

interface ComparisonBlock {
  block: number;
  order: readonly [Side, Side];
  ref: TimingSummary;
  tip: TimingSummary;
  deltaMs: number;
  absoluteDeltaMs: number;
  deltaPercent: number;
}

export interface ScenarioResult {
  name: ScenarioName;
  blocks: [ComparisonBlock, ComparisonBlock, ComparisonBlock];
  aggregate: {
    refMedianMs: number;
    tipMedianMs: number;
    deltaMs: number;
    absoluteDeltaMs: number;
    deltaPercent: number;
    blockDeltaSpreadMs: number;
    perRunDeltaMs: Array<number>;
    repeatDeltaMinMs: number;
    repeatDeltaMaxMs: number;
    repeatDeltaRangeMs: number;
  };
  /**
   * Bun axis only: the tip-versus-ref median-instruction delta of every block of every repeat, as a
   * percentage of ref, and their median, which is what the Bun-axis verdict reads.
   */
  instructions?: { blockDeltaPercents: Array<number>; deltaPercent: number };
  /**
   * A commit-axis scenario is judged on wall time by its `ScenarioPolicy`; a Bun-axis scenario on
   * `instructions.deltaPercent` by `BunAxisPolicy`, which has no inconclusive state.
   */
  acceptance: {
    policy: ScenarioPolicy | BunAxisPolicy;
    inconclusive?: boolean;
    repeatableImprovement: boolean;
    regressionNeedsAttention: boolean;
  };
}

/** One side's empty-program floor: Bun's own startup, measured beside a Bun-axis render. */
interface RuntimeFloorSide {
  medianMs: number;
  medianInstructions: number;
}

export interface ComparisonRecord {
  schemaVersion: 1;
  recordedAt: string;
  classification: "acceptance" | "diagnostic-only";
  diagnosticReasons: Array<string>;
  ref: { requested: string; commit: string; dirty: boolean };
  tip: { commit: string; dirty: boolean };
  environment: EnvironmentFingerprint;
  /** Each side's binary size and the version reported by the Bun that built it. */
  executables: {
    refBytes: number;
    tipBytes: number;
    refBunVersion: string;
    tipBunVersion: string;
  };
  /** Bun axis only: an empty program compiled and timed by each side's Bun. Decides nothing. */
  runtimeFloor?: Record<Side, RuntimeFloorSide>;
  protocol: {
    schemaVersion: string;
    axis: Axis;
    provider: ProviderName;
    config: ConfigMode;
    /** The repo-relative config file an `authored` render read; absent for `bare`. */
    configFile?: string;
    fixture: string;
    /**
     * The sha256 of what a render is fed that neither the checkout nor the run changes: the bytes
     * of the payload template `fixture` names, then the bytes of the transcript a Claude render
     * reads. The filled payload is left out, because the paths spliced into it differ on every run.
     */
    fixtureSha256: string;
    fixtureWidth?: number;
    /**
     * The `COLUMNS` a Claude render was handed, and so the width it rendered at; Antigravity's
     * width is `fixtureWidth`, pinned by its payload.
     */
    columns?: number;
    blockOrders: typeof BLOCK_ORDERS;
    warmupCount: number;
    runCount: number;
    repeatCount: number;
    settlementTimeoutMs: number;
    installCommands: { ref: string; tip: string };
    buildCommands: { ref: string; tip: string };
    /** Bun axis only: how each side's empty-program floor was built. */
    floorBuildCommands?: { ref: string; tip: string };
    measuredCommands: Record<ScenarioName, Record<Side, string>>;
    prepareCommands: Record<ScenarioName, Record<Side, string>>;
  };
  scenarios: Record<ScenarioName, ScenarioResult>;
}

interface EngineManifest {
  axis: Axis;
  requestedRef: string;
  refCommit: string;
  tipCommit: string;
  refBunVersion: string;
  tipBunVersion: string;
  /** The compiled empty programs; `null` on the commit axis, which times no floor. */
  refFloorBinary: string | null;
  tipFloorBinary: string | null;
  floorBuildCommands: { ref: string; tip: string } | null;
  refDirty: boolean;
  tipDirty: boolean;
  diagnostic: boolean;
  refBinary: string;
  tipBinary: string;
  provider: ProviderName;
  config: ConfigMode;
  /** The absolute path `AGENT_STATUSBAR_CONFIG` names in `authored` mode; `null` in `bare` mode. */
  configFile: string | null;
  fixture: string;
  fixtureSource: string;
  /** The transcript the filled Claude payload names; `null` for Antigravity, which reads none. */
  fixtureTranscript: string | null;
  fixtureWidth: number | null;
  warmupCount: number;
  runCount: number;
  repeatCount: number;
  settlementTimeoutMs: number;
  temporaryRoot: string;
  scenarioRoot: string;
  gitIndexSeed: string;
  hyperfineBin: string;
  hyperfineVersion: string;
  bunBin: string;
  modulePath: string;
  recordOutput: string;
  installCommands: { ref: string; tip: string };
  buildCommands: { ref: string; tip: string };
  recordedAt?: string;
  environment?: EnvironmentFingerprint;
}

/** One metric's statistics in a Hyperfine 2 `summary`. Counters carry no `unit`. */
interface HyperfineStatistic {
  count: number;
  mean: number;
  stddev: number | null;
  median: number;
  min: number;
  max: number;
  unit?: string;
}

/**
 * One result of a Hyperfine 2 `--export-json`. `command` is the command line that ran; the
 * `--command-name` label is `name`. Wall-clock statistics live in `summary.time_wall_clock`, and
 * the counters are present only when Hyperfine could collect them.
 */
interface HyperfineResult {
  command: string;
  name: string;
  measurements: Array<unknown>;
  summary: {
    time_wall_clock: HyperfineStatistic & { unit: string };
    instructions?: HyperfineStatistic;
    cpu_cycles?: HyperfineStatistic;
  };
}

/** The part of a Hyperfine 2 export the engine reads; the version is recorded from `--version`. */
export interface HyperfineDocument {
  results: Array<HyperfineResult>;
}

/**
 * Milliseconds per Hyperfine time unit. Hyperfine 2's JSON export states the unit beside every time
 * value and documents it as always the base unit, `second`, but the unit is read rather than
 * assumed so that a change to it fails here instead of scaling every record by a thousand.
 */
const MILLISECONDS_PER_UNIT: Readonly<Record<string, number>> = Object.freeze({
  second: 1000,
  millisecond: 1,
  microsecond: 0.001,
  nanosecond: 0.000001,
});

export function toMilliseconds(value: number, unit: string): number {
  const factor = MILLISECONDS_PER_UNIT[unit];
  if (factor === undefined) {
    throw new Error(`Unsupported Hyperfine time unit: ${unit}`);
  }
  return value * factor;
}

function round(value: number, digits = 3): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

export function median(values: Array<number>): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[middle] ?? Number.NaN;
  }
  return ((sorted[middle - 1] ?? Number.NaN) + (sorted[middle] ?? Number.NaN)) / 2;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

const BUILD_SCRIPT_PREFIX = "bun build ";
const BUILD_ENTRYPOINT = "src/main.ts";
const BUILD_OUTFILE = "dist/agent-statusbar";

/**
 * The shell command that builds one side: its own package.json `build` script, with the leading
 * `bun` replaced by the Bun that side is built with.
 *
 * `bun run build` would run the script with whatever `bun` is first on `PATH`, so the Bun a
 * comparison selected never controlled the compile. Rewriting the script's first token is what
 * makes it control it, and reading the flags from the script, codesign step included, rather than
 * restating them here is what keeps each side's build that side's own. A script that does not
 * begin with `bun build ` cannot be rewritten that way, so it is refused.
 *
 * With `floor`, the same command builds an empty program instead: every `src/main.ts` becomes the
 * floor's source and every `dist/agent-statusbar` its binary, so the flags and the codesign step are the
 * ones the side's render was built with. Both tokens must appear for that to be true.
 */
export function sideBuildCommand(
  script: unknown,
  bunBinary: string,
  floor?: { source: string; binary: string },
  source = "package.json",
): string {
  if (typeof script !== "string" || !script.startsWith(BUILD_SCRIPT_PREFIX)) {
    throw new Error(
      `${source} scripts.build must begin with \`${BUILD_SCRIPT_PREFIX}\` so the selected Bun can run it directly; found ${JSON.stringify(script ?? null)}. Refusing before any build.`,
    );
  }
  let rest = script.slice("bun ".length);
  if (floor) {
    for (const token of [BUILD_ENTRYPOINT, BUILD_OUTFILE]) {
      if (!rest.includes(token)) {
        throw new Error(
          `${source} scripts.build never names ${token}, so the runtime floor cannot be built with the same flags; found ${JSON.stringify(script)}. Refusing before any build.`,
        );
      }
    }
    rest = rest
      .replaceAll(BUILD_ENTRYPOINT, shellQuote(floor.source))
      .replaceAll(BUILD_OUTFILE, shellQuote(floor.binary));
  }
  return `${shellQuote(bunBinary)} ${rest}`;
}

function buildCommandFromPackage(argv: Array<string>): string {
  const [packagePath, bunBinary, floorSource, floorBinary] = argv;
  if (!packagePath || !bunBinary || (floorSource === undefined) !== (floorBinary === undefined)) {
    throw new Error("Usage: build-command <package.json> <bun> [<floor source> <floor binary>]");
  }
  const document = JSON.parse(fs.readFileSync(packagePath, "utf8")) as {
    scripts?: { build?: unknown };
  };
  const floor =
    floorSource === undefined || floorBinary === undefined
      ? undefined
      : { source: floorSource, binary: floorBinary };
  return sideBuildCommand(document.scripts?.build, bunBinary, floor, packagePath);
}

function commandVersion(command: string, args: Array<string>): string {
  try {
    return execFileSync(command, args, { encoding: "utf8" }).trim();
  } catch {
    return "unavailable";
  }
}

function discoverPowerMode(): string | null {
  if (process.platform === "darwin") {
    const value = commandVersion("/usr/bin/pmset", ["-g", "batt"]);
    return value === "unavailable" ? null : (value.split("\n")[0] ?? null);
  }
  if (process.platform === "linux") {
    try {
      return fs.readFileSync("/sys/firmware/acpi/platform_profile", "utf8").trim() || null;
    } catch {
      const value = commandVersion("powerprofilesctl", ["get"]);
      return value === "unavailable" ? null : value;
    }
  }
  return null;
}

function collectEnvironmentFingerprint(hyperfineVersion: string): EnvironmentFingerprint {
  const cpus = os.cpus();
  return {
    os: os.type(),
    osRelease: os.release(),
    arch: os.arch(),
    cpu: cpus[0]?.model.trim() || "unknown",
    logicalCores: cpus.length,
    memoryBytes: os.totalmem(),
    bunVersion: Bun.version,
    nodeVersion: commandVersion("node", ["--version"]),
    powerMode: discoverPowerMode(),
    hyperfineVersion,
  };
}

function sideRoot(manifest: EngineManifest, side: Side): string {
  return path.join(manifest.temporaryRoot, "state", side);
}

/** The one store root a side renders against; every reading lives under it. */
function storeRoot(manifest: EngineManifest, side: Side): string {
  return path.join(sideRoot(manifest, side), "cache");
}

/**
 * Every directory a side's Git-status entries could land in, newest layout first.
 *
 * This tool is inherently cross-version: `ref` is whatever revision the caller named, and a ref
 * from before the readings migration keys its Git cache off `XDG_CACHE_HOME` instead of the one
 * store root. Both places are this harness's own per-side temporary directories, so watching both
 * costs nothing and is what keeps a comparison across that migration measurable at all.
 */
function gitCacheRoots(manifest: EngineManifest, side: Side): Array<string> {
  return [
    path.join(storeRoot(manifest, side), "git-status"),
    path.join(sideRoot(manifest, side), "xdg", "agent-statusbar", "git-status"),
  ];
}

function sideEnvironment(
  manifest: EngineManifest,
  side: Side,
  phase: "cold" | "seed" | "warm",
): NodeJS.ProcessEnv {
  const root = sideRoot(manifest, side);
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    AGENT_STATUSBAR_CONFIG:
      manifest.config === "authored" && manifest.configFile !== null
        ? manifest.configFile
        : "/dev/null",
    AGENT_STATUSBAR_CACHE_DIR: storeRoot(manifest, side),
    XDG_CACHE_HOME: path.join(root, "xdg"),
    HOME: path.join(root, "home"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
    PERF_COMPARE_SIDE: side,
    PERF_COMPARE_PHASE: phase,
  };
  if (manifest.provider === "antigravity") {
    environment.AGENT_STATUSBAR_COLUMNS = String(manifest.fixtureWidth);
    environment.COLUMNS = String(manifest.fixtureWidth);
    environment.GIT_INDEX_FILE = path.join(root, "git-index");
  } else {
    delete environment.AGENT_STATUSBAR_COLUMNS;
    environment.COLUMNS = String(CLAUDE_COLUMNS);
    delete environment.GIT_INDEX_FILE;
  }
  return environment;
}

function resetSideState(manifest: EngineManifest, side: Side): void {
  const root = sideRoot(manifest, side);
  fs.rmSync(root, { recursive: true, force: true });
  for (const cacheRoot of gitCacheRoots(manifest, side)) {
    fs.mkdirSync(cacheRoot, { recursive: true });
  }
  fs.mkdirSync(path.join(root, "home"), { recursive: true });
  fs.copyFileSync(manifest.gitIndexSeed, path.join(root, "git-index"));
}

function binaryFor(manifest: EngineManifest, side: Side): string {
  return side === "ref" ? manifest.refBinary : manifest.tipBinary;
}

function executeRender(
  manifest: EngineManifest,
  side: Side,
  phase: "cold" | "seed" | "warm",
): Buffer {
  const result = spawnSync(binaryFor(manifest, side), ["statusline"], {
    cwd: manifest.scenarioRoot,
    env: sideEnvironment(manifest, side, phase),
    input: fs.readFileSync(manifest.fixture),
    encoding: "buffer",
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `${side} ${phase} render exited ${result.status}: ${result.stderr.toString("utf8").trim()}`,
    );
  }
  return result.stdout;
}

function publishedResultInRefreshDirectory(directory: string): boolean {
  let entries: Array<string>;
  try {
    entries = fs.readdirSync(directory);
  } catch {
    return false;
  }
  let currentGeneration: bigint | null = null;
  const results = new Set<bigint>();
  for (const entry of entries) {
    const digits = (
      /^(\d+)\.claim$/.exec(entry) ??
      /^(\d+)\.[0-9a-f-]{36}\.owner$/.exec(entry) ??
      /^(\d+)\.[0-9a-f-]{36}\.result\.json$/.exec(entry)
    )?.[1];
    if (digits === undefined) {
      continue;
    }
    const generation = BigInt(digits);
    if (currentGeneration === null || generation > currentGeneration) {
      currentGeneration = generation;
    }
    if (entry.endsWith(".result.json") && fs.statSync(path.join(directory, entry)).isFile()) {
      results.add(generation);
    }
  }
  return currentGeneration !== null && results.has(currentGeneration);
}

/**
 * Has any entry under the Git reading published a result for its current generation?
 *
 * A claim, an owner, or a stale generation's result is not settlement: the seed render is only
 * done when the detached child has renamed a result into place under the newest claim.
 */
export function hasPublishedGitResult(cacheRoot: string): boolean {
  let entries: Array<fs.Dirent>;
  try {
    entries = fs.readdirSync(cacheRoot, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (publishedResultInRefreshDirectory(path.join(cacheRoot, entry.name))) {
      return true;
    }
  }
  return false;
}

export function waitForPublishedGitResult(
  cacheRoot: string | ReadonlyArray<string>,
  timeoutMs: number,
  now: () => number = Date.now,
  pause: (milliseconds: number) => void = (milliseconds) => Bun.sleepSync(milliseconds),
): boolean {
  const roots = typeof cacheRoot === "string" ? [cacheRoot] : cacheRoot;
  const deadline = now() + timeoutMs;
  for (;;) {
    if (roots.some(hasPublishedGitResult)) {
      return true;
    }
    if (now() >= deadline) {
      return false;
    }
    pause(Math.min(20, Math.max(1, deadline - now())));
  }
}

function prepareWarmSide(manifest: EngineManifest, side: Side): Buffer {
  resetSideState(manifest, side);
  const seedOutput = executeRender(manifest, side, "seed");
  const cacheRoots = gitCacheRoots(manifest, side);
  if (!waitForPublishedGitResult(cacheRoots, manifest.settlementTimeoutMs)) {
    throw new Error(
      `${side} warm seed did not publish a Git result within ${manifest.settlementTimeoutMs} ms under ${cacheRoots.join(" or ")}; claim/owner-only state is not settled`,
    );
  }
  return seedOutput;
}

function escapedOutput(value: Buffer): string {
  const text = value.toString("utf8");
  return JSON.stringify(text.length > 500 ? `${text.slice(0, 500)}…` : text);
}

const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");

function requireEqualOutput(label: string, ref: Buffer, tip: Buffer): void {
  if (ref.equals(tip)) {
    return;
  }
  throw new Error(
    `${label} output mismatch; refusing to time or record\nref sha256=${digest(ref)} bytes=${ref.length} output=${escapedOutput(ref)}\ntip sha256=${digest(tip)} bytes=${tip.length} output=${escapedOutput(tip)}`,
  );
}

function verifyOutputInvariants(manifest: EngineManifest): void {
  resetSideState(manifest, "ref");
  const coldRef = executeRender(manifest, "ref", "cold");
  resetSideState(manifest, "tip");
  const coldTip = executeRender(manifest, "tip", "cold");
  requireEqualOutput("cold", coldRef, coldTip);

  const seedRef = prepareWarmSide(manifest, "ref");
  const warmRef = executeRender(manifest, "ref", "warm");
  const seedTip = prepareWarmSide(manifest, "tip");
  const warmTip = executeRender(manifest, "tip", "warm");
  requireEqualOutput("seed", seedRef, seedTip);
  requireEqualOutput("warmed", warmRef, warmTip);
}

/**
 * The exact process a timed render is: the program, with its working directory and environment
 * passed straight to it and no shell between.
 *
 * A shell and an `env` exec inside the timed region would make every sample pay for two processes
 * that are not the program under test. That is not a bias - both sides pay it - but it is variance,
 * and variance is what makes blocks disagree and a result inconclusive.
 *
 * A statusline writes to a pipe, so a timed render's descriptor 1 is one too (`--output=pipe`), not
 * hyperfine's default `--output=null`, which hands descriptor 1 `/dev/null`. Descriptor 0 is the
 * fixture file, through hyperfine's `--input`.
 *
 * The stdout half of that is not cosmetic. `/dev/null` is a character device, so it passes the
 * terminal guard in `systemInfo.ts`, and a change that skips building Bun's stdout stream shim when
 * stdout cannot be a terminal measured as exactly zero against it - median +0.051 ms over ten paired
 * blocks - while being worth -2.151 ms in the shape Claude Code actually renders in: a 14%
 * improvement the harness could not see.
 *
 * `executeRender` spawns the invariant-checking render with the same `cwd` and `env`, passed straight
 * to `spawnSync`.
 */
interface RenderInvocation {
  /** One string, because `--shell=none` splits a single positional into argv itself. */
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/**
 * The measurement written into the record, as a line a human can paste and re-run.
 *
 * The record has to stay reproducible by hand, and with no shell in the timed command the argv
 * alone does not say where the render ran, what it ran with, or what its descriptors were. So this
 * states all of it: the directory, the environment the harness controls, the program, and the
 * hyperfine flags that decide descriptors 0 and 1. It is a description of the run rather than the
 * string that performs it, because without a shell the two are not the same thing.
 */
function describeMeasuredCommand(
  manifest: EngineManifest,
  side: Side,
  phase: "cold" | "warm",
): string {
  const invocation = renderInvocation(manifest, side, phase);
  const names = [
    "AGENT_STATUSBAR_CONFIG",
    "AGENT_STATUSBAR_CACHE_DIR",
    ...(manifest.provider === "antigravity" ? ["AGENT_STATUSBAR_COLUMNS"] : []),
    "COLUMNS",
    "XDG_CACHE_HOME",
    "HOME",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_CONFIG_GLOBAL",
    "GIT_OPTIONAL_LOCKS",
    ...(manifest.provider === "antigravity" ? ["GIT_INDEX_FILE"] : []),
    "PERF_COMPARE_SIDE",
    "PERF_COMPARE_PHASE",
  ];
  const assignments = names
    .map((name) => {
      const value = invocation.env[name];
      if (value === undefined) {
        throw new Error(`The measured render's environment sets no ${name}`);
      }
      return `${name}=${shellQuote(value)}`;
    })
    .join(" ");
  const descriptors = `--shell=none --input ${shellQuote(manifest.fixture)} --output=pipe`;
  return `cd ${shellQuote(invocation.cwd)} && env ${assignments} ${invocation.command}  # hyperfine ${descriptors}`;
}

function renderInvocation(
  manifest: EngineManifest,
  side: Side,
  phase: "cold" | "warm",
): RenderInvocation {
  return {
    command: `${shellQuote(binaryFor(manifest, side))} statusline`,
    cwd: manifest.scenarioRoot,
    env: sideEnvironment(manifest, side, phase),
  };
}

function prepareCommand(
  manifestPath: string,
  manifest: EngineManifest,
  scenario: ScenarioName,
  side: Side,
): string {
  return `${shellQuote(manifest.bunBin)} ${shellQuote(manifest.modulePath)} prepare-${scenario} ${shellQuote(manifestPath)} ${side}`;
}

function timing(result: HyperfineResult, expectedRuns: number): TimingSummary {
  if (!Array.isArray(result.measurements) || result.measurements.length !== expectedRuns) {
    throw new Error(`Hyperfine result for ${result.name} must contain ${expectedRuns} samples`);
  }
  const wall = result.summary?.time_wall_clock;
  if (!wall) {
    throw new Error(`Hyperfine result for ${result.name} has no wall-clock summary`);
  }
  const milliseconds = (value: number) => round(toMilliseconds(value, wall.unit));
  return {
    meanMs: milliseconds(wall.mean),
    medianMs: milliseconds(wall.median),
    stddevMs: wall.stddev === null ? null : milliseconds(wall.stddev),
    minMs: milliseconds(wall.min),
    maxMs: milliseconds(wall.max),
    runs: result.measurements.length,
    medianInstructions: result.summary.instructions?.median ?? null,
    medianCpuCycles: result.summary.cpu_cycles?.median ?? null,
  };
}

/**
 * The one side's timing from a Hyperfine 2 export. The side is matched by `name`, the
 * `--command-name` label, because `command` is the real command line the render ran as.
 */
export function summarizeHyperfineExport(
  document: HyperfineDocument,
  side: Side,
  expectedRuns: number,
  source = "Hyperfine export",
): TimingSummary {
  const result =
    Array.isArray(document.results) && document.results.length === 1
      ? document.results[0]
      : undefined;
  if (result === undefined) {
    throw new Error(`${source} must contain exactly one Hyperfine result`);
  }
  if (result.name !== side) {
    throw new Error(`${source} must contain the ${side} result`);
  }
  return timing(result, expectedRuns);
}

function readSingleResult(filePath: string, side: Side, expectedRuns: number): TimingSummary {
  const document = JSON.parse(fs.readFileSync(filePath, "utf8")) as HyperfineDocument;
  return summarizeHyperfineExport(document, side, expectedRuns, filePath);
}

function runHyperfine(
  manifest: EngineManifest,
  manifestPath: string,
  scenario: ScenarioName,
  side: Side,
  outputPath: string,
): void {
  invokeHyperfine(
    manifest,
    side,
    outputPath,
    `${scenario} ${side}`,
    renderInvocation(manifest, side, scenario),
    {
      input: manifest.fixture,
      prepare: prepareCommand(manifestPath, manifest, scenario, side),
    },
  );
}

/**
 * One Hyperfine 2 run of one side, exported to `outputPath`. Every invocation runs without a shell,
 * so the sample times the program and not `sh` plus `env` plus the program, and hands descriptor 1
 * a pipe, as a statusline is really given; `renderInvocation` carries why the stdout half of that
 * decides correctness. A render is also handed its payload on descriptor 0 and a prepare step.
 */
function invokeHyperfine(
  manifest: EngineManifest,
  side: Side,
  outputPath: string,
  label: string,
  invocation: RenderInvocation,
  render?: { input: string; prepare: string },
): void {
  const result = spawnSync(
    manifest.hyperfineBin,
    [
      "--style",
      "basic",
      "--shell",
      "none",
      ...(render ? ["--input", render.input] : []),
      "--output",
      "pipe",
      "--warmup",
      String(manifest.warmupCount),
      "--runs",
      String(manifest.runCount),
      "--export-json",
      outputPath,
      ...(render ? ["--prepare", render.prepare] : []),
      "--command-name",
      side,
      invocation.command,
    ],
    { encoding: "utf8", stdio: "inherit", cwd: invocation.cwd, env: invocation.env },
  );
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${label} Hyperfine invocation exited ${result.status}`);
  }
}

/**
 * Whether the measured blocks agree about the direction of the change.
 *
 * The rule is sign agreement, not a range rule such as `spread > |delta|`: range is the one
 * dispersion statistic that grows without bound with sample count, so under a range rule every way
 * of collecting more evidence (more blocks, more repeats) makes a verdict *less* likely, and
 * `--repeat=5` is strictly harder to get an answer from than `--repeat=3`. Under that rule Claude
 * cold measured -3.504 ms with all three blocks faster and was reported inconclusive.
 *
 * Sign agreement inverts that. Nine blocks agreeing is stronger evidence than three, which is what
 * collecting more of it is supposed to mean, and it is also what "inconclusive" means in English:
 * the measurements disagree about which side is faster. A consistent but tiny delta is not smuggled
 * through, because the policy minimums gate improvement and regression separately.
 *
 * A block of exactly zero agrees with either sign. Only a strictly positive block alongside a
 * strictly negative one is disagreement, so `[-2, -2, 0]` is not inconclusive, as it would be under
 * a rule that counted `Math.sign(0)` as a third sign.
 */
function blocksDisagreeInSign(blocks: ReadonlyArray<{ deltaMs: number }>): boolean {
  return blocks.some((block) => block.deltaMs > 0) && blocks.some((block) => block.deltaMs < 0);
}

/** What a scenario's blocks and policy say about the change: inconclusive, improved, regressed. */
interface ScenarioVerdict {
  inconclusive: boolean;
  repeatableImprovement: boolean;
  regressionNeedsAttention: boolean;
}

export function evaluateScenario(
  aggregate: { deltaMs: number; deltaPercent: number },
  blocks: ReadonlyArray<{ deltaMs: number }>,
  policy: ScenarioPolicy,
): ScenarioVerdict {
  if (blocksDisagreeInSign(blocks)) {
    return {
      inconclusive: true,
      repeatableImprovement: false,
      regressionNeedsAttention: false,
    };
  }
  // "No block was slower", not "every block was strictly faster". Past the sign check the only
  // blocks that are neither faster nor slower are exact zeros, and a zero that does not count as
  // disagreement above must not count as a failure to improve here, or the two arms would treat it
  // inconsistently. It also matters that pooling not quietly tighten this: `< 0` across nine
  // blocks is a harder bar than across three, which would be the same "more evidence, fewer
  // verdicts" defect through another door.
  const allBlocksFaster = blocks.every((block) => block.deltaMs <= 0);
  const repeatableImprovement =
    aggregate.deltaMs < -policy.improvement.minimumMs &&
    (!policy.improvement.requiresAllBlocksFaster || allBlocksFaster);
  const meetsMs = aggregate.deltaMs >= policy.regressionAttention.minimumMs;
  const meetsPercent = aggregate.deltaPercent >= policy.regressionAttention.minimumPercent;
  const meetsThresholds = policy.regressionAttention.requiresBoth
    ? meetsMs && meetsPercent
    : meetsMs || meetsPercent;
  // `minimumSlowerBlocks` was calibrated against a single three-block scenario, where warm's 2
  // means "two blocks in every three". Pooling repeats would silently reduce it to two blocks in
  // nine (a much weaker bar), so it is scaled by the number of block triples in the pool rather
  // than reinterpreted. Three blocks still need 2; nine still need 6.
  const blockTriples = blocks.length / BLOCK_ORDERS.length;
  const minimumSlowerBlocks = (policy.regressionAttention.minimumSlowerBlocks ?? 0) * blockTriples;
  const slowerBlocks = blocks.filter((block) => block.deltaMs > 0).length;
  return {
    inconclusive: false,
    repeatableImprovement,
    regressionNeedsAttention: meetsThresholds && slowerBlocks >= minimumSlowerBlocks,
  };
}

export function createScenarioResult(
  name: ScenarioName,
  timings: ReadonlyArray<{ order: readonly [Side, Side]; ref: TimingSummary; tip: TimingSummary }>,
  policy: ScenarioPolicy = SCENARIO_POLICIES[name],
): ScenarioResult {
  if (timings.length !== 3) {
    throw new Error(`${name} must contain exactly three blocks`);
  }
  const blocks = timings.map((item, index) => {
    if (item.order.join(",") !== BLOCK_ORDERS[index]?.join(",")) {
      throw new Error(`${name} blocks must use ref/tip, tip/ref, ref/tip ordering`);
    }
    const deltaMs = round(item.tip.meanMs - item.ref.meanMs);
    return {
      block: index + 1,
      order: item.order,
      ref: item.ref,
      tip: item.tip,
      deltaMs,
      absoluteDeltaMs: round(Math.abs(deltaMs)),
      deltaPercent: round((deltaMs / item.ref.meanMs) * 100, 2),
    };
  }) as [ComparisonBlock, ComparisonBlock, ComparisonBlock];
  const deltaMs = median(blocks.map((block) => block.deltaMs));
  const blockDeltas = blocks.map((block) => block.deltaMs);
  const aggregate = {
    refMedianMs: median(blocks.map((block) => block.ref.meanMs)),
    tipMedianMs: median(blocks.map((block) => block.tip.meanMs)),
    deltaMs,
    absoluteDeltaMs: round(Math.abs(deltaMs)),
    deltaPercent: median(blocks.map((block) => block.deltaPercent)),
    blockDeltaSpreadMs: round(Math.max(...blockDeltas) - Math.min(...blockDeltas)),
    perRunDeltaMs: [deltaMs],
    repeatDeltaMinMs: deltaMs,
    repeatDeltaMaxMs: deltaMs,
    repeatDeltaRangeMs: 0,
  };
  return {
    name,
    blocks,
    aggregate,
    acceptance: { policy, ...evaluateScenario(aggregate, blocks, policy) },
  };
}

export function combineScenarioRepeats(repeats: Array<ScenarioResult>): ScenarioResult {
  const first = repeats[0];
  if (first === undefined) {
    throw new Error("A scenario must contain at least one repeat");
  }
  const name = first.name;
  if (repeats.some((repeat) => repeat.name !== name)) {
    throw new Error("Scenario repeats must all have the same name");
  }
  const perRunDeltaMs = repeats.map((repeat) => repeat.aggregate.deltaMs);
  // Repeats make one outlier harmless by reporting the median; they do not detect which run is one.
  const deltaMs = median(perRunDeltaMs);
  // An even count's median averages the two middle deltas, so it can match no repeat; the
  // representative is then the first repeat, in run order, whose delta is one of those two.
  const sortedDeltaMs = [...perRunDeltaMs].sort((left, right) => left - right);
  const middleDeltaMs = new Set([
    sortedDeltaMs[Math.ceil(sortedDeltaMs.length / 2) - 1],
    sortedDeltaMs[Math.floor(sortedDeltaMs.length / 2)],
  ]);
  const representative =
    repeats.find((repeat) => repeat.aggregate.deltaMs === deltaMs) ??
    repeats.find((repeat) => middleDeltaMs.has(repeat.aggregate.deltaMs));
  if (representative === undefined) {
    throw new Error("A scenario's repeats must include one whose delta is a middle delta");
  }
  const repeatDeltaMinMs = Math.min(...perRunDeltaMs);
  const repeatDeltaMaxMs = Math.max(...perRunDeltaMs);
  const aggregate = {
    ...representative.aggregate,
    refMedianMs: median(repeats.map((repeat) => repeat.aggregate.refMedianMs)),
    tipMedianMs: median(repeats.map((repeat) => repeat.aggregate.tipMedianMs)),
    deltaMs,
    absoluteDeltaMs: round(Math.abs(deltaMs)),
    deltaPercent: median(repeats.map((repeat) => repeat.aggregate.deltaPercent)),
    perRunDeltaMs,
    repeatDeltaMinMs,
    repeatDeltaMaxMs,
    repeatDeltaRangeMs: round(repeatDeltaMaxMs - repeatDeltaMinMs),
  };
  const policy = representative.acceptance.policy;
  if (!isWallTimePolicy(policy)) {
    throw new Error(
      "combineScenarioRepeats judges wall time, so it combines repeats judged by a ScenarioPolicy, never by BunAxisPolicy",
    );
  }
  // Every block from every repeat, judged once, rather than the representative repeat's three.
  //
  // The sign check that calls a result inconclusive and `requiresAllBlocksFaster` read the same
  // pool, so more evidence is more evidence whichever way it points; judging the representative's
  // blocks alone would discard six of nine at exactly the moment they are most informative.
  //
  // `repeatDeltaRangeMs` is recorded because it describes the run usefully, but it decides
  // nothing: a range rule is the wrong statistic, for the reason `blocksDisagreeInSign` gives.
  const pooledBlocks = repeats.flatMap((repeat) => repeat.blocks);
  const evaluation = evaluateScenario(aggregate, pooledBlocks, policy);
  return {
    name,
    blocks: representative.blocks,
    aggregate,
    acceptance: { policy, ...evaluation },
  };
}

function isWallTimePolicy(policy: ScenarioPolicy | BunAxisPolicy): policy is ScenarioPolicy {
  return "improvement" in policy;
}

function missingInstructions(scenario: ScenarioName | "floor", side: Side, where: string): Error {
  return new Error(
    `Hyperfine reported no instructions for the ${scenario} ${side} ${where}; a Bun-axis comparison is judged on median instructions, so nothing is recorded. Hyperfine 2 collects instructions only where the platform exposes hardware counters.`,
  );
}

/**
 * The Bun-axis verdict. The wall-time aggregates are combined exactly as a
 * commit-axis comparison combines them, and recorded, but they decide nothing. What decides is each
 * block's tip-versus-ref median-instruction delta as a percentage of ref, taken over every block
 * of every repeat; their median beyond the policy's threshold is an improvement or a regression,
 * and anything within it is neutral.
 */
export function combineBunAxisRepeats(repeats: Array<ScenarioResult>): ScenarioResult {
  const policy = BUN_AXIS_POLICY;
  const wallTime = combineScenarioRepeats(repeats);
  const blockDeltaPercents = repeats
    .flatMap((repeat) => repeat.blocks)
    .map((block) => {
      const ref = block.ref.medianInstructions;
      const tip = block.tip.medianInstructions;
      if (ref === null || ref === undefined) {
        throw missingInstructions(wallTime.name, "ref", `block ${block.block}`);
      }
      if (tip === null || tip === undefined) {
        throw missingInstructions(wallTime.name, "tip", `block ${block.block}`);
      }
      return round(((tip - ref) / ref) * 100);
    });
  const deltaPercent = median(blockDeltaPercents);
  return {
    name: wallTime.name,
    blocks: wallTime.blocks,
    aggregate: wallTime.aggregate,
    instructions: { blockDeltaPercents, deltaPercent },
    acceptance: {
      policy,
      repeatableImprovement: deltaPercent < -policy.thresholdPercent,
      regressionNeedsAttention: deltaPercent > policy.thresholdPercent,
    },
  };
}

function measureScenario(
  manifest: EngineManifest,
  manifestPath: string,
  scenario: ScenarioName,
  repeat: number,
): ScenarioResult {
  const resultsDirectory = path.join(
    manifest.temporaryRoot,
    "results",
    `repeat-${repeat}`,
    scenario,
  );
  fs.mkdirSync(resultsDirectory, { recursive: true });
  const timings: Array<{ order: readonly [Side, Side]; ref: TimingSummary; tip: TimingSummary }> =
    [];
  for (const [index, order] of BLOCK_ORDERS.entries()) {
    const measured = {} as Record<Side, TimingSummary>;
    for (const side of order) {
      console.log(
        `==> repeat ${repeat}/${manifest.repeatCount}, ${scenario} block ${index + 1}/3: ${side}`,
      );
      const outputPath = path.join(resultsDirectory, `block-${index + 1}-${side}.json`);
      runHyperfine(manifest, manifestPath, scenario, side, outputPath);
      measured[side] = readSingleResult(outputPath, side, manifest.runCount);
      // Refused at the first block that lacks the metric, rather than after timing every repeat.
      const instructions = measured[side].medianInstructions;
      if (manifest.axis === "bun" && (instructions === null || instructions === undefined)) {
        throw missingInstructions(scenario, side, `block ${index + 1}`);
      }
    }
    timings.push({ order, ref: measured.ref, tip: measured.tip });
  }
  return createScenarioResult(scenario, timings);
}

/**
 * Each side's empty-program floor on the Bun axis: a program that is only `0;`, compiled with that
 * side's build flags by that side's Bun, timed the way a render is. What it measures is the Bun
 * runtime reaching and leaving `main`, so a Bun change can be read against how much of it is Bun's
 * own startup. Reported only; the verdict never reads it.
 */
function measureRuntimeFloor(manifest: EngineManifest): Record<Side, RuntimeFloorSide> {
  const resultsDirectory = path.join(manifest.temporaryRoot, "results", "floor");
  fs.mkdirSync(resultsDirectory, { recursive: true });
  const floor = {} as Record<Side, RuntimeFloorSide>;
  for (const side of ["ref", "tip"] as const) {
    const binary = side === "ref" ? manifest.refFloorBinary : manifest.tipFloorBinary;
    if (binary === null) {
      throw new Error(`The Bun axis needs a ${side} runtime-floor binary`);
    }
    console.log(`==> runtime floor: ${side}`);
    const outputPath = path.join(resultsDirectory, `${side}.json`);
    invokeHyperfine(manifest, side, outputPath, `runtime floor ${side}`, {
      command: shellQuote(binary),
      cwd: manifest.scenarioRoot,
      env: { ...process.env, PERF_COMPARE_SIDE: side, PERF_COMPARE_PHASE: "floor" },
    });
    const summary = readSingleResult(outputPath, side, manifest.runCount);
    if (summary.medianInstructions === null || summary.medianInstructions === undefined) {
      throw missingInstructions("floor", side, "empty program");
    }
    floor[side] = { medianMs: summary.medianMs, medianInstructions: summary.medianInstructions };
  }
  return floor;
}

function signedFixed(value: number, digits: number, unit: string): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}${unit}`;
}

function bunAxisVerdict(scenario: ScenarioResult): string {
  return scenario.acceptance.regressionNeedsAttention
    ? "regression"
    : scenario.acceptance.repeatableImprovement
      ? "improvement"
      : "neutral";
}

function floorCell(floor: RuntimeFloorSide | undefined): string {
  if (!floor) {
    return "unrecorded";
  }
  return `${floor.medianMs.toFixed(3)} ms, ${Math.round(floor.medianInstructions).toLocaleString("en-US")}`;
}

function recordComparison(record: ComparisonRecord, recordOutput: string): void {
  fs.mkdirSync(path.dirname(recordOutput), { recursive: true });
  fs.writeFileSync(recordOutput, `${JSON.stringify(record, null, 2)}\n`);
}

function parseOptions(argv: Array<string>): Map<string, string> {
  const options = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag?.startsWith("--") || value === undefined) {
      throw new Error(`Expected --flag value, received: ${argv.slice(index).join(" ")}`);
    }
    options.set(flag, value);
  }
  return options;
}

function required(options: Map<string, string>, flag: string): string {
  const value = options.get(flag);
  if (value === undefined) {
    throw new Error(`Missing required option ${flag}`);
  }
  return value;
}

function manifestFromOptions(options: Map<string, string>): EngineManifest {
  const axis = required(options, "--axis");
  if (axis !== "commit" && axis !== "bun") {
    throw new Error(`Unsupported axis: ${axis}`);
  }
  const bunAxis = axis === "bun";
  return {
    axis,
    requestedRef: required(options, "--requested-ref"),
    refCommit: required(options, "--ref-commit"),
    tipCommit: required(options, "--tip-commit"),
    refBunVersion: required(options, "--ref-bun-version"),
    tipBunVersion: required(options, "--tip-bun-version"),
    refFloorBinary: bunAxis ? required(options, "--ref-floor-binary") : null,
    tipFloorBinary: bunAxis ? required(options, "--tip-floor-binary") : null,
    floorBuildCommands: bunAxis
      ? {
          ref: required(options, "--ref-floor-build-command"),
          tip: required(options, "--tip-floor-build-command"),
        }
      : null,
    refDirty: required(options, "--ref-dirty") === "true",
    tipDirty: required(options, "--tip-dirty") === "true",
    diagnostic: required(options, "--diagnostic") === "true",
    refBinary: required(options, "--ref-binary"),
    tipBinary: required(options, "--tip-binary"),
    provider: required(options, "--provider") as ProviderName,
    config: required(options, "--config") as ConfigMode,
    configFile:
      required(options, "--config") === "authored" ? required(options, "--config-file") : null,
    fixture: required(options, "--fixture"),
    fixtureSource: required(options, "--fixture-source"),
    fixtureTranscript:
      required(options, "--provider") === "claude"
        ? required(options, "--fixture-transcript")
        : null,
    fixtureWidth:
      required(options, "--provider") === "antigravity"
        ? Number(required(options, "--fixture-width"))
        : null,
    warmupCount: Number(required(options, "--warmup-count")),
    runCount: Number(required(options, "--run-count")),
    repeatCount: Number(required(options, "--repeat-count")),
    settlementTimeoutMs: Number(required(options, "--settlement-timeout-ms")),
    temporaryRoot: required(options, "--temporary-root"),
    scenarioRoot: required(options, "--scenario-root"),
    gitIndexSeed: required(options, "--git-index-seed"),
    hyperfineBin: required(options, "--hyperfine-bin"),
    hyperfineVersion: required(options, "--hyperfine-version"),
    bunBin: required(options, "--bun-bin"),
    modulePath: required(options, "--module-path"),
    recordOutput: required(options, "--record-output"),
    installCommands: {
      ref: required(options, "--ref-install-command"),
      tip: required(options, "--tip-install-command"),
    },
    buildCommands: {
      ref: required(options, "--ref-build-command"),
      tip: required(options, "--tip-build-command"),
    },
  };
}

function printSummary(record: ComparisonRecord): void {
  if (record.protocol.axis === "bun") {
    printBunAxisSummary(record);
  } else {
    printCommitAxisSummary(record);
  }
  if (record.classification === "diagnostic-only") {
    console.log(`Diagnostic only (not acceptance): ${record.diagnosticReasons.join("; ")}.`);
  } else {
    console.log("Acceptance comparison.");
  }
}

function printBunAxisSummary(record: ComparisonRecord): void {
  console.log(
    `\nBun-axis cold + warm results for ${record.tip.commit}: ref Bun ${record.executables.refBunVersion}, tip Bun ${record.executables.tipBunVersion}`,
  );
  for (const name of ["cold", "warm"] as const) {
    const result = record.scenarios[name];
    if (result.instructions === undefined) {
      throw new Error(`The Bun-axis ${name} scenario carries no instruction deltas`);
    }
    console.log(
      `${name}: instruction delta median ${signedFixed(result.instructions.deltaPercent, 2, "%")}; ${bunAxisVerdict(result)} (paired wall delta median ${signedFixed(result.aggregate.deltaMs, 3, " ms")}, report-only)`,
    );
  }
  for (const side of ["ref", "tip"] as const) {
    console.log(`${side} runtime floor: ${floorCell(record.runtimeFloor?.[side])} instructions`);
  }
}

function printCommitAxisSummary(record: ComparisonRecord): void {
  console.log("\nComparable compiled-binary cold + warm results");
  for (const name of ["cold", "warm"] as const) {
    const result = record.scenarios[name];
    const sign = result.aggregate.deltaMs > 0 ? "+" : "";
    const percentSign = result.aggregate.deltaPercent > 0 ? "+" : "";
    console.log(
      `${name}: paired delta median ${sign}${result.aggregate.deltaMs.toFixed(3)} ms (${percentSign}${result.aggregate.deltaPercent.toFixed(2)}%), block spread ${result.aggregate.blockDeltaSpreadMs.toFixed(3)} ms; ${result.acceptance.inconclusive ? "inconclusive" : result.acceptance.regressionNeedsAttention ? "needs attention" : result.acceptance.repeatableImprovement ? "repeatable improvement" : "neutral"}`,
    );
  }
}

/** The record's `fixtureSha256`: the payload template's bytes, then the transcript's when there is one. */
function fixtureDigest(manifest: EngineManifest): string {
  const hash = createHash("sha256").update(fs.readFileSync(manifest.fixtureSource));
  if (manifest.fixtureTranscript !== null) {
    hash.update(fs.readFileSync(manifest.fixtureTranscript));
  }
  return hash.digest("hex");
}

function runEngine(manifest: EngineManifest): number {
  fs.mkdirSync(manifest.temporaryRoot, { recursive: true });
  const fixtureText = fs.readFileSync(manifest.fixture, "utf8");
  const fixtureDocument = JSON.parse(fixtureText) as {
    terminal_width?: unknown;
    transcript_path?: unknown;
  };
  if (
    manifest.provider === "antigravity" &&
    fixtureDocument.terminal_width !== manifest.fixtureWidth
  ) {
    throw new Error(
      `Antigravity fixture terminal_width must be ${manifest.fixtureWidth}, found ${String(fixtureDocument.terminal_width)}`,
    );
  }
  if (/\{\{(REPO|CWD|TRANSCRIPT|FIXTURE_DIR)\}\}/.test(fixtureText)) {
    throw new Error(`Fixture still contains an unsubstituted placeholder: ${manifest.fixture}`);
  }
  if (
    manifest.fixtureTranscript !== null &&
    fixtureDocument.transcript_path !== manifest.fixtureTranscript
  ) {
    throw new Error(
      `Fixture transcript_path must be ${manifest.fixtureTranscript}, the transcript the record's hash covers, found ${String(fixtureDocument.transcript_path)}`,
    );
  }
  // Hashed before anything is timed, so a transcript that cannot be read stops the run here.
  const fixtureSha256 = fixtureDigest(manifest);
  const manifestPath = path.join(manifest.temporaryRoot, "engine-manifest.json");
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log("==> Verifying cold, seed, and warmed output invariants...");
  verifyOutputInvariants(manifest);
  console.log("    All output invariants satisfied with published Git results.");
  const bunAxis = manifest.axis === "bun";
  const runtimeFloor = bunAxis ? measureRuntimeFloor(manifest) : undefined;
  const coldRepeats: Array<ScenarioResult> = [];
  const warmRepeats: Array<ScenarioResult> = [];
  for (let repeat = 1; repeat <= manifest.repeatCount; repeat += 1) {
    coldRepeats.push(measureScenario(manifest, manifestPath, "cold", repeat));
    warmRepeats.push(measureScenario(manifest, manifestPath, "warm", repeat));
  }
  const combine = bunAxis ? combineBunAxisRepeats : combineScenarioRepeats;
  const cold = combine(coldRepeats);
  const warm = combine(warmRepeats);
  const diagnosticReasons = [
    ...(manifest.diagnostic ? ["explicit diagnostic mode"] : []),
    ...(manifest.refDirty ? ["reference worktree is dirty"] : []),
    ...(manifest.tipDirty ? ["tip worktree is dirty"] : []),
  ];
  const measuredCommands = {
    cold: {
      ref: describeMeasuredCommand(manifest, "ref", "cold"),
      tip: describeMeasuredCommand(manifest, "tip", "cold"),
    },
    warm: {
      ref: describeMeasuredCommand(manifest, "ref", "warm"),
      tip: describeMeasuredCommand(manifest, "tip", "warm"),
    },
  };
  const prepareCommands = {
    cold: {
      ref: prepareCommand(manifestPath, manifest, "cold", "ref"),
      tip: prepareCommand(manifestPath, manifest, "cold", "tip"),
    },
    warm: {
      ref: prepareCommand(manifestPath, manifest, "warm", "ref"),
      tip: prepareCommand(manifestPath, manifest, "warm", "tip"),
    },
  };
  const record: ComparisonRecord = {
    schemaVersion: COMPARISON_SCHEMA_VERSION,
    recordedAt: manifest.recordedAt ?? new Date().toISOString(),
    classification: diagnosticReasons.length === 0 ? "acceptance" : "diagnostic-only",
    diagnosticReasons,
    ref: { requested: manifest.requestedRef, commit: manifest.refCommit, dirty: manifest.refDirty },
    tip: { commit: manifest.tipCommit, dirty: manifest.tipDirty },
    environment: manifest.environment ?? collectEnvironmentFingerprint(manifest.hyperfineVersion),
    executables: {
      refBytes: fs.statSync(manifest.refBinary).size,
      tipBytes: fs.statSync(manifest.tipBinary).size,
      refBunVersion: manifest.refBunVersion,
      tipBunVersion: manifest.tipBunVersion,
    },
    ...(runtimeFloor ? { runtimeFloor } : {}),
    protocol: {
      schemaVersion: SCENARIO_SCHEMA_VERSION,
      axis: manifest.axis,
      provider: manifest.provider,
      config: manifest.config,
      ...(manifest.config === "authored" && manifest.configFile !== null
        ? { configFile: path.relative(REPO_ROOT, manifest.configFile) }
        : {}),
      fixture: manifest.fixtureSource,
      fixtureSha256,
      ...(manifest.fixtureWidth === null ? {} : { fixtureWidth: manifest.fixtureWidth }),
      ...(manifest.provider === "claude" ? { columns: CLAUDE_COLUMNS } : {}),
      blockOrders: BLOCK_ORDERS,
      warmupCount: manifest.warmupCount,
      runCount: manifest.runCount,
      repeatCount: manifest.repeatCount,
      settlementTimeoutMs: manifest.settlementTimeoutMs,
      installCommands: manifest.installCommands,
      buildCommands: manifest.buildCommands,
      ...(manifest.floorBuildCommands ? { floorBuildCommands: manifest.floorBuildCommands } : {}),
      measuredCommands,
      prepareCommands,
    },
    scenarios: { cold, warm },
  };
  recordComparison(record, manifest.recordOutput);
  printSummary(record);
  return cold.acceptance.regressionNeedsAttention || warm.acceptance.regressionNeedsAttention
    ? 1
    : 0;
}

function loadManifest(filePath: string): EngineManifest {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as EngineManifest;
}

if (import.meta.main) {
  try {
    const [command = "run", ...argv] = process.argv.slice(2);
    if (command === "prepare-cold" || command === "prepare-warm") {
      const [manifestPath, side] = argv;
      if (!manifestPath || (side !== "ref" && side !== "tip")) {
        throw new Error(`Usage: ${command} <manifest> <ref|tip>`);
      }
      const manifest = loadManifest(manifestPath);
      if (command === "prepare-cold") {
        resetSideState(manifest, side);
      } else {
        prepareWarmSide(manifest, side);
      }
    } else if (command === "build-command") {
      process.stdout.write(buildCommandFromPackage(argv));
    } else if (command === "run") {
      process.exitCode = runEngine(manifestFromOptions(parseOptions(argv)));
    } else {
      throw new Error(`Unknown performance comparison command: ${command}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
