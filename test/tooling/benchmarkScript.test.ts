import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildAntigravityBenchTranscript,
  buildBenchTranscript,
} from "../../scripts/perf/bench-transcript";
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

function hyperfineRun(log: Array<LogEntry>, exportName: string): LogEntry {
  const run = log.find((entry) => entry.tool === "hyperfine" && entry.export === exportName);
  if (!run) {
    throw new Error(`no hyperfine run exported ${exportName}`);
  }
  return run;
}

/**
 * The Claude fixture as the script hands it over: `fillPlaceholders`
 * (`scripts/perf/fill-placeholders.ts`) with the repo root and the generated transcript path.
 */
function claudePayload(harness: Harness, transcriptPath: string): Record<string, unknown> {
  const fixture = fs.readFileSync(testdata("bench", "claude-payload.json"), "utf8");
  return JSON.parse(
    fillPlaceholders(fixture, { repo: harness.repo, transcript: transcriptPath }),
  ) as Record<string, unknown>;
}

/** The one `bun build`: the runtime floor's, since the stub skips `bun run build` before it. */
function floorBuild(log: Array<LogEntry>) {
  const builds = log.filter((entry) => entry.tool === "bun" && entry.args[0] === "build");
  expect(builds).toHaveLength(1);
  const entry = builds[0]!;
  const outfile = entry.args.find((arg) => arg.startsWith("--outfile="))!;
  return { entry, source: entry.args[1]!, binary: outfile.slice("--outfile=".length) };
}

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

test("every Claude scenario and render sees COLUMNS=120 and no AGENT_STATUSBAR_COLUMNS", () => {
  // Claude Code hands the width as COLUMNS, and an inherited AGENT_STATUSBAR_COLUMNS would outrank it,
  // so both inherited values are set here to prove the script pins one and unsets the other.
  const harness = createHarness();
  const result = runBenchmark(harness, { COLUMNS: "77", AGENT_STATUSBAR_COLUMNS: "66" });
  expect(result.status).toBe(0);

  const log = entries(harness);
  const claude = log.filter(
    (entry) =>
      entry.tool === "hyperfine" &&
      entry.export !== "warm_cache_results.json" &&
      entry.export !== "cold_cache_results.json",
  );
  expect(claude.map((entry) => [entry.export, entry.columns, entry.columnsOverride])).toEqual([
    ["claude_results.json", "120", null],
    ["claude_minimal_results.json", "120", null],
    ["startup_floor_results.json", "120", null],
    ["cadence_results.json", "120", null],
    ["authored_config_results.json", "120", null],
    ["subagent_batch_results.json", "120", null],
    ["stale_git_results.json", "120", null],
  ]);
  // Scenario G's authored seed is a Claude render too.
  const seed = log.find(
    (entry) => entry.tool === "render" && entry.config?.endsWith("authored-config.toml"),
  );
  expect([seed?.columns, seed?.columnsOverride]).toEqual(["120", null]);
});

test("the Claude payload names the repo root exactly when its path holds sed metacharacters", () => {
  // In a sed replacement `&` inserts the matched text, and a `|` ends a `s|...|...|` command. The
  // payload's directories are compared with the path itself, not with a second substitution.
  const harness = createHarness("a&b|c$");
  const result = runBenchmark(harness);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);

  const payload = hyperfineRun(entries(harness), "claude_results.json").payload as {
    cwd: string;
    workspace: { current_dir: string; project_dir: string };
  };
  expect(path.basename(harness.repo)).toBe("a&b|c$");
  expect(payload.cwd).toBe(harness.repo);
  expect(payload.workspace.current_dir).toBe(harness.repo);
  expect(payload.workspace.project_dir).toBe(harness.repo);
});

test("every Claude scenario reads the generator's transcript, byte for byte, in a checkout of any name", () => {
  // The expected bytes are generated here, in this checkout; the script generated its own in the
  // harness's, whose root is a different path of a different length.
  const harness = createHarness("a-checkout-with-a-much-longer-name-than-this-one");
  const result = runBenchmark(harness);
  expect(result.status).toBe(0);

  const expected = createHash("sha256").update(buildBenchTranscript()).digest("hex");
  const log = entries(harness);
  for (const exportName of [
    "claude_results.json",
    "cadence_results.json",
    "authored_config_results.json",
  ]) {
    expect([exportName, hyperfineRun(log, exportName).transcriptSha256]).toEqual([
      exportName,
      expected,
    ]);
  }
});

