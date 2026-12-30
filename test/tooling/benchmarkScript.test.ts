import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAntigravityBenchTranscript } from "../../scripts/perf/bench-transcript";
import { fillPlaceholders } from "../../scripts/perf/fill-placeholders";
import { testdata } from "../helpers/fixtures";

/**
 * `scripts/perf/benchmark.sh` builds, benchmarks, and rewrites `.perf/*`, so it is never run
 * for real here. It runs from a temporary repository laid out like this one, with stub `bun`,
 * `hyperfine`, `dist/agent-statusbar`, `codesign` and `sleep` executables that log what each was
 * handed. The stub `bun` compiles nothing and runs every script for real; the stub `hyperfine` runs
 * each `--prepare` once and writes an export shaped like Hyperfine 2's, with no counters.
 */

const projectRoot = path.resolve(import.meta.dir, "../..");
const temporaryRoots: Array<string> = [];

interface Harness {
  repo: string;
  log: string;
}

interface PreparedCall {
  tool: string;
  args: Array<string>;
}

interface LogEntry {
  tool: "bun" | "hyperfine" | "render" | "codesign" | "sleep";
  cwd: string;
  args: Array<string>;
  columns: string | null;
  columnsOverride: string | null;
  config: string | null;
  cacheDir: string | null;
  /** hyperfine: the parsed `--input` file; render: its parsed stdin. */
  payload: Record<string, unknown> | null;
  /** hyperfine: the sha256 of the file its payload's `transcript_path` names, when it is one. */
  transcriptSha256?: string | null;
  /** hyperfine: the basename of `--export-json`. */
  export?: string;
  /** hyperfine: each `-n <name> <command>` pair, in order. */
  commands?: Array<[string, string]>;
  /** hyperfine: what its `--prepare` step ran, in order. */
  prepared?: Array<PreparedCall>;
  /** bun build: the entry point's contents. */
  source?: string;
  /** render: the `BUN_OPTIONS` it inherited. */
  bunOptions?: string | null;
}

