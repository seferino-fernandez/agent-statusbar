import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { strip } from "../../src/text/ansi";
import { serialize } from "../../src/text/styled";
import { publishGitStatus, isTranscriptFullyScanned } from "../helpers/readings";
import { getDefaultPlatformRuntime } from "../../src/platform/platformRuntime";
import { ProviderRegistry } from "../../src/providers/registry";
import {
  FINGERPRINT_BYTES,
  TRANSCRIPT_SCAN_BUDGET_BYTES,
} from "../../src/session/transcriptCursor";
import { tomlSource } from "../helpers/config";
import { createWorkingDir, fillScenarioPlaceholders, testdata } from "../helpers/fixtures";
import { WIDGETS, assembleCatalog } from "../../src/widgets/catalog";
import { defineWidget } from "../../src/widgets/define";

const SCENARIOS = [
  "fresh-session",
  "active-tools",
  "agents-todos",
  "post-compaction",
  "long-session",
  "no-git-repo",
  "no-rate-limits",
  "renamed-session",
  "antigravity-background-task",
] as const;

type Scenario = (typeof SCENARIOS)[number];

const EXPECTED_CONTRIBUTORS: Readonly<Record<Scenario, ReadonlyArray<string>>> = {
  "fresh-session": ["model", "cwd", "git", "context", "cost", "usage"],
  "active-tools": ["model", "cwd", "git", "context", "cost", "usage", "tools"],
  "agents-todos": ["model", "cwd", "git", "context", "cost", "usage", "tools", "agents", "todos"],
  "post-compaction": ["model", "cwd", "git", "context", "cost", "usage", "compactions", "tools"],
  "long-session": ["model", "cwd", "git", "context", "cost", "usage", "tools"],
  "no-git-repo": ["model", "cwd", "context", "cost", "usage"],
  "no-rate-limits": ["model", "cwd", "git", "context", "cost"],
  "renamed-session": ["model", "cwd", "git", "context", "cost", "usage", "session_name"],
  "antigravity-background-task": [
    "agents",
    "context",
    "cost",
    "cwd",
    "git",
    "model",
    "session_name",
    "tools",
    "usage",
  ],
};

/** Filler user/assistant turns in the generated `long-session` transcript. */
const LONG_SESSION_FILLER_TURNS = 600;

/** The `usage` of a generated assistant record, varied by `offset`. */
function fillerUsage(offset: number) {
  return {
    input_tokens: 200 + offset,
    output_tokens: 50 + offset,
    cache_creation_input_tokens: offset,
    cache_read_input_tokens: 100 + offset,
  } as const;
}

/**
 * Writes the `long-session` transcript to `transcriptPath`: filler user/assistant text turns
 * carrying `usage`, then three completed `tool_use`/`tool_result` pairs at the tail. It writes no
 * `summary`, `custom-title`, `compact_boundary`, `Agent`, `TaskCreate` or `TaskUpdate` record,
 * so of the widgets in `SCENARIO_LINES` the transcript feeds only `tools`.
 */
function writeLongSessionTranscript(transcriptPath: string): void {
  const start = Date.parse("2026-09-01T18:56:52.009Z");
  const at = (second: number): string => new Date(start + second * 1000).toISOString();
  const records: Array<unknown> = [];
  for (let turn = 0; turn < LONG_SESSION_FILLER_TURNS; turn++) {
    records.push(
      {
        type: "user",
        timestamp: at(2 * turn),
        message: { content: [{ type: "text", text: `deterministic prompt ${turn}` }] },
      },
      {
        type: "assistant",
        timestamp: at(2 * turn + 1),
        message: {
          id: `long-message-${turn}`,
          model: "claude-sonnet-4-6",
          usage: fillerUsage(turn % 7),
          content: [{ type: "text", text: `deterministic answer ${turn}` }],
        },
      },
    );
  }
  const tools = [
    ["long-read-1", "Read", { file_path: "/tmp/one.ts" }],
    ["long-read-2", "Read", { file_path: "/tmp/two.ts" }],
    ["long-bash", "Bash", { command: "bun test" }],
  ] as const;
  for (const [index, [id, name, input]] of tools.entries()) {
    const second = 2 * LONG_SESSION_FILLER_TURNS + 2 * index;
    records.push(
      {
        type: "assistant",
        timestamp: at(second),
        message: {
          id: `msg-${id}`,
          model: "claude-sonnet-4-6",
          usage: fillerUsage(0),
          content: [{ type: "tool_use", id, name, input }],
        },
      },
      {
        type: "user",
        timestamp: at(second + 1),
        message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false }] },
      },
    );
  }
  fs.writeFileSync(
    transcriptPath,
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
  );
}