test("the runtime floor is an empty program built by package.json's own build script", () => {
  // A flag only this harness's package.json carries proves the floor's flags come from
  // package.json through the engine's `build-command`, not from the script.
  const harness = createHarness();
  const packagePath = path.join(harness.repo, "package.json");
  const document = JSON.parse(fs.readFileSync(packagePath, "utf8")) as {
    scripts: { build: string };
  };
  document.scripts.build = document.scripts.build.replace(
    "--compile ",
    "--compile --bench-test-flag ",
  );
  fs.writeFileSync(packagePath, JSON.stringify(document, null, 2));
  const result = runBenchmark(harness);
  expect(result.status).toBe(0);

  const log = entries(harness);
  const { entry, source, binary } = floorBuild(log);
  expect(entry.source).toBe("0;\n");
  const [compile] = document.scripts.build.split(" && ");
  const expected = compile!
    .split(" ")
    .slice(1)
    .map((token) =>
      token === "src/main.ts"
        ? source
        : token === "--outfile=dist/agent-statusbar"
          ? `--outfile=${binary}`
          : token,
    );
  expect(entry.args).toEqual(expected);
  expect(entry.args).toContain("--bench-test-flag");
  if (process.platform === "darwin") {
    expect(log.filter((call) => call.tool === "codesign").map((call) => call.args)).toEqual([
      ["--force", "--sign", "-", binary],
    ]);
  }

  // Scenario E's three arms, and Scenario F's floor arm, time that binary.
  expect(hyperfineRun(log, "startup_floor_results.json").commands).toEqual([
    ["runtime_floor", `'${binary}'`],
    ["cli_entry", `'${harness.repo}/dist/agent-statusbar' --version`],
    ["minimal_render", `'${harness.repo}/dist/agent-statusbar' statusline`],
  ]);
  expect(hyperfineRun(log, "cadence_results.json").commands).toEqual([
    ["binary", "./dist/agent-statusbar statusline"],
    ["runtime_floor", `'${binary}'`],
  ]);
});

test("each real-cadence sample waits out refresh children, then Claude's 0.3 s debounce", () => {
  const harness = createHarness();
  const result = runBenchmark(harness, { BENCH_TEST_LIVE_REFRESH: "1" });
  expect(result.status).toBe(0);

  const log = entries(harness);
  const cadence = hyperfineRun(log, "cadence_results.json");
  // One poll while the refresh's owner claim is there, and the debounce only once it is gone.
  expect(cadence.prepared).toEqual([
    { tool: "sleep", args: ["0.01"] },
    { tool: "sleep", args: ["0.3"] },
  ]);
  const transcriptPath =
    typeof cadence.payload?.transcript_path === "string" ? cadence.payload.transcript_path : "";
  expect(transcriptPath.endsWith("/claude-transcript.jsonl")).toBe(true);
  expect(cadence.payload).toEqual(claudePayload(harness, transcriptPath));
  // Scenario B's reset waits the same way before it removes the cache.
  expect(hyperfineRun(log, "cold_cache_results.json").prepared).toEqual([
    { tool: "sleep", args: ["0.01"] },
  ]);
});

test("with no refresh child running, a sample waits the debounce alone and the cold reset waits for nothing", () => {
  const harness = createHarness();
  const result = runBenchmark(harness);
  expect(result.status).toBe(0);

  const log = entries(harness);
  expect(hyperfineRun(log, "cadence_results.json").prepared).toEqual([
    { tool: "sleep", args: ["0.3"] },
  ]);
  expect(hyperfineRun(log, "cold_cache_results.json").prepared).toEqual([]);
});