function writeExecutable(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

/** What every stub records about the environment it was started in. */
const RECORD_ENVIRONMENT = `cwd: process.cwd(),
  columns: process.env.COLUMNS ?? null,
  columnsOverride: process.env.AGENT_STATUSBAR_COLUMNS ?? null,
  config: process.env.AGENT_STATUSBAR_CONFIG ?? null,
  cacheDir: process.env.AGENT_STATUSBAR_CACHE_DIR ?? null,`;

/**
 * Where a stub finds the owner claim of a refresh child that is still running, as a JavaScript
 * expression. With `BENCH_TEST_LIVE_REFRESH` set, the stub `hyperfine` leaves one before each
 * prepare step and the stub `sleep` removes it, as time passing ends a refresh.
 */
const LIVE_REFRESH_CLAIM = `require("node:path").join(process.env.AGENT_STATUSBAR_CACHE_DIR, "git-status", "key", "1.live.owner")`;

/** `repoName` names the temporary repository's directory. */
function createHarness(repoName = "repo"): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-benchmark-script-"));
  temporaryRoots.push(root);
  const repo = path.join(root, repoName);
  const fakeBin = path.join(root, "bin");
  for (const dir of ["scripts/perf", "testdata/bench", "dist"]) {
    fs.mkdirSync(path.join(repo, dir), { recursive: true });
  }
  fs.mkdirSync(fakeBin);
  fs.mkdirSync(path.join(root, "tmp"));

  for (const file of [
    "package.json",
    "scripts/perf/benchmark.sh",
    "scripts/perf/benchmark-summary.ts",
    "scripts/perf/bench-transcript.ts",
    "scripts/perf/performance-comparison.ts",
    "scripts/perf/fill-placeholders.ts",
    "testdata/bench/antigravity-payload.json",
    "testdata/bench/claude-payload.json",
    "testdata/bench/claude-minimal-payload.json",
    "testdata/bench/authored-config.toml",
    "testdata/bench/subagent-batch.json",
  ]) {
    fs.copyFileSync(path.join(projectRoot, file), path.join(repo, file));
  }
  fs.chmodSync(path.join(repo, "scripts", "perf", "benchmark.sh"), 0o755);

  // `bun run build` is a no-op and `bun build` writes an empty executable to its `--outfile`;
  // anything else (the payload rewrite, the engine's `build-command`, the summary) runs real bun.
  writeExecutable(
    path.join(fakeBin, "bun"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const building = args[0] === "build";
fs.appendFileSync(process.env.BENCH_TEST_LOG, JSON.stringify({
  tool: "bun",
  ${RECORD_ENVIRONMENT}
  args,
  payload: null,
  ...(building ? { source: fs.readFileSync(args[1], "utf8") } : {}),
}) + "\\n");
if (args[0] === "run" && args[1] === "build") process.exit(0);
if (building) {
  const outfile = args.find((arg) => arg.startsWith("--outfile=")).slice("--outfile=".length);
  fs.writeFileSync(outfile, "#!/bin/sh\\n", { mode: 0o755 });
  process.exit(0);
}
const real = spawnSync(process.env.BENCH_TEST_REAL_BUN, args, { stdio: "inherit" });
process.exit(real.status ?? 1);
`,
  );

  // Reads \`--input\` at invocation time: the script's payload directory is gone once it exits.
  // The prepare step runs once, logging to a file of its own so its calls land on this entry.
  writeExecutable(
    path.join(fakeBin, "hyperfine"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const input = value("--input");
const payload = input ? JSON.parse(fs.readFileSync(input, "utf8")) : null;
const transcriptPath = payload?.transcript_path;
const transcriptSha256 =
  typeof transcriptPath === "string" && fs.existsSync(transcriptPath)
    ? createHash("sha256").update(fs.readFileSync(transcriptPath)).digest("hex")
    : null;
const exportJson = value("--export-json");
const commands = [];
args.forEach((arg, index) => {
  if (arg === "-n") commands.push([args[index + 1], args[index + 2]]);
});
const prepare = value("--prepare");
let prepared = null;
if (prepare) {
  if (process.env.BENCH_TEST_LIVE_REFRESH) {
    const claim = ${LIVE_REFRESH_CLAIM};
    fs.mkdirSync(path.dirname(claim), { recursive: true });
    fs.writeFileSync(claim, "owner");
  }
  const prepareLog = process.env.BENCH_TEST_LOG + ".prepare";
  const [file, ...rest] = prepare.split(" ");
  spawnSync(file, rest, {
    stdio: "inherit",
    env: { ...process.env, BENCH_TEST_LOG: prepareLog },
  });
  prepared = fs.existsSync(prepareLog)
    ? fs.readFileSync(prepareLog, "utf8").trim().split("\\n").map((line) => {
        const { tool, args } = JSON.parse(line);
        return { tool, args };
      })
    : [];
  fs.rmSync(prepareLog, { force: true });
}
fs.appendFileSync(process.env.BENCH_TEST_LOG, JSON.stringify({
  tool: "hyperfine",
  ${RECORD_ENVIRONMENT}
  args,
  payload,
  transcriptSha256,
  export: path.basename(exportJson),
  commands,
  ...(prepared ? { prepared } : {}),
}) + "\\n");
const wall = { unit: "second", count: 1, mean: 0.005, stddev: 0, median: 0.005, min: 0.005, max: 0.005 };
fs.writeFileSync(exportJson, JSON.stringify({
  metadata: { hyperfine_version: "2.0.0" },
  results: commands.map(([name, command]) => ({
    command,
    name,
    measurements: [],
    summary: { time_wall_clock: wall },
  })),
}));
`,
  );

  // `sleep` returns at once and is logged, which is how a prepare step's waits are seen; it also
  // ends a live refresh. `codesign` is package.json's macOS-only signing step, run here on the
  // stub `bun build`'s output.
  for (const [tool, effect] of [
    [
      "sleep",
      `if (process.env.BENCH_TEST_LIVE_REFRESH) fs.rmSync(${LIVE_REFRESH_CLAIM}, { force: true });`,
    ],
    ["codesign", ""],
  ] as const) {
    writeExecutable(
      path.join(fakeBin, tool),
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.BENCH_TEST_LOG, JSON.stringify({
  tool: ${JSON.stringify(tool)},
  ${RECORD_ENVIRONMENT}
  args: process.argv.slice(2),
  payload: null,
}) + "\\n");
${effect}
`,
    );
  }

  // CI's ubuntu-latest image has no ripgrep, so the script must not need it.
  // Shadowing it here keeps a developer machine that has `rg` from hiding that dependency.
  writeExecutable(
    path.join(fakeBin, "rg"),
    `#!/bin/sh
echo "rg: command not found" >&2
exit 127
`,
  );

  // The compiled binary. A render under \`--cpu-prof-dir\` leaves a profile named by its PID, the
  // file the script copies out.
  writeExecutable(
    path.join(repo, "dist", "agent-statusbar"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const stdin = fs.readFileSync(0, "utf8");
const bunOptions = process.env.BUN_OPTIONS ?? null;
fs.appendFileSync(process.env.BENCH_TEST_LOG, JSON.stringify({
  tool: "render",
  ${RECORD_ENVIRONMENT}
  args: process.argv.slice(2),
  payload: stdin ? JSON.parse(stdin) : null,
  bunOptions,
}) + "\\n");
const profileDir = bunOptions?.match(/--cpu-prof-dir=(\\S+)/)?.[1];
if (profileDir) fs.writeFileSync(path.join(profileDir, \`CPU.0.\${process.pid}.0.md\`), "profile\\n");
`,
  );

  execFileSync("git", ["init", "--quiet"], { cwd: repo });
  return { repo: fs.realpathSync(repo), log: path.join(root, "log.jsonl") };
}

function runBenchmark(harness: Harness, overrides: NodeJS.ProcessEnv = {}) {
  const root = path.dirname(harness.repo);
  return spawnSync(path.join(harness.repo, "scripts", "perf", "benchmark.sh"), [], {
    cwd: harness.repo,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${path.join(root, "bin")}:${process.env.PATH ?? ""}`,
      TMPDIR: path.join(root, "tmp"),
      BENCH_TEST_LOG: harness.log,
      BENCH_TEST_REAL_BUN: process.execPath,
      ...overrides,
    },
  });
}

function entries(harness: Harness): Array<LogEntry> {
  return fs
    .readFileSync(harness.log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as LogEntry);
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("every Antigravity render is handed a payload whose directories are the repo root", () => {
  const harness = createHarness();
  const result = runBenchmark(harness);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);

  const log = entries(harness);
  // Every render reads no config file except Scenario G's authored Claude seed.
  const renders = log.filter((entry) => entry.tool === "render" && entry.config === "/dev/null");
  const timed = log.filter(
    (entry) =>
      entry.tool === "hyperfine" &&
      (entry.export === "warm_cache_results.json" || entry.export === "cold_cache_results.json"),
  );
  // The seed, then the CPU-profile render; Scenarios A and B, in that order.
  expect(renders.map((entry) => entry.bunOptions !== null)).toEqual([false, true]);
  expect(timed.map((entry) => entry.export)).toEqual([
    "warm_cache_results.json",
    "cold_cache_results.json",
  ]);
  // The cache root comes from mktemp under TMPDIR, so its path is not predictable.
  const tmpDir = path.join(path.dirname(harness.repo), "tmp");
  expect(renders[0]!.cacheDir?.startsWith(`${tmpDir}/agent-statusbar-benchmark-cache.`)).toBe(true);

  const expected = JSON.parse(
    fillPlaceholders(fs.readFileSync(testdata("bench", "antigravity-payload.json"), "utf8"), {
      cwd: harness.repo,
      transcript: String(timed[0]!.payload?.transcript_path),
    }),
  ) as Record<string, unknown>;
  for (const entry of [...renders, ...timed]) {
    expect(entry.payload).toEqual(expected);
  }
  const transcript = createHash("sha256").update(buildAntigravityBenchTranscript()).digest("hex");
  expect(timed.map((entry) => entry.transcriptSha256)).toEqual([transcript, transcript]);
  // The profile the script keeps is the render's own.
  expect(fs.existsSync(path.join(harness.repo, ".perf", "cpu_profile.md"))).toBe(true);
});

test("a cache root that cannot be created stops the run before anything renders", () => {
  // The stub fails only the cache root's mktemp, so the run can only stop on that one failure.
  const harness = createHarness();
  writeExecutable(
    path.join(path.dirname(harness.repo), "bin", "mktemp"),
    `#!/bin/sh
case "$*" in
  *agent-statusbar-benchmark-cache*) echo "mktemp: cannot create the cache root" >&2; exit 1 ;;
esac
PATH=$BENCH_TEST_REAL_PATH exec mktemp "$@"
`,
  );
  const result = runBenchmark(harness, { BENCH_TEST_REAL_PATH: process.env.PATH ?? "" });

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("mktemp: cannot create the cache root");
  expect(entries(harness).map((entry) => [entry.tool, ...entry.args])).toEqual([
    ["bun", "run", "build"],
  ]);
});
