/**
 * A throwaway repository, fake `bun`, `hyperfine` and `codesign`, and a runner for the real
 * `scripts/perf/perf-compare.sh` against them.
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ComparisonRecord } from "../../scripts/perf/performance-comparison";
import { testdata } from "./fixtures";

const projectRoot = path.resolve(import.meta.dir, "../..");

/** Directories a test made, for {@link removeTemporaryRoots}. */
export const temporaryRoots: Array<string> = [];

/**
 * Removes every directory in {@link temporaryRoots}. Each test file registers it with `afterEach`
 * itself: a hook registered here would bind to the first file that imports this module only.
 */
export function removeTemporaryRoots(): void {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

interface RenderConfig {
  cold: string;
  seed: string;
  warm: string;
  settlement: "current" | "claim-owner" | "none";
}

interface HarnessOptions {
  ref?: Partial<RenderConfig>;
  tip?: Partial<RenderConfig>;
  /** Render output overrides keyed by the fake Bun that compiled the render: harness, path, ref. */
  renderByBun?: Record<string, Partial<RenderConfig>>;
  dirtyTip?: boolean;
  /**
   * Milliseconds per scenario, side and block (a number, or one per repeat). `floor` sets each
   * side's runtime-floor time; `instructions` overrides the counts the fake derives from time.
   */
  timings?: Record<string, unknown>;
  /** The fixture's package.json `build` script. */
  buildScript?: string;
  /** A `.fake-bun-version` committed in the ref and tip trees, which every fake Bun reports. */
  bunVersions?: { ref: string; tip: string };
  /** The name of the temporary repository's directory; `repo` by default. */
  repoName?: string;
  /** The Claude payload template; by default one whose transcript is `{{TRANSCRIPT}}`. */
  claudePayload?: string;
}

export interface Harness {
  repo: string;
  ref: string;
  fakeBin: string;
  /** Prepended to `PATH`: a `bun` that is never the selected one, and a logging `codesign`. */
  pathBin: string;
  /** A fake Bun for `--bun-ref`, reporting a different version from the harness Bun. */
  refBun: string;
  eventLog: string;
  recordOutput: string;
  timings: string;
}

/** The fixture's build script: package.json's shape, with a fake `codesign` that logs. */
const DEFAULT_BUILD_SCRIPT =
  "bun build src/main.ts --compile --minify --outfile=dist/agent-statusbar && codesign --force --sign - dist/agent-statusbar";
export const HARNESS_BUN_VERSION = "1.4.3";
const PATH_BUN_VERSION = "9.9.9";
export const REF_BUN_VERSION = "1.4.2";

/**
 * A fake Bun named by `label`. `--version` reports `version`, or the tree's committed
 * `.fake-bun-version`, the way a version manager's shim answers per directory. `build` compiles a
 * render (for `src/main.ts`) or a do-nothing program (anything else) at `--outfile`, and logs what
 * it was handed. `run build` behaves as Bun's does: the script runs in a shell, where `bun` is
 * whatever `PATH` finds. Everything else is the real Bun.
 */
function fakeBun(label: string, version: string): string {
  return `#!/bin/sh
set -eu
label='${label}'
log() {
  printf '{"tool":"bun","bun":"%s","cwd":"%s","args":"%s"}\\n' "$label" "$PWD" "$*" >> "$PERF_TEST_EVENT_LOG"
}
if [ "\${1:-}" = "--version" ]; then
  if [ -f .fake-bun-version ]; then cat .fake-bun-version; else echo '${version}'; fi
  exit 0
fi
if [ "\${1:-}" = "install" ]; then
  log "$@"
  exit 0
fi
if [ "\${1:-}" = "run" ] && [ "\${2:-}" = "build" ]; then
  log "$@"
  exec sh -c "$("$PERF_TEST_REAL_BUN" -e 'process.stdout.write(require(process.cwd() + "/package.json").scripts.build)')"
fi
if [ "\${1:-}" = "build" ]; then
  log "$@"
  entry=$2
  outfile=
  for argument in "$@"; do
    case $argument in --outfile=*) outfile=\${argument#--outfile=} ;; esac
  done
  printf '{"tool":"compiled","bun":"%s","head":"%s","entry":"%s","content":"%s","outfile":"%s"}\\n' "$label" "$(git rev-parse HEAD 2>/dev/null || echo none)" "$entry" "$(cat "$entry" 2>/dev/null || echo missing)" "$outfile" >> "$PERF_TEST_EVENT_LOG"
  mkdir -p "$(dirname "$outfile")"
  if [ "$entry" = src/main.ts ]; then
    printf '#!/bin/sh\\nPERF_TEST_BUILT_BY=%s exec node "%s/fake-render.cjs"\\n' "$label" "$PWD" > "$outfile"
  else
    printf '#!/bin/sh\\nexit 0\\n' > "$outfile"
  fi
  chmod +x "$outfile"
  exit 0
fi
exec "$PERF_TEST_REAL_BUN" "$@"
`;
}

export function git(cwd: string, ...args: Array<string>): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

export function writeExecutable(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-performance-tooling-"));
  temporaryRoots.push(root);
  const repo = path.join(root, options.repoName ?? "repo");
  const fakeBin = path.join(root, "bin");
  const pathBin = path.join(root, "path-bin");
  const refBun = path.join(root, "bun-ref", "bun");
  const eventLog = path.join(root, "events.jsonl");
  const recordOutput = path.join(root, "record.json");
  const timings = path.join(root, "timings.json");
  fs.mkdirSync(path.join(repo, "scripts", "perf"), { recursive: true });
  fs.mkdirSync(path.join(repo, "testdata", "bench"), { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(pathBin, { recursive: true });
  fs.mkdirSync(path.dirname(refBun), { recursive: true });

  fs.copyFileSync(
    path.join(projectRoot, "scripts", "perf", "perf-compare.sh"),
    path.join(repo, "scripts", "perf", "perf-compare.sh"),
  );
  fs.chmodSync(path.join(repo, "scripts", "perf", "perf-compare.sh"), 0o755);
  fs.copyFileSync(
    path.join(projectRoot, "scripts", "perf", "performance-comparison.ts"),
    path.join(repo, "scripts", "perf", "performance-comparison.ts"),
  );
  fs.copyFileSync(
    path.join(projectRoot, "scripts", "perf", "fill-placeholders.ts"),
    path.join(repo, "scripts", "perf", "fill-placeholders.ts"),
  );
  fs.copyFileSync(
    path.join(projectRoot, "scripts", "perf", "bench-transcript.ts"),
    path.join(repo, "scripts", "perf", "bench-transcript.ts"),
  );
  fs.writeFileSync(
    path.join(repo, "testdata", "bench", "antigravity-payload.json"),
    '{"product":"antigravity","cwd":"{{CWD}}","workspace":{"current_dir":"{{CWD}}","project_dir":"{{CWD}}"},"transcript_path":"{{TRANSCRIPT}}","terminal_width":84}\n',
  );
  fs.writeFileSync(
    path.join(repo, "testdata", "bench", "claude-payload.json"),
    options.claudePayload ?? '{"cwd":"{{REPO}}","transcript_path":"{{TRANSCRIPT}}"}\n',
  );
  // The committed authored-path document itself, not a stand-in, so `--config=authored` runs
  // against exactly what a real comparison would hand both sides.
  fs.copyFileSync(
    testdata("bench", "authored-config.toml"),
    path.join(repo, "testdata", "bench", "authored-config.toml"),
  );
  fs.writeFileSync(
    path.join(repo, "package.json"),
    `${JSON.stringify({ scripts: { build: options.buildScript ?? DEFAULT_BUILD_SCRIPT } })}\n`,
  );
  if (options.bunVersions) {
    fs.writeFileSync(path.join(repo, ".fake-bun-version"), `${options.bunVersions.ref}\n`);
  }
  fs.writeFileSync(path.join(repo, "bun.lock"), "");

  const defaultConfig: RenderConfig = {
    cold: "same cold\n",
    seed: "same seed\n",
    warm: "same warm\n",
    settlement: "current",
  };
  const byBun = options.renderByBun ?? {};
  fs.writeFileSync(
    path.join(repo, "render-config.json"),
    `${JSON.stringify({ ...defaultConfig, ...options.ref, byBun })}\n`,
  );
  fs.writeFileSync(
    path.join(repo, "fake-render.cjs"),
    `const fs = require("node:fs");
const path = require("node:path");
const config = JSON.parse(fs.readFileSync(path.join(__dirname, "render-config.json"), "utf8"));
const side = process.env.PERF_COMPARE_SIDE;
const phase = process.env.PERF_COMPARE_PHASE;
if (process.env.PERF_TEST_EVENT_LOG) {
  // What the render was actually handed for descriptors 0 and 1. A statusline gets a pipe on both
  // in production, and the harness handing it \`/dev/null\` instead is not a cosmetic difference:
  // \`/dev/null\` is a character device, so it passes the terminal guard and hides any work that
  // only happens when stdout cannot be a terminal.
  const kind = (fd) => {
    try {
      const stat = fs.fstatSync(fd);
      if (stat.isCharacterDevice()) return "chardev";
      if (stat.isFIFO()) return "pipe";
      if (stat.isSocket()) return "socket";
      if (stat.isFile()) return "file";
      return "other";
    } catch {
      return "closed";
    }
  };
  // The width a Claude render resolves comes from \`COLUMNS\`, so the render records what it was
  // handed rather than what the harness says it handed.
  const columns = process.env.COLUMNS ?? null;
  const columnsOverride = process.env.AGENT_STATUSBAR_COLUMNS ?? null;
  const configFile = process.env.AGENT_STATUSBAR_CONFIG ?? null;
  fs.appendFileSync(process.env.PERF_TEST_EVENT_LOG, JSON.stringify({ tool: "render", side, phase, stdin: kind(0), stdout: kind(1), columns, columnsOverride, configFile }) + "\\n");
}
if (phase === "seed") {
  // The store's layout: <AGENT_STATUSBAR_CACHE_DIR>/git-status/<key hash>/<generation>.<owner>.*
  const root = path.join(process.env.AGENT_STATUSBAR_CACHE_DIR, "git-status");
  fs.mkdirSync(root, { recursive: true });
  if (config.settlement === "current" || config.settlement === "claim-owner") {
    const container = path.join(root, "cache-key");
    fs.mkdirSync(container, { recursive: true });
    fs.writeFileSync(path.join(container, "1.claim"), "owner");
    fs.writeFileSync(path.join(container, "1.00000000-0000-4000-8000-000000000001.owner"), "owner");
    if (config.settlement === "current") {
      fs.writeFileSync(path.join(container, "1.00000000-0000-4000-8000-000000000001.result.json"), "{}\\n");
    }
  }
}
const builtBy = config.byBun[process.env.PERF_TEST_BUILT_BY] ?? {};
process.stdout.write(builtBy[phase] ?? config[phase]);
`,
  );

  writeExecutable(path.join(fakeBin, "bun"), fakeBun("harness", HARNESS_BUN_VERSION));
  writeExecutable(path.join(pathBin, "bun"), fakeBun("path", PATH_BUN_VERSION));
  writeExecutable(refBun, fakeBun("ref", REF_BUN_VERSION));
  writeExecutable(
    path.join(pathBin, "codesign"),
    `#!/bin/sh
printf '{"tool":"codesign","cwd":"%s","args":"%s"}\\n' "$PWD" "$*" >> "$PERF_TEST_EVENT_LOG"
`,
  );

  writeExecutable(
    path.join(fakeBin, "hyperfine"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const args = process.argv.slice(2);
// Modelled on Homebrew's Hyperfine 2.0.0: \`--version\` prints "hyperfine <version>", and the
// \`--time-unit\` flag Hyperfine 1 took is gone, so passing it is a usage error.
if (args[0] === "--version") {
  process.stdout.write(\`hyperfine \${process.env.PERF_TEST_HYPERFINE_VERSION || "2.0.0"}\\n\`);
  process.exit(0);
}
if (args.includes("--time-unit")) {
  process.stderr.write("error: unexpected argument '--time-unit' found\\n");
  process.exit(2);
}
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const output = value("--export-json");
// A runtime-floor invocation has no prepare step and writes results/floor/<side>.json.
const prepare = value("--prepare");
const floor = path.basename(path.dirname(output)) === "floor";
const name = value("--command-name");
const command = args[args.indexOf("--command-name") + 2];
// Modelled because the engine relies on them: real hyperfine opens \`--input\` as a file and hands
// it over as descriptor 0, and \`--output pipe\` gives descriptor 1 a pipe instead of \`/dev/null\`.
// A stub that quietly gave the render something else would let exactly the bug this guards
// against pass its own test.
const inputPath = value("--input");
const outputMode = value("--output");
const warmups = Number(value("--warmup"));
const runs = Number(value("--runs"));
const scenario = path.basename(path.dirname(output));
const repeat = floor ? 1 : Number(path.basename(path.dirname(path.dirname(output))).match(/repeat-(\\d+)/)[1]);
const block = floor ? 1 : Number(path.basename(output).match(/block-(\\d+)/)[1]);
fs.appendFileSync(process.env.PERF_TEST_EVENT_LOG, JSON.stringify({ tool: "hyperfine", repeat, scenario, block, side: name, prepare, command }) + "\\n");
for (let invocation = 0; invocation < warmups + runs; invocation++) {
  if (prepare !== undefined) {
    const prepared = spawnSync(prepare, { shell: true, encoding: "utf8", env: process.env });
    if (prepared.status !== 0) {
      process.stderr.write(prepared.stderr);
      process.exit(prepared.status || 1);
    }
  }
  const stdinFd = inputPath ? fs.openSync(inputPath, "r") : "ignore";
  const stdoutTarget = outputMode === "pipe" ? "pipe" : fs.openSync("/dev/null", "w");
  const measured = spawnSync(command, {
    shell: true,
    encoding: "utf8",
    env: process.env,
    stdio: [stdinFd, stdoutTarget, "pipe"],
  });
  if (typeof stdinFd === "number") fs.closeSync(stdinFd);
  if (typeof stdoutTarget === "number") fs.closeSync(stdoutTarget);
  if (measured.status !== 0) {
    process.stderr.write(measured.stderr);
    process.exit(measured.status || 1);
  }
}
const configured = JSON.parse(fs.readFileSync(process.env.PERF_TEST_TIMINGS, "utf8"));
const perRepeat = (configuredValue) =>
  Array.isArray(configuredValue) ? configuredValue[repeat - 1] : configuredValue;
const milliseconds = floor
  ? (configured.floor?.[name] ?? 1)
  : perRepeat(configured[scenario][name][block - 1]);
const configuredInstructions = floor
  ? configured.instructions?.floor?.[name]
  : perRepeat(configured.instructions?.[scenario]?.[name]?.[block - 1]);
const seconds = milliseconds / 1000;
// The shape of a real Hyperfine 2.0.0 \`--export-json\`: \`command\` is the command line and the
// \`--command-name\` label is \`name\`; every sample is in \`measurements\` and the statistics are in
// \`summary\`, times in seconds with their unit stated. The counters are deterministic stand-ins
// derived from the configured time unless configured outright, and are left out entirely when
// Hyperfine would not report them.
// PERF_TEST_OMIT_COUNTERS=1 omits them everywhere; =scenarios omits them from timed renders only.
const omit = process.env.PERF_TEST_OMIT_COUNTERS;
const counters = omit !== "1" && !(omit === "scenarios" && !floor);
const instructions = configuredInstructions ?? Math.round(milliseconds * 1000000);
const cycles = Math.round(milliseconds * 400000);
const statistic = (number) => ({ count: runs, mean: number, stddev: runs > 1 ? 0 : null, median: number, min: number, max: number });
fs.writeFileSync(output, JSON.stringify({
  schema_version: 2,
  metadata: { hyperfine_version: process.env.PERF_TEST_HYPERFINE_VERSION || "2.0.0", start_time: "2026-10-11T00:00:00Z", platform: { os: "Darwin", architecture: "arm64" } },
  primary_metric: "time_wall_clock",
  results: [{
    command,
    name,
    measurements: Array.from({ length: runs }, () => ({
      time_wall_clock: { value: seconds, unit: "second" },
      ...(counters ? { cpu_cycles: { value: cycles }, instructions: { value: instructions } } : {}),
      exit_code: 0,
    })),
    summary: {
      ...(counters ? { cpu_cycles: statistic(cycles), instructions: statistic(instructions) } : {}),
      time_wall_clock: { unit: "second", ...statistic(seconds) },
    },
  }],
}));
`,
  );

  const defaultTimings = {
    cold: { ref: [10, 10, 10], tip: [9, 9, 9] },
    warm: { ref: [5, 5, 5], tip: [4.8, 4.8, 4.8] },
  };
  fs.writeFileSync(timings, `${JSON.stringify(options.timings ?? defaultTimings)}\n`);

  git(repo, "init", "--quiet");
  git(repo, "config", "user.name", "agent-statusbar Benchmark Test");
  git(repo, "config", "user.email", "benchmark@example.invalid");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "ref state");
  const ref = git(repo, "rev-parse", "HEAD");
  fs.writeFileSync(
    path.join(repo, "render-config.json"),
    `${JSON.stringify({ ...defaultConfig, ...options.ref, ...options.tip, byBun })}\n`,
  );
  fs.writeFileSync(path.join(repo, "tip-marker.txt"), "tip\n");
  if (options.bunVersions) {
    fs.writeFileSync(path.join(repo, ".fake-bun-version"), `${options.bunVersions.tip}\n`);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "tip state");
  if (options.dirtyTip) {
    fs.writeFileSync(path.join(repo, "dirty-marker.txt"), "dirty\n");
  }
  return { repo, ref, fakeBin, pathBin, refBun, eventLog, recordOutput, timings };
}

export function runHarness(
  harness: Harness,
  diagnostic = false,
  provider?: "claude" | "antigravity",
  repeatCount = diagnostic ? 1 : 3,
  overrides: NodeJS.ProcessEnv = {},
  config?: string,
) {
  return runPerfCompare(
    harness,
    [
      ...(diagnostic ? ["--diagnostic"] : []),
      ...(provider ? [`--provider=${provider}`] : []),
      ...(config ? [`--config=${config}`] : []),
      `--repeat=${repeatCount}`,
      harness.ref,
    ],
    overrides,
  );
}

/** perf-compare.sh with these arguments, the harness's fakes, and `PATH` led by a decoy `bun`. */
export function runPerfCompare(
  harness: Harness,
  args: Array<string>,
  overrides: NodeJS.ProcessEnv = {},
) {
  return spawnSync(path.join(harness.repo, "scripts", "perf", "perf-compare.sh"), args, {
    cwd: harness.repo,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${harness.pathBin}:${process.env.PATH ?? ""}`,
      PERF_COMPARE_BUN_BIN: path.join(harness.fakeBin, "bun"),
      PERF_COMPARE_HYPERFINE_BIN: path.join(harness.fakeBin, "hyperfine"),
      PERF_COMPARE_WARMUP_COUNT: "0",
      PERF_COMPARE_RUN_COUNT: "1",
      PERF_COMPARE_SETTLEMENT_TIMEOUT_MS: "20",
      PERF_COMPARE_RECORD_OUTPUT: harness.recordOutput,
      PERF_TEST_EVENT_LOG: harness.eventLog,
      PERF_TEST_REAL_BUN: process.execPath,
      PERF_TEST_TIMINGS: harness.timings,
      ...overrides,
    },
  });
}

export function events(harness: Harness): Array<Record<string, unknown>> {
  if (!fs.existsSync(harness.eventLog)) {
    return [];
  }
  return fs
    .readFileSync(harness.eventLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export const readRecord = (harness: Harness) =>
  JSON.parse(fs.readFileSync(harness.recordOutput, "utf8")) as ComparisonRecord;

export const realRepo = (harness: Harness) => fs.realpathSync(harness.repo);

export const bunAxis = (
  harness: Harness,
  extra: Array<string> = [],
  overrides: NodeJS.ProcessEnv = {},
) => runPerfCompare(harness, [`--bun-ref=${harness.refBun}`, "--repeat=3", ...extra], overrides);

/** What a fake Bun's `build` compiled: which Bun, at which commit, from what, to where. */
interface CompiledEvent {
  bun: string;
  head: string;
  entry: string;
  content: string;
  outfile: string;
}
/** One fake Bun invocation the harness logs: `install`, `build` or `run build`. */
interface BunEvent {
  bun: string;
  cwd: string;
  args: string;
}

export const compiled = (harness: Harness) =>
  events(harness).filter((event) => event.tool === "compiled") as unknown as Array<CompiledEvent>;
export const bunEvents = (harness: Harness) =>
  events(harness).filter((event) => event.tool === "bun") as unknown as Array<BunEvent>;

/** Timings whose counters derive from time: cold 10 vs 9 ms, warm 5 vs 4.8 ms. */
export function defaultBunAxisTimings() {
  return {
    cold: { ref: [10, 10, 10], tip: [9, 9, 9] },
    warm: { ref: [5, 5, 5], tip: [4.8, 4.8, 4.8] },
  };
}