test("the authored-config arms differ only in the config they read, both through env", () => {
  const harness = createHarness();
  const result = runBenchmark(harness);
  expect(result.status).toBe(0);

  const log = entries(harness);
  const authoredConfig = path.join(harness.repo, "testdata", "bench", "authored-config.toml");
  const run = hyperfineRun(log, "authored_config_results.json");
  const transcriptPath =
    typeof run.payload?.transcript_path === "string" ? run.payload.transcript_path : "";
  expect(run.payload).toEqual(claudePayload(harness, transcriptPath));
  const arms = run.commands!.map(([name, command]) => {
    const [launcher, assignment, ...rest] = command.split(" ");
    return { name, launcher, assignment: assignment!.replaceAll("'", ""), rest };
  });
  expect(arms.map(({ name, launcher, assignment }) => [name, launcher, assignment])).toEqual([
    ["bare", "env", "AGENT_STATUSBAR_CONFIG=/dev/null"],
    ["authored", "env", `AGENT_STATUSBAR_CONFIG=${authoredConfig}`],
  ]);
  expect(arms[0]!.rest).toEqual(["./dist/agent-statusbar", "statusline"]);
  expect(arms[1]!.rest).toEqual(arms[0]!.rest);

  // One authored render seeds the cache before the arms are timed.
  const seed = log.findIndex((entry) => entry.tool === "render" && entry.config === authoredConfig);
  expect(seed).toBeGreaterThan(-1);
  expect(seed).toBeLessThan(log.indexOf(run));
  expect(log[seed]!.payload).toEqual(claudePayload(harness, transcriptPath));
});

test("the subagent batch times one 20-agent run against the floor, each after the mod's 150 ms wait", () => {
  const harness = createHarness();
  const result = runBenchmark(harness);
  expect(result.status).toBe(0);

  const log = entries(harness);
  const { binary } = floorBuild(log);
  const run = hyperfineRun(log, "subagent_batch_results.json");
  expect(run.commands).toEqual([
    ["batch_20", "./dist/agent-statusbar agent-panel claude"],
    ["runtime_floor", `'${binary}'`],
  ]);
  expect(run.prepared).toEqual([{ tool: "sleep", args: ["0.15"] }]);
  const batch = run.payload as { tasks: Array<{ columns: number }> };
  expect(batch).toEqual(
    JSON.parse(fs.readFileSync(testdata("bench", "subagent-batch.json"), "utf8")),
  );
  // The default concurrency limit, at two widths so the per-task `columns` override is exercised.
  expect(batch.tasks).toHaveLength(20);
  expect(new Set(batch.tasks.map((task) => task.columns))).toEqual(new Set([116, 112]));
});

test("the stale-Git arms differ only in how long a status stays fresh, each after the last refresh ends", () => {
  const harness = createHarness();
  const result = runBenchmark(harness, { BENCH_TEST_LIVE_REFRESH: "1" });
  expect(result.status).toBe(0);

  const run = hyperfineRun(entries(harness), "stale_git_results.json");
  expect(run.commands).toEqual([
    ["fresh", "env AGENT_STATUSBAR_GIT_CACHE_TTL_MS=600000 ./dist/agent-statusbar statusline"],
    ["stale", "env AGENT_STATUSBAR_GIT_CACHE_TTL_MS=1 ./dist/agent-statusbar statusline"],
  ]);
  expect(run.prepared).toEqual([{ tool: "sleep", args: ["0.01"] }]);
});

test("the summary is printed from every JSON export, in the order the scenarios ran", () => {
  const harness = createHarness();
  const result = runBenchmark(harness);
  expect(result.status).toBe(0);

  const log = entries(harness);
  const exported = log.filter((entry) => entry.tool === "hyperfine").map((entry) => entry.export!);
  const summarize = log.filter(
    (entry) => entry.tool === "bun" && entry.args[0] === "scripts/perf/benchmark-summary.ts",
  );
  expect(summarize).toHaveLength(1);
  const [, ...inputs] = summarize[0]!.args;
  expect(inputs.map((input) => path.basename(input))).toEqual(exported);

  const headings = result.stdout.split("\n").filter((line) => line.startsWith("## "));
  expect(headings).toEqual(exported.map((name) => `## \`${name}\``));
  expect(result.stdout).toContain("| `runtime_floor` | 5.00 | — | — |");
});
