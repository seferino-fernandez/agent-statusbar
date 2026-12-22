import { tomlSource } from "../helpers/config";
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BLOCK_ORDERS,
  BUN_AXIS_POLICY,
  CLAUDE_COLUMNS,
  COLD_POLICY,
  WARM_POLICY,
  combineBunAxisRepeats,
  combineScenarioRepeats,
  createScenarioResult,
  evaluateScenario,
  hasPublishedGitResult,
  median,
  sideBuildCommand,
  summarizeHyperfineExport,
  waitForPublishedGitResult,
} from "../../scripts/perf/performance-comparison";
import type {
  ComparisonRecord,
  HyperfineDocument,
  ScenarioResult,
  TimingSummary,
} from "../../scripts/perf/performance-comparison";
import {
  buildAntigravityBenchTranscript,
  buildBenchTranscript,
} from "../../scripts/perf/bench-transcript";
import {
  AUTHORED_PERF_CONFIG,
  assertAuthoredResolves,
  loadPayload,
  summarizeTimings,
  transcriptScanNote,
} from "../../scripts/perf/perf-breakdown";
import { ConfigEngine } from "../../src/config/engine";
import { PROVIDER_DEFAULT_PRESETS } from "../../src/providers/defaults";
import { getDefaultPlatformRuntime } from "../../src/platform/platformRuntime";
import { TRANSCRIPT_SCAN_BUDGET_BYTES } from "../../src/session/transcriptCursor";
import { testdata } from "../helpers/fixtures";

const projectRoot = path.resolve(import.meta.dir, "../..");
const temporaryRoots: Array<string> = [];

test("labels transcript scans that exceed the scan budget", () => {
  expect(transcriptScanNote(1024, TRANSCRIPT_SCAN_BUDGET_BYTES)).toBe("");
  expect(transcriptScanNote(TRANSCRIPT_SCAN_BUDGET_BYTES, TRANSCRIPT_SCAN_BUDGET_BYTES)).toBe("");
  // A single toBe against the exact string constrains order; two toContain calls would pass
  // even if the helper interpolated the two numbers in the wrong slots.
  expect(transcriptScanNote(128_838, 65_536)).toBe(" (bounded scan: 65,536 of 128,838 bytes)");
});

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