let tempRoot = "";
let previousCacheDir: string | undefined;
let previousGitCacheTtl: string | undefined;
let previousColumns: string | undefined;

function loadPayload(scenario: Scenario, cwd: string): Record<string, unknown> {
  const scenarioDir = testdata("scenarios", scenario);
  const source = fs.readFileSync(path.join(scenarioDir, "payload.json"), "utf8");
  const filled = fillScenarioPlaceholders(source, { fixtureDir: scenarioDir, cwd });
  return JSON.parse(filled) as Record<string, unknown>;
}

function observingCatalog(contributors: Set<string>) {
  return assembleCatalog(
    Object.entries(WIDGETS).map(([type, definition]) =>
      defineWidget({
        ...definition,
        render: (widget, ctx) => {
          const output = definition.render(widget, ctx);
          if (strip(serialize(output, ctx.config.color)).trim() !== "") {
            contributors.add(type);
          }
          return output;
        },
      }),
    ),
  );
}

function expectContributors(scenario: Scenario, actual: ReadonlySet<string>): void {
  const expected = new Set(EXPECTED_CONTRIBUTORS[scenario]);
  const missing = [...expected].filter((type) => !actual.has(type)).sort();
  const extra = [...actual].filter((type) => !expected.has(type)).sort();
  expect(
    { missing, extra },
    `${scenario}: missing contributors [${missing.join(", ")}]; extra contributors [${extra.join(", ")}]`,
  ).toEqual({ missing: [], extra: [] });
}

/**
 * Renders `request` repeatedly until the resumable transcript scan cache reports the whole
 * transcript consumed.
 *
 * A resumable scan reads at most one budget's worth of the transcript per call, but a retained
 * partial record can shrink a single call's progress to as little as one byte. The scanner
 * makes no guarantee on progress per render, so this observes completion via the persisted scan
 * offset rather than trusting a derived render count. The safety cap only guards against a
 * genuine regression hanging the suite; real fixtures finish in a handful of renders.
 */
async function warmTranscriptCache(
  registry: ProviderRegistry,
  request: Parameters<ProviderRegistry["render"]>[0],
  transcriptPath: string,
  transcriptBytes: number,
): Promise<void> {
  const runtime = getDefaultPlatformRuntime();
  const isFullyScanned = (): boolean =>
    isTranscriptFullyScanned(transcriptPath, transcriptBytes, runtime);
  const conservativeEstimate = Math.ceil(
    transcriptBytes / (TRANSCRIPT_SCAN_BUDGET_BYTES - 2 * FINGERPRINT_BYTES),
  );
  const safetyCapRenders = conservativeEstimate * 8 + 16;
  for (let render = 0; render < safetyCapRenders && !isFullyScanned(); render++) {
    await registry.render(request);
  }
  expect(isFullyScanned(), "transcript warm-up should fully consume the transcript").toBe(true);
}