interface Harness {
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
const HARNESS_BUN_VERSION = "1.4.3";
const PATH_BUN_VERSION = "9.9.9";
const REF_BUN_VERSION = "1.4.2";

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

function git(cwd: string, ...args: Array<string>): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function writeExecutable(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

function createHarness(options: HarnessOptions = {}): Harness {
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

function runHarness(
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
function runPerfCompare(harness: Harness, args: Array<string>, overrides: NodeJS.ProcessEnv = {}) {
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

function events(harness: Harness): Array<Record<string, unknown>> {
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

function timing(meanMs: number): TimingSummary {
  return { meanMs, medianMs: meanMs, stddevMs: 0, minMs: meanMs, maxMs: meanMs, runs: 20 };
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("timed renders are handed the descriptors a statusline really gets, with no shell in the sample", () => {
  // This guards the harness, not the product. Timed through `sh -c 'cd ... && env ... binary
  // statusline < fixture'` with hyperfine's default output, a render sees a regular file on
  // descriptor 0 and `/dev/null` on descriptor 1. `/dev/null` is a character device, so it passes
  // the terminal guard in `src/platform/systemInfo.ts`, and a change that skips building the stdout
  // stream shim when stdout cannot be a terminal measured as +0.051 ms that way while being worth
  // -2.151 ms in the shape Claude Code renders in: a 14% improvement the harness could not see.
  const harness = createHarness();
  const result = runHarness(harness);
  const log = events(harness);
  const timed = log.filter((event) => event.tool === "hyperfine");
  const renders = log.filter((event) => event.tool === "render");

  expect(result.status).toBe(0);
  expect(renders.length).toBeGreaterThan(0);

  // The property that matters is narrower than "is a pipe", and stating it as the narrow thing is
  // what makes the test true for the right reason: descriptor 1 must never be a character device.
  // That is the class `/dev/null` belongs to, and character-device-ness is exactly what the guard
  // in `src/platform/systemInfo.ts` tests, so anything else leaves the guard's branch measurable.
  //
  // Real hyperfine's `--output=pipe` produces a FIFO; a `spawnSync` pipe on macOS is a socketpair.
  // Both are pipes for every purpose here, and pinning either spelling would make this fail on the
  // other platform for no reason anyone cares about.
  expect(renders.every((event) => event.stdout !== "chardev")).toBe(true);
  expect(renders.every((event) => event.stdout === "pipe" || event.stdout === "socket")).toBe(true);

  // Descriptor 0 for a timed render comes from `--input`, which opens the fixture as a file, so
  // "file" here is the proof the flag is being used rather than a redirect the shell would perform.
  const timedRenders = renders.filter((event) => event.stdin === "file");
  expect(timedRenders.length).toBeGreaterThan(0);

  // The command handed to hyperfine is the program and nothing else: no `cd`, no `env` prefix, no
  // redirect. Those three are all a shell would be there for, and a shell in the timed region is a
  // second process in every sample that is not the thing being measured.
  expect(timed.length).toBeGreaterThan(0);
  for (const event of timed) {
    const command = event.command as string;
    expect(command).toContain("statusline");
    expect(command).not.toContain("cd ");
    expect(command).not.toContain("env ");
    expect(command).not.toContain("<");
    expect(command).not.toContain("&&");
  }
});

test("every Claude render is handed COLUMNS=120, as Claude Code passes it", () => {
  // A Claude statusline payload carries no width, so the render resolves one from `COLUMNS`. A
  // harness that handed it none would measure both sides at the 80-column fallback, a layout no
  // Claude render with a terminal gets, and would score any change to the width path as noise.
  const harness = createHarness();
  const result = runHarness(harness, false, "claude", 3, {
    COLUMNS: "77",
    AGENT_STATUSBAR_COLUMNS: "66",
  });
  const renders = events(harness).filter((event) => event.tool === "render");

  expect(result.status).toBe(0);
  expect(renders.length).toBeGreaterThan(0);
  // Whatever the caller's shell exported, every render sees the pinned width and nothing else.
  expect(renders.every((event) => event.columns === String(CLAUDE_COLUMNS))).toBe(true);
  expect(renders.every((event) => event.columnsOverride === null)).toBe(true);
  expect(CLAUDE_COLUMNS).toBe(120);

  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8"));
  expect(record.protocol.columns).toBe(CLAUDE_COLUMNS);
  expect(record.protocol.schemaVersion).toBe("agent-statusbar-statusline-cold-warm/v9");
});

const sorted = (values: Array<number>) => [...values].sort((left, right) => left - right);

const statistic = (values: Array<number>) => {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance =
    values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
  return {
    count: values.length,
    mean,
    // Hyperfine reports no standard deviation for a single sample.
    stddev: values.length > 1 ? Math.sqrt(variance) : null,
    median: sorted(values)[Math.floor(values.length / 2)]!,
    min: Math.min(...values),
    max: Math.max(...values),
  };
};

/**
 * A Hyperfine 2.0.0 `--export-json` document of one result, in the shape a real
 * `hyperfine --style basic --shell none --runs 3 --command-name probe --export-json x.json true`
 * wrote with Homebrew's 2.0.0. Each sample carries every metric as `{ value, unit }` (counters have
 * no unit), and `summary` carries each metric's statistics, with `unit` on the time and memory ones.
 */
function hyperfine2Export(
  options: {
    name?: string;
    command?: string;
    samples?: Array<number>;
    unit?: string;
    counters?: { instructions: Array<number>; cpuCycles: Array<number> } | null;
  } = {},
): HyperfineDocument {
  const samples = options.samples ?? [0.002147083, 0.001560916, 0.001639584];
  const unit = options.unit ?? "second";
  const counters =
    options.counters === undefined
      ? {
          instructions: [7_319_922, 7_049_023, 7_079_133],
          cpuCycles: [3_193_118, 2_720_899, 2_787_028],
        }
      : options.counters;
  const document = {
    schema_version: 2,
    metadata: {
      hyperfine_version: "2.0.0",
      start_time: "2026-10-12T00:18:27Z",
      platform: { os: "Darwin", architecture: "arm64" },
    },
    primary_metric: "time_wall_clock",
    results: [
      {
        command: options.command ?? "'/tmp/agent-statusbar' statusline",
        name: options.name ?? "ref",
        measurements: samples.map((value, index) => ({
          time_wall_clock: { value, unit },
          memory_peak_resident: { value: 1_458_176.0, unit: "byte" },
          ...(counters
            ? {
                cpu_cycles: { value: counters.cpuCycles[index] },
                instructions: { value: counters.instructions[index] },
              }
            : {}),
          exit_code: 0,
        })),
        summary: {
          ...(counters
            ? {
                cpu_cycles: statistic(counters.cpuCycles),
                instructions: statistic(counters.instructions),
              }
            : {}),
          memory_peak_resident: {
            unit: "byte",
            ...statistic([1_458_176.0, 1_458_176.0, 1_474_560.0]),
          },
          time_wall_clock: { unit, ...statistic(samples) },
        },
      },
    ],
  };
  return document;
}

test("a Hyperfine 2 result is matched to its side by name, never by command", () => {
  // Hyperfine 2 puts the real command line in `command` and the `--command-name` label in `name`.
  // A result labelled `tip` is the tip's however its command line reads, so it is refused for `ref`
  // even when its command is literally the string `ref`.
  expect(() =>
    summarizeHyperfineExport(hyperfine2Export({ name: "tip", command: "ref" }), "ref", 3),
  ).toThrow("must contain the ref result");
  expect(summarizeHyperfineExport(hyperfine2Export({ name: "ref" }), "ref", 3).runs).toBe(3);
});

test("a Hyperfine 2 result with a sample count other than the requested runs is rejected", () => {
  expect(() => summarizeHyperfineExport(hyperfine2Export(), "ref", 20)).toThrow(
    "must contain 20 samples",
  );
  expect(() =>
    summarizeHyperfineExport(hyperfine2Export({ samples: [0.002, 0.002] }), "ref", 3),
  ).toThrow("must contain 3 samples");
});

test("Hyperfine 2 wall-clock statistics convert to milliseconds by their stated unit", () => {
  const fromSeconds = summarizeHyperfineExport(
    hyperfine2Export({ samples: [0.0125, 0.0105, 0.0115] }),
    "ref",
    3,
  );
  const fromMilliseconds = summarizeHyperfineExport(
    hyperfine2Export({ samples: [12.5, 10.5, 11.5], unit: "millisecond" }),
    "ref",
    3,
  );
  expect(fromSeconds).toMatchObject({ medianMs: 11.5, minMs: 10.5, maxMs: 12.5, meanMs: 11.5 });
  expect(fromMilliseconds).toEqual(fromSeconds);
  expect(
    summarizeHyperfineExport(
      hyperfine2Export({ samples: [12_500, 10_500, 11_500], unit: "microsecond" }),
      "ref",
      3,
    ).medianMs,
  ).toBe(11.5);
  // A unit this engine does not know is refused rather than read as seconds.
  expect(() => summarizeHyperfineExport(hyperfine2Export({ unit: "fortnight" }), "ref", 3)).toThrow(
    "Unsupported Hyperfine time unit: fortnight",
  );
});

test("a block records Hyperfine 2's median instructions and CPU cycles, or null without them", () => {
  const counted = summarizeHyperfineExport(hyperfine2Export(), "ref", 3);
  expect(counted.medianInstructions).toBe(7_079_133);
  expect(counted.medianCpuCycles).toBe(2_787_028);
  const uncounted = summarizeHyperfineExport(hyperfine2Export({ counters: null }), "ref", 3);
  expect(uncounted.medianInstructions).toBeNull();
  expect(uncounted.medianCpuCycles).toBeNull();
});

test("a Hyperfine other than major version 2 is refused before anything is built", () => {
  // The engine passes Hyperfine 2's flags and reads Hyperfine 2's export, so a
  // Hyperfine 1 is refused outright rather than run, timed, or half-parsed.
  const harness = createHarness();
  const result = runHarness(harness, false, undefined, 3, {
    PERF_TEST_HYPERFINE_VERSION: "1.19.0",
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Hyperfine 1.19.0 found");
  expect(result.stderr).toContain("requires Hyperfine major version 2");
  expect(events(harness)).toEqual([]);
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});

test("a record carries the Hyperfine version and per-block counters that decide nothing", () => {
  const counted = createHarness();
  const countedResult = runHarness(counted);
  const countedRecord = JSON.parse(fs.readFileSync(counted.recordOutput, "utf8")) as {
    protocol: { schemaVersion: string };
    environment: { hyperfineVersion: string };
    scenarios: Record<string, ScenarioResult>;
  };
  expect(countedResult.status).toBe(0);
  expect(countedRecord.protocol.schemaVersion).toBe("agent-statusbar-statusline-cold-warm/v9");
  expect(countedRecord.environment.hyperfineVersion).toBe("2.0.0");
  // The fake derives its counters from the configured time: cold ref is 10 ms, cold tip 9 ms.
  for (const block of countedRecord.scenarios.cold!.blocks) {
    expect(block.ref.medianInstructions).toBe(10_000_000);
    expect(block.ref.medianCpuCycles).toBe(4_000_000);
    expect(block.tip.medianInstructions).toBe(9_000_000);
    expect(block.tip.medianCpuCycles).toBe(3_600_000);
  }

  const uncounted = createHarness();
  const uncountedResult = runHarness(uncounted, false, undefined, 3, {
    PERF_TEST_OMIT_COUNTERS: "1",
  });
  const uncountedRecord = JSON.parse(fs.readFileSync(uncounted.recordOutput, "utf8")) as {
    scenarios: Record<string, ScenarioResult>;
  };
  expect(uncountedResult.status).toBe(countedResult.status);
  for (const name of ["cold", "warm"]) {
    for (const block of uncountedRecord.scenarios[name]!.blocks) {
      for (const side of ["ref", "tip"] as const) {
        expect(block[side].medianInstructions).toBeNull();
        expect(block[side].medianCpuCycles).toBeNull();
      }
    }
    // Report-only: whether Hyperfine reported the counters changes no verdict and no aggregate.
    expect(uncountedRecord.scenarios[name]!.acceptance).toEqual(
      countedRecord.scenarios[name]!.acceptance,
    );
    expect(uncountedRecord.scenarios[name]!.aggregate).toEqual(
      countedRecord.scenarios[name]!.aggregate,
    );
  }
}, 30_000);

test("the record carries a human-readable command line for every timed run", () => {
  // With no shell in the timed command, the argv alone does not say where the render ran or with
  // what, so the record carries a line a human can read and re-run, including the flags that decide
  // the descriptors.
  const harness = createHarness();
  expect(runHarness(harness).status).toBe(0);
  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8")) as {
    protocol: { measuredCommands: Record<string, Record<string, string>> };
  };

  for (const scenario of ["cold", "warm"]) {
    for (const side of ["ref", "tip"]) {
      const described = record.protocol.measuredCommands[scenario]![side]!;
      expect(described).toContain("cd ");
      expect(described).toContain("AGENT_STATUSBAR_CACHE_DIR=");
      expect(described).toContain(`PERF_COMPARE_SIDE='${side}'`);
      expect(described).toContain("statusline");
      expect(described).toContain("--output=pipe");
      expect(described).toContain("--shell=none");
    }
  }
});

test("engine measures cold then warm in exact counterbalanced order and builds each side once", () => {
  const harness = createHarness();
  const result = runHarness(harness);
  const log = events(harness);
  const builds = log.filter((event) => event.tool === "compiled");
  const measured = log.filter((event) => event.tool === "hyperfine");

  expect(result.status).toBe(0);
  expect(builds).toHaveLength(2);
  const oneRepeat = [
    ["cold", 1, "ref"],
    ["cold", 1, "tip"],
    ["cold", 2, "tip"],
    ["cold", 2, "ref"],
    ["cold", 3, "ref"],
    ["cold", 3, "tip"],
    ["warm", 1, "ref"],
    ["warm", 1, "tip"],
    ["warm", 2, "tip"],
    ["warm", 2, "ref"],
    ["warm", 3, "ref"],
    ["warm", 3, "tip"],
  ];
  expect(measured.map(({ scenario, block, side }) => [scenario, block, side])).toEqual([
    ...oneRepeat,
    ...oneRepeat,
    ...oneRepeat,
  ]);
  expect(BLOCK_ORDERS).toEqual([
    ["ref", "tip"],
    ["tip", "ref"],
    ["ref", "tip"],
  ]);
});

/**
 * The hash a Claude record carries: the harness's payload template, then the transcript the render
 * reads, generated here rather than read back from the run.
 */
function claudeFixtureDigest(harness: Harness): string {
  return new Bun.CryptoHasher("sha256")
    .update(fs.readFileSync(path.join(harness.repo, "testdata", "bench", "claude-payload.json")))
    .update(buildBenchTranscript())
    .digest("hex");
}

// Each provider is its own test with one harness run: two acceptance runs in one test need twice a
// single run's time under the same limit, and time out whenever the host is busy.
// Diagnostic mode at one repeat records the same provider, fixture, fixture hash and
// measured commands as an acceptance run, for a third of the work.
test("the claude provider selects its fixture and hands measured commands COLUMNS=120 alone", () => {
  const claudeHarness = createHarness();
  const claudeResult = runHarness(claudeHarness, true, "claude");
  const claudeRecord = JSON.parse(fs.readFileSync(claudeHarness.recordOutput, "utf8"));
  const claudeCommands = Object.values(claudeRecord.protocol.measuredCommands).flatMap((commands) =>
    Object.values(commands as Record<string, string>),
  );
  const canonicalClaudeRepo = fs.realpathSync(claudeHarness.repo);

  expect(claudeResult.status).toBe(0);
  expect(claudeRecord.protocol.provider).toBe("claude");
  expect(claudeRecord.protocol.fixture).toBe(
    path.join(canonicalClaudeRepo, "testdata", "bench", "claude-payload.json"),
  );
  expect(claudeRecord.protocol.fixtureSha256).toBe(claudeFixtureDigest(claudeHarness));
  expect(claudeCommands.every((command) => !command.includes("AGENT_STATUSBAR_COLUMNS="))).toBe(
    true,
  );
  expect(claudeCommands.every((command) => command.includes(" COLUMNS='120'"))).toBe(true);
  expect(claudeCommands.every((command) => !command.includes("GIT_INDEX_FILE="))).toBe(true);
});

test("the claude provider runs from a checkout whose path holds sed metacharacters", () => {
  // `&` and `|` would break a sed splice of the repo root into the fixture's `{{REPO}}`; `$` is
  // last so the fake `bun build`'s double-quoted `$PWD` stays literal.
  const harness = createHarness({ repoName: "a&b|c$" });
  const result = runHarness(harness, true, "claude");

  expect(result.status, result.stderr).toBe(0);
  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8"));
  expect(record.protocol.provider).toBe("claude");
  // Neither hashed input holds the checkout's path, so this checkout records the hash any other does.
  expect(record.protocol.fixtureSha256).toBe(claudeFixtureDigest(harness));
});

test("a Claude payload naming a transcript other than the hashed one is refused before anything is timed", () => {
  const harness = createHarness({
    claudePayload: '{"cwd":"{{REPO}}","transcript_path":"{{REPO}}/another-transcript.jsonl"}\n',
  });
  const result = runHarness(harness, true, "claude");

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Fixture transcript_path must be");
  expect(result.stderr).toContain("/another-transcript.jsonl");
  const ran = events(harness).map((event) => event.tool);
  expect(ran).not.toContain("render");
  expect(ran).not.toContain("hyperfine");
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});

test("the antigravity provider selects its fixture and sets terminal columns and the git index", () => {
  const antigravityHarness = createHarness();
  const antigravityResult = runHarness(antigravityHarness, true, "antigravity");
  const antigravityRecord = JSON.parse(fs.readFileSync(antigravityHarness.recordOutput, "utf8"));
  const antigravityCommands = Object.values(antigravityRecord.protocol.measuredCommands).flatMap(
    (commands) => Object.values(commands as Record<string, string>),
  );

  expect(antigravityResult.status).toBe(0);
  expect(antigravityRecord.protocol.provider).toBe("antigravity");
  expect(antigravityRecord.protocol.fixture).toBe(
    path.join(
      fs.realpathSync(antigravityHarness.repo),
      "testdata",
      "bench",
      "antigravity-payload.json",
    ),
  );
  expect(antigravityRecord.protocol.fixtureSha256).toBe(
    new Bun.CryptoHasher("sha256")
      .update(
        fs.readFileSync(
          path.join(antigravityHarness.repo, "testdata", "bench", "antigravity-payload.json"),
        ),
      )
      .update(buildAntigravityBenchTranscript())
      .digest("hex"),
  );
  expect(
    antigravityCommands.every(
      (command) =>
        command.includes("AGENT_STATUSBAR_COLUMNS='84'") &&
        command.includes("COLUMNS='84'") &&
        command.includes("GIT_INDEX_FILE="),
    ),
  ).toBe(true);
});

/** A completed run's measured commands, and every render it made, from the harness's own logs. */
function configEvidence(harness: Harness) {
  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8")) as ComparisonRecord;
  const commands = Object.values(record.protocol.measuredCommands).flatMap((sides) =>
    Object.values(sides),
  );
  const renderConfigs = events(harness)
    .filter((event) => event.tool === "render")
    .map((event) => event.configFile);
  return { record, commands, renderConfigs };
}

test("--config=authored hands both sides the committed authored-path document", () => {
  // Bare mode sets AGENT_STATUSBAR_CONFIG=/dev/null, so it never times the authored configuration path.
  // Authored mode points every render, seed and timed alike, at the one committed file, and the
  // record says so.
  const harness = createHarness();
  const result = runHarness(harness, false, undefined, 3, {}, "authored");
  const { record, commands, renderConfigs } = configEvidence(harness);
  const committed = path.join(
    fs.realpathSync(harness.repo),
    "testdata",
    "bench",
    "authored-config.toml",
  );

  expect(result.status, result.stderr).toBe(0);
  expect(record.protocol.schemaVersion).toBe("agent-statusbar-statusline-cold-warm/v9");
  expect(record.protocol.config).toBe("authored");
  expect(record.protocol.configFile).toBe("testdata/bench/authored-config.toml");
  expect(commands).toHaveLength(4);
  expect(
    commands.every((command) => command.includes(`AGENT_STATUSBAR_CONFIG='${committed}'`)),
  ).toBe(true);
  expect(renderConfigs.length).toBeGreaterThan(0);
  expect(renderConfigs.every((configFile) => configFile === committed)).toBe(true);
});

test("bare mode is the default and keeps AGENT_STATUSBAR_CONFIG=/dev/null", () => {
  const harness = createHarness();
  const result = runHarness(harness);
  const { record, commands, renderConfigs } = configEvidence(harness);

  expect(result.status, result.stderr).toBe(0);
  expect(record.protocol.config).toBe("bare");
  expect(record.protocol.configFile).toBeUndefined();
  expect(commands.every((command) => command.includes("AGENT_STATUSBAR_CONFIG='/dev/null'"))).toBe(
    true,
  );
  expect(renderConfigs.length).toBeGreaterThan(0);
  expect(renderConfigs.every((configFile) => configFile === "/dev/null")).toBe(true);
});

test("an unsupported --config is refused before anything is built", () => {
  const harness = createHarness();
  const result = runHarness(harness, false, undefined, 3, {}, "nope");

  expect(result.status).toBe(2);
  expect(result.stderr).toContain("Unsupported config: nope");
  expect(events(harness)).toEqual([]);
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});

test("every warm prepare executes exactly one seed before its warmed render", () => {
  const harness = createHarness();
  expect(runHarness(harness).status).toBe(0);
  const log = events(harness);
  const timedWarmStart = log.findIndex(
    (event) => event.tool === "hyperfine" && event.scenario === "warm",
  );
  const timedWarm = log
    .slice(timedWarmStart)
    .filter((event) => event.tool === "render" && event.phase !== "cold");
  expect(timedWarm).toHaveLength(3 * 6 * 2);
  for (let index = 0; index < timedWarm.length; index += 2) {
    expect(timedWarm[index]?.phase).toBe("seed");
    expect(timedWarm[index + 1]?.phase).toBe("warm");
    expect(timedWarm[index]?.side).toBe(timedWarm[index + 1]?.side);
  }
});

test("a published current-generation result settles the seed", () => {
  const currentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "current-settlement-"));
  const looseRoot = fs.mkdtempSync(path.join(os.tmpdir(), "loose-settlement-"));
  temporaryRoots.push(currentRoot, looseRoot);
  const container = path.join(currentRoot, "key");
  fs.mkdirSync(container);
  fs.writeFileSync(path.join(container, "2.claim"), "owner");
  fs.writeFileSync(
    path.join(container, "2.00000000-0000-4000-8000-000000000001.result.json"),
    "{}",
  );
  // A bare file directly under the reading is the layout from before the store: it is not an
  // entry, and must not be mistaken for one.
  fs.writeFileSync(path.join(looseRoot, "key.json"), "{}");

  expect(hasPublishedGitResult(currentRoot)).toBe(true);
  expect(hasPublishedGitResult(looseRoot)).toBe(false);
  const harness = createHarness({ ref: { settlement: "current" }, tip: { settlement: "current" } });
  expect(runHarness(harness).status).toBe(0);
});

test("an older result removed after it was listed does not stop a newer one from settling", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pruned-settlement-"));
  temporaryRoots.push(root);
  const refresh = path.join(root, "key");
  fs.mkdirSync(refresh);
  // A dangling link is listed but has nothing to stat, as a file removed in between has.
  fs.symlinkSync(
    path.join(root, "gone"),
    path.join(refresh, "1.00000000-0000-4000-8000-000000000001.result.json"),
  );
  fs.writeFileSync(path.join(refresh, "2.claim"), "owner");
  fs.writeFileSync(path.join(refresh, "2.00000000-0000-4000-8000-000000000002.result.json"), "{}");

  expect(hasPublishedGitResult(root)).toBe(true);
});

test("claim/owner-only state, stale generations, directories, and timeout never settle", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "negative-settlement-"));
  temporaryRoots.push(root);
  const refresh = path.join(root, "key");
  fs.mkdirSync(refresh);
  fs.writeFileSync(path.join(refresh, "1.00000000-0000-4000-8000-000000000001.result.json"), "{}");
  fs.writeFileSync(path.join(refresh, "2.claim"), "owner");
  fs.writeFileSync(path.join(refresh, "2.00000000-0000-4000-8000-000000000001.owner"), "owner");
  expect(hasPublishedGitResult(root)).toBe(false);
  let clock = 0;
  expect(
    waitForPublishedGitResult(
      root,
      5,
      () => clock,
      (milliseconds) => {
        clock += milliseconds;
      },
    ),
  ).toBe(false);

  const harness = createHarness({ ref: { settlement: "claim-owner" } });
  const result = runHarness(harness);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("claim/owner-only state is not settled");
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});

for (const phase of ["cold", "seed", "warm"] as const) {
  test(`${phase} output mismatch is non-comparable and records nothing`, () => {
    const harness = createHarness({ tip: { [phase]: `different ${phase}\\n` } });
    const result = runHarness(harness);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${phase === "warm" ? "warmed" : phase} output mismatch`);
    expect(fs.existsSync(harness.recordOutput)).toBe(false);
    expect(events(harness).some((event) => event.tool === "hyperfine")).toBe(false);
  });
}

test("normal mode refuses a dirty tip before build or timing", () => {
  const harness = createHarness({ dirtyTip: true });
  const result = runHarness(harness);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(
    "dirty; refusing an acceptance comparison before build or timing",
  );
  expect(events(harness)).toEqual([]);
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});

test("acceptance mode rejects fewer than three repeats before build or timing", () => {
  const harness = createHarness();
  const result = runHarness(harness, false, undefined, 2);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(
    "Acceptance comparisons require --repeat=3 or greater; received --repeat=2",
  );
  expect(events(harness)).toEqual([]);
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});

test("explicit diagnostic mode runs both scenarios but never records acceptance", () => {
  const harness = createHarness({ dirtyTip: true });
  const result = runHarness(harness, true);
  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8"));
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Diagnostic only (not acceptance)");
  expect(record.classification).toBe("diagnostic-only");
  expect(record.diagnosticReasons).toEqual(["explicit diagnostic mode", "tip worktree is dirty"]);
  expect(Object.keys(record.scenarios)).toEqual(["cold", "warm"]);
});

test("cold policy retains shipped thresholds independently of warm policy", () => {
  expect(COLD_POLICY.improvement.minimumMs).toBe(0.25);
  expect(COLD_POLICY.regressionAttention).toEqual({
    minimumPercent: 5,
    minimumMs: 0.5,
    requiresBoth: true,
  });
  expect(
    evaluateScenario(
      { deltaMs: -0.25, deltaPercent: -3 },
      [{ deltaMs: -1 }, { deltaMs: -1 }, { deltaMs: -1 }],
      COLD_POLICY,
    ).repeatableImprovement,
  ).toBe(false);
  expect(
    evaluateScenario(
      { deltaMs: -0.251, deltaPercent: -3 },
      [{ deltaMs: -1 }, { deltaMs: -1 }, { deltaMs: -1 }],
      COLD_POLICY,
    ).repeatableImprovement,
  ).toBe(true);
  expect(
    evaluateScenario({ deltaMs: 0.5, deltaPercent: 5 }, [{ deltaMs: -1 }], COLD_POLICY)
      .regressionNeedsAttention,
  ).toBe(true);
});

const repeatFor = (first: number, second: number, third: number) =>
  createScenarioResult("cold", [
    { order: ["ref", "tip"], ref: timing(10), tip: timing(10 + first) },
    { order: ["tip", "ref"], ref: timing(10), tip: timing(10 + second) },
    { order: ["ref", "tip"], ref: timing(10), tip: timing(10 + third) },
  ]);

test("collecting more repeats can never turn an agreed verdict into no verdict", () => {
  // The property, not an instance of it. A rule that gates on a *range* fails this, because range
  // is the one dispersion statistic that grows without bound with sample count: under such a rule
  // `--repeat=5` is strictly harder to get an answer out of than `--repeat=3`, which punishes
  // measuring more carefully. A fixed-numbers test catches one case; only this catches the shape of
  // the mistake.
  //
  // The repeats below all agree in direction and disagree wildly in magnitude: exactly the input a
  // range rule rejects and a sign rule accepts.
  const agreeing = [
    repeatFor(-1, -6, -0.5),
    repeatFor(-7, -2, -0.25),
    repeatFor(-3, -9, -0.75),
    repeatFor(-8, -12, -0.5),
    repeatFor(-9, -15, -2),
  ];

  // Growing the evidence one repeat at a time, the verdict must never degrade to inconclusive.
  for (let count = 1; count <= agreeing.length; count += 1) {
    const combined = combineScenarioRepeats(agreeing.slice(0, count));
    expect(combined.acceptance.inconclusive).toBe(false);
    expect(combined.acceptance.repeatableImprovement).toBe(true);
  }

  // And the range these deltas span is enormous next to the median, which is what makes the check
  // above meaningful rather than vacuous: a range rule calls this input inconclusive.
  const five = combineScenarioRepeats(agreeing);
  expect(five.aggregate.repeatDeltaRangeMs).toBeGreaterThan(Math.abs(five.aggregate.deltaMs));

  // The converse still holds: genuine disagreement is still inconclusive, however much of it there
  // is. Sign agreement is not a rule that always says yes.
  const disagreeing = [repeatFor(-2, -2, -2), repeatFor(3, 3, 3), repeatFor(-2, -2, -2)];
  expect(combineScenarioRepeats(disagreeing).acceptance.inconclusive).toBe(true);
});

const repeatWithDelta = (deltaMs: number) =>
  createScenarioResult(
    "cold",
    BLOCK_ORDERS.map((order) => ({ order, ref: timing(10), tip: timing(10 + deltaMs) })),
  );

test("an even count's median averages the two middle values, and its representative ran first", () => {
  expect(median([1, 2, 3, 4])).toBe(2.5);
  expect(median([-3, -3, -3, 4, 4, 4])).toBe(0.5);
  expect(median([3, 1, 2])).toBe(2);

  // The median 2.5 is no repeat's delta, so the representative is whichever of 2 and 3 ran first.
  for (const [runOrder, representativeDeltaMs] of [
    [[1, 2, 3, 4], 2],
    [[1, 3, 2, 4], 3],
  ] as const) {
    const repeats = runOrder.map(repeatWithDelta);
    const combined = combineScenarioRepeats(repeats);
    expect(combined.aggregate.deltaMs).toBe(2.5);
    expect(combined.blocks).toBe(repeats[runOrder.indexOf(representativeDeltaMs)]!.blocks);
  }
});

test("warm thresholds are strict for improvement and require two of three slower blocks for regression", () => {
  const allFaster = [{ deltaMs: -0.2 }, { deltaMs: -0.2 }, { deltaMs: -0.2 }];
  expect(
    evaluateScenario({ deltaMs: -0.1, deltaPercent: -3 }, allFaster, WARM_POLICY)
      .repeatableImprovement,
  ).toBe(false);
  expect(
    evaluateScenario({ deltaMs: -0.101, deltaPercent: -3 }, allFaster, WARM_POLICY)
      .repeatableImprovement,
  ).toBe(true);
  // A neutral block among faster ones is an improvement, not a disqualification, for the same
  // reason a zero block is not sign disagreement: a measurement that came out level is not evidence
  // against. Pooled across three repeats, a strictly-faster rule would demand nine consecutive
  // strict wins where a single repeat needs three.
  expect(
    evaluateScenario(
      { deltaMs: -0.2, deltaPercent: -3 },
      [{ deltaMs: -0.2 }, { deltaMs: 0 }, { deltaMs: -0.2 }],
      WARM_POLICY,
    ).repeatableImprovement,
  ).toBe(true);
  expect(
    evaluateScenario(
      { deltaMs: 0.2, deltaPercent: 10 },
      [{ deltaMs: 0.2 }, { deltaMs: 0 }, { deltaMs: 0 }],
      WARM_POLICY,
    ).regressionNeedsAttention,
  ).toBe(false);
  expect(
    evaluateScenario(
      { deltaMs: 0.2, deltaPercent: 10 },
      [{ deltaMs: 0.2 }, { deltaMs: 0.1 }, { deltaMs: 0 }],
      WARM_POLICY,
    ).regressionNeedsAttention,
  ).toBe(true);
  expect(
    evaluateScenario(
      { deltaMs: 0.19, deltaPercent: 20 },
      [{ deltaMs: 0.19 }, { deltaMs: 0.1 }, { deltaMs: 0 }],
      WARM_POLICY,
    ).regressionNeedsAttention,
  ).toBe(false);
  expect(
    evaluateScenario(
      { deltaMs: 0.3, deltaPercent: 9.99 },
      [{ deltaMs: 0.3 }, { deltaMs: 0.2 }, { deltaMs: 0.1 }],
      WARM_POLICY,
    ).regressionNeedsAttention,
  ).toBe(false);
});

test("scenario aggregation uses the paired median rather than independent medians", () => {
  const result = createScenarioResult("warm", [
    { order: ["ref", "tip"], ref: timing(10), tip: timing(10.3) },
    { order: ["tip", "ref"], ref: timing(100), tip: timing(50) },
    { order: ["ref", "tip"], ref: timing(20), tip: timing(90) },
  ]);
  expect(result.blocks.map((block) => block.deltaMs)).toEqual([0.3, -50, 70]);
  expect(result.aggregate).toEqual({
    refMedianMs: 20,
    tipMedianMs: 50,
    deltaMs: 0.3,
    absoluteDeltaMs: 0.3,
    deltaPercent: 3,
    blockDeltaSpreadMs: 120,
    perRunDeltaMs: [0.3],
    repeatDeltaMinMs: 0.3,
    repeatDeltaMaxMs: 0.3,
    repeatDeltaRangeMs: 0,
  });
});

test("a wide repeat range does not bury a regression every single block agreed on", () => {
  // Every one of the nine blocks is slower, by between 1 ms and 9 ms, across three repeats. A range
  // rule calls that inconclusive, because the repeat range (8) exceeds the median delta (2), and
  // range grows with sample count, so the more repeats are collected the more certainly it reports
  // nothing: a 20% slowdown that every measurement agrees on would exit 0 as noise.
  //
  // Sign agreement reads the same numbers as what they are: nothing disagrees, so it is a verdict,
  // and 2 ms at 20% clears cold's 0.5 ms and 5% thresholds, so it needs attention and exits 1. The
  // range is recorded, because it describes the run usefully, but it decides nothing.
  const harness = createHarness({
    timings: {
      cold: {
        ref: [
          [10, 10, 10],
          [10, 10, 10],
          [10, 10, 10],
        ],
        tip: [
          [11, 19, 12],
          [11, 19, 12],
          [11, 19, 12],
        ],
      },
      warm: { ref: [5, 5, 5], tip: [4.8, 4.8, 4.8] },
    },
  });
  const result = runHarness(harness, true, undefined, 3);
  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8"));
  const cold = record.scenarios.cold;

  expect(record.protocol.repeatCount).toBe(3);
  expect(cold.aggregate.perRunDeltaMs).toEqual([1, 9, 2]);
  expect(cold.aggregate.repeatDeltaMinMs).toBe(1);
  expect(cold.aggregate.repeatDeltaMaxMs).toBe(9);
  expect(cold.aggregate.repeatDeltaRangeMs).toBe(8);
  expect(cold.aggregate.deltaMs).toBe(2);
  expect(cold.acceptance.inconclusive).toBe(false);
  expect(cold.acceptance.regressionNeedsAttention).toBe(true);
  expect(result.status).toBe(1);
});

test("a repeat that lands on exactly zero does not make a real improvement inconclusive", () => {
  // A sign check that counts `Math.sign(0)` as a third sign reads one dead-neutral repeat among two
  // clearly faster ones as disagreement.
  //
  // This pins both halves of the answer to that. Only a strictly positive block alongside a
  // strictly negative one is disagreement, so the three zero blocks do not make this inconclusive;
  // and `requiresAllBlocksFaster` asks that no block was *slower* rather than that all nine were
  // strictly faster, so the same three zeros do not demote a real improvement to neutral either.
  // Two clearly faster runs and one neutral one is an improvement, not a coin flip.
  const harness = createHarness({
    timings: {
      cold: {
        ref: [
          [10, 10, 10],
          [10, 10, 10],
          [10, 10, 10],
        ],
        // Indexed [block][repeat]: every block is 8 in the first two repeats and 10 in the third,
        // so the per-run deltas are -2, -2 and exactly 0.
        tip: [
          [8, 8, 10],
          [8, 8, 10],
          [8, 8, 10],
        ],
      },
      warm: { ref: [5, 5, 5], tip: [4.8, 4.8, 4.8] },
    },
  });
  const result = runHarness(harness);
  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8"));
  const cold = record.scenarios.cold;

  expect(result.status).toBe(0);
  expect(cold.aggregate.perRunDeltaMs).toEqual([-2, -2, 0]);
  expect(cold.aggregate.repeatDeltaRangeMs).toBe(2);
  expect(cold.aggregate.deltaMs).toBe(-2);
  expect(cold.acceptance.inconclusive).toBe(false);
  expect(cold.acceptance.repeatableImprovement).toBe(true);
});

test("blocks that disagree about which side is faster are inconclusive and exit successfully", () => {
  const harness = createHarness({
    timings: {
      cold: { ref: [10, 10, 10], tip: [10, 10, 10] },
      warm: { ref: [5, 5, 5], tip: [6, 5.5, 4.6] },
    },
  });
  const result = runHarness(harness);
  const warm = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8")).scenarios.warm;

  expect(result.status).toBe(0);
  expect(warm.aggregate.deltaMs).toBe(0.5);
  expect(warm.aggregate.blockDeltaSpreadMs).toBe(1.4);
  expect(warm.acceptance.inconclusive).toBe(true);
  expect(warm.acceptance.repeatableImprovement).toBe(false);
  expect(warm.acceptance.regressionNeedsAttention).toBe(false);
  expect(result.stdout).toContain("inconclusive");
});

test("a clean regression writes its acceptance record before the command fails", () => {
  const harness = createHarness({
    timings: {
      cold: { ref: [10, 10, 10], tip: [10, 10, 10] },
      warm: { ref: [5, 5, 5], tip: [5.5, 5.5, 5] },
    },
  });
  const result = runHarness(harness);
  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8"));
  expect(result.status).toBe(1);
  expect(record.classification).toBe("acceptance");
  expect(record.scenarios.cold.acceptance.regressionNeedsAttention).toBe(false);
  expect(record.scenarios.warm.acceptance.regressionNeedsAttention).toBe(true);
  expect(result.stdout).toContain("needs attention");
});

const readRecord = (harness: Harness) =>
  JSON.parse(fs.readFileSync(harness.recordOutput, "utf8")) as ComparisonRecord;

const realRepo = (harness: Harness) => fs.realpathSync(harness.repo);

const bunAxis = (harness: Harness, extra: Array<string> = [], overrides: NodeJS.ProcessEnv = {}) =>
  runPerfCompare(harness, [`--bun-ref=${harness.refBun}`, "--repeat=3", ...extra], overrides);

const counted = (instructions: number): TimingSummary => ({
  ...timing(10),
  medianInstructions: instructions,
  medianCpuCycles: null,
});

const repeat = (tips: [number, number, number]) =>
  createScenarioResult(
    "warm",
    BLOCK_ORDERS.map((order, index) => ({
      order,
      ref: counted(1_000_000),
      tip: counted(tips[index]!),
    })),
  );

const warmRepeat = (tip: number) =>
  createScenarioResult(
    "warm",
    BLOCK_ORDERS.map((order) => ({ order, ref: counted(1_000_000), tip: counted(tip) })),
  );

describe("the build path and the Bun axis", () => {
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
  const compiled = (harness: Harness) =>
    events(harness).filter((event) => event.tool === "compiled") as unknown as Array<CompiledEvent>;
  const bunEvents = (harness: Harness) =>
    events(harness).filter((event) => event.tool === "bun") as unknown as Array<BunEvent>;

  test("PERF_COMPARE_BUN_BIN compiles both sides; the bun on PATH is never invoked to build", () => {
    // `bun run build` runs package.json's script in a shell, where its `bun build` is whichever bun
    // PATH finds first, so the Bun a comparison selected would not control the compile. Here PATH
    // leads with a different fake Bun, and it must not build anything.
    const harness = createHarness();
    const result = runHarness(harness);
    const record = readRecord(harness);
    const builds = compiled(harness);

    expect(result.status, result.stderr).toBe(0);
    expect(builds).toHaveLength(2);
    expect(builds.every((build) => build.bun === "harness")).toBe(true);
    expect(bunEvents(harness).filter((event) => event.bun === "path")).toEqual([]);
    expect(bunEvents(harness).some((event) => event.args === "run build")).toBe(false);
    // The script's own codesign step ran after each build, in each side's tree.
    const signed = events(harness).filter((event) => event.tool === "codesign");
    expect(signed.map((event) => event.args)).toEqual([
      "--force --sign - dist/agent-statusbar",
      "--force --sign - dist/agent-statusbar",
    ]);
    expect(signed[1]!.cwd).toBe(realRepo(harness));
    // The record says which Bun built each side, and the commands are the ones that ran.
    const harnessBun = path.join(harness.fakeBin, "bun");
    expect(record.protocol.axis).toBe("commit");
    expect(record.executables.refBunVersion).toBe(HARNESS_BUN_VERSION);
    expect(record.executables.tipBunVersion).toBe(HARNESS_BUN_VERSION);
    expect(record.environment.bunVersion).toBe(Bun.version);
    expect(record.runtimeFloor).toBeUndefined();
    expect(record.protocol.floorBuildCommands).toBeUndefined();
    for (const side of ["ref", "tip"] as const) {
      expect(record.protocol.buildCommands[side]).toContain(
        `&& '${harnessBun}' build src/main.ts --compile --minify --outfile=dist/agent-statusbar && codesign`,
      );
    }
  });

  const argsFor = (buildScript?: string) => {
    const harness = createHarness({ buildScript });
    expect(runHarness(harness, true).status).toBe(0);
    return bunEvents(harness)
      .filter((event) => event.args.startsWith("build "))
      .map((event) => event.args);
  };

  test("the build flags are read from each side's own package.json build script", () => {
    expect(argsFor()).toEqual([
      "build src/main.ts --compile --minify --outfile=dist/agent-statusbar",
      "build src/main.ts --compile --minify --outfile=dist/agent-statusbar",
    ]);
    const changed =
      "bun build src/main.ts --compile --bytecode --compile-jit-policy=16 --outfile=dist/agent-statusbar";
    expect(argsFor(changed)).toEqual([
      "build src/main.ts --compile --bytecode --compile-jit-policy=16 --outfile=dist/agent-statusbar",
      "build src/main.ts --compile --bytecode --compile-jit-policy=16 --outfile=dist/agent-statusbar",
    ]);
  }, 30_000);

  test("a build script that does not begin with `bun build ` is refused before any build", () => {
    const script = "bun run build:js && bun run build:compile";
    const harness = createHarness({ buildScript: script });
    const result = runHarness(harness);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("scripts.build must begin with `bun build `");
    expect(result.stderr).toContain(JSON.stringify(script));
    expect(events(harness)).toEqual([]);
    expect(fs.existsSync(harness.recordOutput)).toBe(false);
  });

  test("sideBuildCommand swaps only the leading bun, and the floor swaps entrypoint and outfile", () => {
    const script =
      "bun build src/main.ts --compile --outfile=dist/agent-statusbar && codesign --force --sign - dist/agent-statusbar";
    expect(sideBuildCommand(script, "/opt/bun 1.4/bun")).toBe(
      "'/opt/bun 1.4/bun' build src/main.ts --compile --outfile=dist/agent-statusbar && codesign --force --sign - dist/agent-statusbar",
    );
    expect(
      sideBuildCommand(script, "/b/bun", { source: "/t/empty.ts", binary: "/t/ref/floor" }),
    ).toBe(
      "'/b/bun' build '/t/empty.ts' --compile --outfile='/t/ref/floor' && codesign --force --sign - '/t/ref/floor'",
    );
    expect(() => sideBuildCommand("bunx build src/main.ts", "/b/bun")).toThrow(
      "must begin with `bun build `",
    );
    expect(() => sideBuildCommand(undefined, "/b/bun")).toThrow("found null");
    expect(() =>
      sideBuildCommand("bun build src/main.ts --outfile=out/hud", "/b/bun", {
        source: "/t/empty.ts",
        binary: "/t/floor",
      }),
    ).toThrow("never names dist/agent-statusbar");
  });

  test("commit-axis builds that report different Bun versions refuse, naming both, and record nothing", () => {
    const harness = createHarness({ bunVersions: { ref: "1.4.2", tip: "1.4.3" } });
    const result = runHarness(harness);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "The ref build would use Bun 1.4.2 and the tip build Bun 1.4.3; a commit-axis comparison needs one Bun on both sides",
    );
    expect(compiled(harness)).toEqual([]);
    expect(fs.existsSync(harness.recordOutput)).toBe(false);
  });

  test("--bun-ref builds HEAD on both sides, ref with the given Bun and tip with the harness Bun", () => {
    const harness = createHarness({
      timings: { ...defaultBunAxisTimings(), floor: { ref: 2, tip: 1.5 } },
    });
    const head = git(harness.repo, "rev-parse", "HEAD");
    const result = bunAxis(harness);
    const record = readRecord(harness);
    const builds = compiled(harness);
    const renders = builds.filter((build) => build.entry === "src/main.ts");
    const floors = builds.filter((build) => build.entry !== "src/main.ts");

    expect(result.status, result.stderr).toBe(0);
    // Both renders compiled the same commit; the tip in the checkout itself.
    expect(renders.map((build) => [build.bun, build.head])).toEqual([
      ["ref", head],
      ["harness", head],
    ]);
    expect(
      bunEvents(harness).find(
        (event) => event.bun === "harness" && event.args.startsWith("build src/main.ts"),
      )?.cwd,
    ).toBe(realRepo(harness));
    expect(bunEvents(harness).filter((event) => event.bun === "path")).toEqual([]);
    // install runs on the harness Bun on both sides.
    expect(
      bunEvents(harness)
        .filter((event) => event.args.startsWith("install"))
        .map((event) => event.bun),
    ).toEqual(["harness", "harness"]);
    expect(record.protocol.axis).toBe("bun");
    expect(record.ref.requested).toBe("HEAD");
    expect(record.ref.commit).toBe(head);
    expect(record.tip.commit).toBe(head);
    expect(record.executables.refBunVersion).toBe(REF_BUN_VERSION);
    expect(record.executables.tipBunVersion).toBe(HARNESS_BUN_VERSION);
    expect(record.environment.bunVersion).toBe(Bun.version);
    expect(record.protocol.buildCommands.ref).toContain(`'${harness.refBun}' build src/main.ts`);
    expect(record.protocol.buildCommands.tip).toContain(
      `'${path.join(harness.fakeBin, "bun")}' build src/main.ts`,
    );

    // The runtime floor: an empty program, compiled by each side's own Bun with that side's flags
    // and codesign step, timed, and recorded beside the verdict it does not enter.
    expect(floors.map((build) => [build.bun, build.content])).toEqual([
      ["ref", "0;"],
      ["harness", "0;"],
    ]);
    expect(floors.every((build) => build.outfile.endsWith("/runtime-floor"))).toBe(true);
    const signed = events(harness)
      .filter((event) => event.tool === "codesign")
      .map((event) => event.args as string);
    expect(signed.filter((args) => args.endsWith("/runtime-floor"))).toHaveLength(2);
    expect(record.runtimeFloor).toEqual({
      ref: { medianMs: 2, medianInstructions: 2_000_000 },
      tip: { medianMs: 1.5, medianInstructions: 1_500_000 },
    });
    expect(record.protocol.floorBuildCommands!.ref).toContain(
      `'${harness.refBun}' build '${floors[0]!.entry}' --compile --minify --outfile='${floors[0]!.outfile}' && codesign`,
    );
    const floorTimed = events(harness).filter(
      (event) => event.tool === "hyperfine" && event.scenario === "floor",
    );
    expect(floorTimed.map((event) => event.side)).toEqual(["ref", "tip"]);
  }, 30_000);

  test("--bun-ref with a commit other than HEAD builds both sides from detached worktrees of it", () => {
    const harness = createHarness();
    const result = bunAxis(harness, [harness.ref]);
    const record = readRecord(harness);
    const renders = compiled(harness).filter((build) => build.entry === "src/main.ts");
    const renderBuilds = bunEvents(harness).filter((event) =>
      event.args.startsWith("build src/main.ts"),
    );

    expect(result.status, result.stderr).toBe(0);
    expect(renders.map((build) => [build.bun, build.head])).toEqual([
      ["ref", harness.ref],
      ["harness", harness.ref],
    ]);
    expect(renderBuilds.every((event) => event.cwd !== realRepo(harness))).toBe(true);
    expect(record.ref.commit).toBe(harness.ref);
    expect(record.tip.commit).toBe(harness.ref);
  }, 30_000);

  test("--bun-ref that is not an executable reporting a Bun version exits nonzero before any build", () => {
    const harness = createHarness();
    const notExecutable = path.join(path.dirname(harness.refBun), "not-executable");
    fs.writeFileSync(notExecutable, "#!/bin/sh\necho 1.4.2\n", { mode: 0o644 });
    const notBun = path.join(path.dirname(harness.refBun), "not-bun");
    writeExecutable(notBun, "#!/bin/sh\necho hello\n");
    for (const candidate of [notExecutable, notBun, path.dirname(harness.refBun), "/no/such/bun"]) {
      const result = runPerfCompare(harness, [`--bun-ref=${candidate}`, "--repeat=3"]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(
        `--bun-ref=${candidate} is not an executable that reports a Bun version; refusing before build or timing.`,
      );
    }
    expect(events(harness)).toEqual([]);
    expect(fs.existsSync(harness.recordOutput)).toBe(false);
  });

  test("--bun-ref composes with --provider, --config, --repeat and --diagnostic as the commit axis does", () => {
    const harness = createHarness({ dirtyTip: true });
    const acceptance = bunAxis(harness, ["--provider=claude"]);
    expect(acceptance.status).toBe(2);
    expect(acceptance.stderr).toContain("Tip worktree is dirty");
    const tooFew = runPerfCompare(harness, [`--bun-ref=${harness.refBun}`, "--repeat=2"]);
    expect(tooFew.status).toBe(2);
    expect(tooFew.stderr).toContain("Acceptance comparisons require --repeat=3 or greater");

    const result = runPerfCompare(harness, [
      `--bun-ref=${harness.refBun}`,
      "--diagnostic",
      "--provider=claude",
      "--config=authored",
      "--repeat=2",
    ]);
    const record = readRecord(harness);
    expect(result.status, result.stderr).toBe(0);
    expect(record.classification).toBe("diagnostic-only");
    expect(record.protocol.axis).toBe("bun");
    expect(record.protocol.provider).toBe("claude");
    expect(record.protocol.columns).toBe(CLAUDE_COLUMNS);
    expect(record.protocol.config).toBe("authored");
    expect(record.protocol.repeatCount).toBe(2);
    expect(record.scenarios.cold.instructions!.blockDeltaPercents).toHaveLength(6);
  }, 30_000);

  // Per-block instruction counts, ref 1,000,000 throughout, and wall times chosen to point the
  // other way from each instruction verdict, so a wall-time verdict would be the wrong one.
  const verdictCases = [
    {
      name: "a median per-block delta of -1.5% is an improvement",
      tipInstructions: [985_000, 970_000, 999_000],
      tipMs: 20,
      deltaPercent: -1.5,
      improvement: true,
      regression: false,
      status: 0,
    },
    {
      name: "+1.5% is a regression, which is recorded and exits nonzero",
      tipInstructions: [1_015_000, 1_030_000, 1_001_000],
      tipMs: 5,
      deltaPercent: 1.5,
      improvement: false,
      regression: true,
      status: 1,
    },
    {
      name: "-0.5% is neutral",
      tipInstructions: [995_000, 990_000, 999_900],
      tipMs: 20,
      deltaPercent: -0.5,
      improvement: false,
      regression: false,
      status: 0,
    },
  ];
  for (const verdict of verdictCases) {
    test(`Bun-axis verdict: ${verdict.name}; wall time does not change it`, () => {
      const harness = createHarness({
        timings: {
          cold: { ref: [10, 10, 10], tip: [verdict.tipMs, verdict.tipMs, verdict.tipMs] },
          warm: { ref: [10, 10, 10], tip: [verdict.tipMs, verdict.tipMs, verdict.tipMs] },
          instructions: {
            cold: { ref: [1_000_000, 1_000_000, 1_000_000], tip: verdict.tipInstructions },
            warm: { ref: [1_000_000, 1_000_000, 1_000_000], tip: verdict.tipInstructions },
          },
        },
      });
      const result = bunAxis(harness);
      const record = readRecord(harness);

      expect(result.status, result.stderr).toBe(verdict.status);
      expect(record.classification).toBe("acceptance");
      expect(record.protocol.axis).toBe("bun");
      for (const name of ["cold", "warm"] as const) {
        const scenario = record.scenarios[name];
        expect(scenario.instructions!.blockDeltaPercents).toHaveLength(9);
        expect(scenario.instructions!.deltaPercent).toBe(verdict.deltaPercent);
        expect(scenario.acceptance.policy).toEqual(BUN_AXIS_POLICY);
        expect(scenario.acceptance.repeatableImprovement).toBe(verdict.improvement);
        expect(scenario.acceptance.regressionNeedsAttention).toBe(verdict.regression);
        expect(scenario.acceptance.inconclusive).toBeUndefined();
        // The wall-time aggregate is still computed and recorded as on the commit axis.
        expect(scenario.aggregate.deltaMs).toBe(verdict.tipMs - 10);
      }
      const label = verdict.regression
        ? "regression"
        : verdict.improvement
          ? "improvement"
          : "neutral";
      expect(result.stdout).toContain(`; ${label} (paired wall delta median`);
    }, 30_000);
  }

  test("combineBunAxisRepeats takes the median over every block of every repeat", () => {
    // Nine block deltas: -5, -4, -3 / -2, +0.5, +0.6 / +0.7, +0.8, +0.9. The median is +0.5 and
    // neutral, though the first repeat on its own would have read as an improvement.
    const combined = combineBunAxisRepeats([
      repeat([950_000, 960_000, 970_000]),
      repeat([980_000, 1_005_000, 1_006_000]),
      repeat([1_007_000, 1_008_000, 1_009_000]),
    ]);
    expect(combined.instructions).toEqual({
      blockDeltaPercents: [-5, -4, -3, -2, 0.5, 0.6, 0.7, 0.8, 0.9],
      deltaPercent: 0.5,
    });
    expect(combined.acceptance.repeatableImprovement).toBe(false);
    expect(combined.acceptance.regressionNeedsAttention).toBe(false);
    // Exactly the threshold is not beyond it, either way: both are neutral.
    const atThreshold = combineBunAxisRepeats([repeat([990_000, 990_000, 990_000])]);
    expect(atThreshold.instructions!.deltaPercent).toBe(-1);
    expect(atThreshold.acceptance.repeatableImprovement).toBe(false);
    expect(atThreshold.acceptance.regressionNeedsAttention).toBe(false);
    const atRegressionThreshold = combineBunAxisRepeats([
      repeat([1_010_000, 1_010_000, 1_010_000]),
    ]);
    expect(atRegressionThreshold.instructions!.deltaPercent).toBe(1);
    expect(atRegressionThreshold.acceptance.regressionNeedsAttention).toBe(false);
    expect(atRegressionThreshold.acceptance.repeatableImprovement).toBe(false);
    expect(() =>
      combineBunAxisRepeats([
        createScenarioResult(
          "cold",
          BLOCK_ORDERS.map((order) => ({ order, ref: timing(10), tip: timing(10) })),
        ),
      ]),
    ).toThrow("Hyperfine reported no instructions for the cold ref block 1");
  });

  test("combineBunAxisRepeats averages the two middle block deltas of an even count", () => {
    expect(
      combineBunAxisRepeats([warmRepeat(970_000), warmRepeat(1_040_000)]).instructions,
    ).toEqual({
      blockDeltaPercents: [-3, -3, -3, 4, 4, 4],
      deltaPercent: 0.5,
    });
    // The upper middle value, +1.5%, would be beyond the threshold; the median, +0.75%, is neutral.
    const neutral = combineBunAxisRepeats([warmRepeat(1_000_000), warmRepeat(1_015_000)]);
    expect(neutral.instructions!.deltaPercent).toBe(0.75);
    expect(neutral.acceptance.regressionNeedsAttention).toBe(false);
    expect(neutral.acceptance.repeatableImprovement).toBe(false);
  });

  test("a Bun-axis run whose Hyperfine reports no instructions records nothing and exits nonzero", () => {
    const harness = createHarness();
    const result = bunAxis(harness, [], { PERF_TEST_OMIT_COUNTERS: "1" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Hyperfine reported no instructions for the floor ref");
    expect(result.stderr).toContain("judged on median instructions, so nothing is recorded");
    expect(fs.existsSync(harness.recordOutput)).toBe(false);

    // A floor with counters does not carry a run whose timed renders have none: the first timed
    // block refuses, before any later block is timed.
    const blocks = createHarness();
    const blocksResult = bunAxis(blocks, [], { PERF_TEST_OMIT_COUNTERS: "scenarios" });
    expect(blocksResult.status).not.toBe(0);
    expect(blocksResult.stderr).toContain(
      "Hyperfine reported no instructions for the cold ref block 1",
    );
    expect(
      events(blocks).filter((event) => event.tool === "hyperfine" && event.scenario !== "floor"),
    ).toHaveLength(1);
    expect(fs.existsSync(blocks.recordOutput)).toBe(false);
  }, 30_000);

  // The seed and warm checks are the same requireEqualOutput the commit axis runs ("<phase> output
  // mismatch is non-comparable" above); this pins that the Bun axis runs the invariants at all.
  test("a Bun-axis cold output mismatch between the two Buns records nothing", () => {
    // One commit, so only the Bun that compiled it differs: the ref Bun's render says otherwise.
    const harness = createHarness({ renderByBun: { ref: { cold: "different cold\n" } } });
    const result = bunAxis(harness);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cold output mismatch");
    expect(fs.existsSync(harness.recordOutput)).toBe(false);
    expect(events(harness).some((event) => event.tool === "hyperfine")).toBe(false);
  });

  test("the Bun axis refuses a build script its floor cannot reuse, before any build", () => {
    const harness = createHarness({
      buildScript: "bun build src/main.ts --compile --outfile=out/hud",
    });
    const result = bunAxis(harness);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("never names dist/agent-statusbar");
    expect(events(harness)).toEqual([]);
  });
});

/** Timings whose counters derive from time: cold 10 vs 9 ms, warm 5 vs 4.8 ms. */
function defaultBunAxisTimings() {
  return {
    cold: { ref: [10, 10, 10], tip: [9, 9, 9] },
    warm: { ref: [5, 5, 5], tip: [4.8, 4.8, 4.8] },
  };
}

describe("perf-breakdown full rows", () => {
  test("the authored perf config resolves without fallback, diagnostics, or a colour override", async () => {
    const resolution = await new ConfigEngine(
      getDefaultPlatformRuntime(),
      PROVIDER_DEFAULT_PRESETS,
    ).resolve("claude", AUTHORED_PERF_CONFIG);
    expect(resolution.usedFallback).toBe(false);
    expect(resolution.diagnostics).toEqual([]);
    expect(resolution.config.color).toBe(false);
  });

  test("assertAuthoredResolves accepts the authored perf config", async () => {
    expect(await assertAuthoredResolves(AUTHORED_PERF_CONFIG)).toBeUndefined();
  });

  test("assertAuthoredResolves rejects JSON content, which would resolve to the fallback and time that", async () => {
    const brokenJson = tomlSource(JSON.stringify({ color: false }), "/perf-config.toml");
    const failure = await assertAuthoredResolves(brokenJson).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("/perf-config.toml");
    expect((failure as Error).message).toContain("config.parse");
  });

  test("summarizeTimings takes the mean of the two middle values for an even count, unsorted input", () => {
    const measurements = [4, 1, 3, 2];
    expect(summarizeTimings(measurements)).toEqual({ min: 1, p50: 2.5, p95: 3 });
    expect(measurements).toEqual([4, 1, 3, 2]);
  });

  test("summarizeTimings takes the middle value for an odd count, unsorted input", () => {
    expect(summarizeTimings([9, 1, 7, 3, 5])).toEqual({ min: 1, p50: 5, p95: 7 });
  });

  test("loadPayload splices a root and transcript path holding quotes and backslashes as they are", () => {
    const root = '/work/a"b\\fc\\';
    const transcript = '/tmp/t"r\\bench.jsonl';
    const payload = loadPayload(testdata("bench", "claude-payload.json"), root, transcript);
    expect(payload.cwd).toBe(root);
    expect(payload.workspace?.current_dir).toBe(root);
    expect(payload.transcript_path).toBe(transcript);
  });
});