beforeAll(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-scenario-test-"));
  previousCacheDir = process.env.AGENT_STATUSBAR_CACHE_DIR;
  previousGitCacheTtl = process.env.AGENT_STATUSBAR_GIT_CACHE_TTL_MS;
  previousColumns = process.env.AGENT_STATUSBAR_COLUMNS;
  const cacheDir = path.join(tempRoot, "cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  process.env.AGENT_STATUSBAR_CACHE_DIR = cacheDir;
  process.env.AGENT_STATUSBAR_GIT_CACHE_TTL_MS = "60000";
  // Every scenario renders at 200 columns, wide enough that no widget is dropped for room, which
  // is what makes "no widget dropped" below a claim about the data rather than about the width.
  process.env.AGENT_STATUSBAR_COLUMNS = "200";
});

afterAll(() => {
  if (previousCacheDir === undefined) {
    delete process.env.AGENT_STATUSBAR_CACHE_DIR;
  } else {
    process.env.AGENT_STATUSBAR_CACHE_DIR = previousCacheDir;
  }
  if (previousGitCacheTtl === undefined) {
    delete process.env.AGENT_STATUSBAR_GIT_CACHE_TTL_MS;
  } else {
    process.env.AGENT_STATUSBAR_GIT_CACHE_TTL_MS = previousGitCacheTtl;
  }
  if (previousColumns === undefined) {
    delete process.env.AGENT_STATUSBAR_COLUMNS;
  } else {
    process.env.AGENT_STATUSBAR_COLUMNS = previousColumns;
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

/**
 * The layout this suite renders through.
 *
 * Deliberately NOT the default preset. The claim under test is about the data layer (given a
 * session that carries this information, every widget that should have something to say does),
 * and it must survive editorial changes to what the default preset puts on screen. Rendering
 * through the default would turn "we dropped the spend figure from row 2" into a suite failure,
 * reporting a taste decision as a capability regression. Every widget a scenario exercises is
 * placed here.
 */
const SCENARIO_LINES = [
  [{ type: "model" }, { type: "cwd" }, { type: "git" }],
  [
    { type: "context", style: "bar" },
    { type: "cost" },
    { type: "usage" },
    { type: "session_name" },
    { type: "compactions" },
  ],
  [{ type: "tools" }],
  [{ type: "agents" }],
  [{ type: "todos" }],
];

describe("session scenario rendering", () => {
  for (const scenario of SCENARIOS) {
    test(`${scenario} renders every widget its session feeds`, async () => {
      const cwd = createWorkingDir(tempRoot, scenario);
      if (scenario !== "no-git-repo") {
        expect(await publishGitStatus(cwd)).not.toBeNull();
      }
      const payload = loadPayload(scenario, cwd);
      if (scenario === "long-session") {
        // `tools` contributes only after the whole file is scanned: the `activity` collector
        // (`src/providers/collectors.ts`) returns no activity until the scan has caught up. The
        // pairs sit at the tail so they are read on the last pass.
        const transcriptPath = path.join(tempRoot, "long-session-transcript.jsonl");
        writeLongSessionTranscript(transcriptPath);
        expect(fs.statSync(transcriptPath).size).toBeGreaterThan(TRANSCRIPT_SCAN_BUDGET_BYTES);
        payload.transcript_path = transcriptPath;
      }

      const contributors = new Set<string>();
      const registry = new ProviderRegistry({ catalog: observingCatalog(contributors) });
      const request = {
        input: JSON.stringify(payload),
        agent:
          scenario === "antigravity-background-task"
            ? ("antigravity" as const)
            : ("claude" as const),
        configSource: tomlSource(
          { color: true, layout: { lines: SCENARIO_LINES } },
          "/scenario-config.toml",
        ),
      };
      const transcriptPath = payload.transcript_path;
      if (typeof transcriptPath === "string") {
        const transcriptBytes = fs.statSync(transcriptPath).size;
        if (transcriptBytes > TRANSCRIPT_SCAN_BUDGET_BYTES) {
          await warmTranscriptCache(registry, request, transcriptPath, transcriptBytes);
        }
      }

      contributors.clear();
      const output = await registry.render(request);
      expect(strip(output), `${scenario}: final render should not drop a widget`).not.toContain(
        "…",
      );
      expectContributors(scenario, contributors);
    });
  }
});
