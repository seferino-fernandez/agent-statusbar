import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildAntigravityBenchTranscript,
  buildBenchTranscript,
} from "../../scripts/perf/bench-transcript";
import { antigravityTranscriptInterpreter } from "../../src/session/antigravityTranscript";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { memoizeReadingStore } from "../../src/readings/store";
import {
  claudeTranscriptInterpreter,
  scanClaudeTranscript,
} from "../../src/session/claudeTranscript";
import { TRANSCRIPT_SCAN_BUDGET_BYTES } from "../../src/session/transcriptCursor";
import { foldTranscriptRecords } from "../../src/session/transcriptInterpreter";

const script = path.resolve(import.meta.dir, "../../scripts/perf/bench-transcript.ts");

test("buildBenchTranscript is deterministic and exceeds the 64 KiB scan budget", () => {
  const first = buildBenchTranscript();
  const second = buildBenchTranscript();
  expect(first).toBe(second);
  expect(Buffer.byteLength(first, "utf8")).toBeGreaterThan(TRANSCRIPT_SCAN_BUDGET_BYTES);
  const lines = first.trimEnd().split("\n");
  expect(lines.every((line) => typeof JSON.parse(line) === "object")).toBe(true);
});

/** One transcript record, as far as the tally below reads it. */
interface TranscriptRecord {
  type: string;
  subtype?: string;
  message?: {
    usage?: unknown;
    content?: string | Array<{ type: string; name?: string; is_error?: boolean }>;
  };
}

test("the record mix is a long working session's: prompts, usage-bearing replies, and each tool in its share", () => {
  const tally: Record<string, number> = {};
  const count = (kind: string) => {
    tally[kind] = (tally[kind] ?? 0) + 1;
  };
  const records = buildBenchTranscript().trimEnd().split("\n");
  for (const line of records) {
    const record = JSON.parse(line) as TranscriptRecord;
    const content = record.message?.content;
    if (record.message?.usage) {
      count("usage");
    }
    if (typeof content === "string") {
      count("prompt");
    } else if (content === undefined) {
      count(record.subtype ?? record.type);
    } else {
      for (const block of content) {
        const failed = block.is_error ? " error" : "";
        count(block.type === "tool_use" ? `tool_use ${block.name}` : `${block.type}${failed}`);
      }
    }
  }
  expect(tally).toEqual({
    "custom-title": 1,
    prompt: 49,
    text: 56,
    usage: 56,
    "tool_use Read": 48,
    "tool_use Grep": 45,
    "tool_use Bash": 49,
    "tool_use TaskUpdate": 51,
    "tool_use TaskCreate": 8,
    "tool_use Edit": 4,
    "tool_use Write": 2,
    "tool_use Glob": 1,
    "tool_use mcp__filesystem__stat": 1,
    "tool_use Agent": 1,
    tool_result: 202,
    "tool_result error": 1,
    compact_boundary: 2,
  });
  expect(records).toHaveLength(510);
});

test("the scanner folds every kind of state out of it, not only tool rows", () => {
  const records = buildBenchTranscript().trimEnd().split("\n");
  const { activity, session } = foldTranscriptRecords(
    claudeTranscriptInterpreter(new Date(0)),
    records,
    new Date(0),
  );
  // Every update reached its task, which it can only through the id a TaskCreate result assigned.
  expect(activity.todos.map((todo) => todo.status)).toEqual([
    "completed",
    "completed",
    "completed",
    "completed",
    "completed",
    "completed",
    "in_progress",
    "pending",
  ]);
  expect(activity.agents).toEqual([
    expect.objectContaining({ type: "Explore", model: "claude-haiku-4-5", status: "completed" }),
  ]);
  expect(activity.tools.at(-1)).toEqual(
    expect.objectContaining({
      name: "Bash",
      target: "just performance && just verify",
      status: "running",
    }),
  );
  expect(session.compactions).toBe(2);
  expect(session.mcpServers).toEqual(["filesystem"]);
  expect(session.mcpErrors).toEqual(["filesystem"]);
  expect(session.sessionName).toBe("benchmark-session");
  // 56 replies, each counted once under its own message id.
  expect(session.tokens).toEqual({
    inputTokens: 1_278_480,
    outputTokens: 92_932,
    cacheCreationTokens: 12_288,
    cacheReadTokens: 1_070_440,
  });
});

test("the Antigravity transcript exceeds the scan budget and folds to every kind of state", () => {
  const transcript = buildAntigravityBenchTranscript();
  expect(buildAntigravityBenchTranscript()).toBe(transcript);
  expect(Buffer.byteLength(transcript, "utf8")).toBeGreaterThan(TRANSCRIPT_SCAN_BUDGET_BYTES);
  // The second render, the one perf-compare times as warm, is the one that catches up.
  expect(Buffer.byteLength(transcript, "utf8")).toBeLessThan(2 * TRANSCRIPT_SCAN_BUDGET_BYTES);

  const { tools, todos, session } = foldTranscriptRecords(
    antigravityTranscriptInterpreter(),
    transcript.trimEnd().split("\n"),
    new Date(0),
  );
  expect(tools.length).toBeGreaterThan(0);
  expect(tools.every((tool) => tool.status !== "running")).toBe(true);
  expect(todos.map((todo) => todo.status)).toEqual(["completed", "completed", "in_progress"]);
  expect(session.compactions).toBe(1);
  expect(session.skills).toEqual(["tdd"]);
  expect(session.mcpServers).toEqual(["filesystem"]);
  expect(session.mcpErrors).toEqual(["filesystem"]);
  expect(session.tokens?.outputTokens).toBe(130 * 180);
});

test("a cold render's one budget holds the tasks, a compaction and the failed MCP call; the next render catches up", () => {
  const transcriptPath = "/session/transcript.jsonl";
  const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: "/session/cache" } });
  runtime.writeFileSync(transcriptPath, buildBenchTranscript());
  const render = () => {
    const now = runtime.now();
    return scanClaudeTranscript(transcriptPath, {
      runtime,
      now,
      readingStore: memoizeReadingStore(runtime, now),
    });
  };

  const cold = render();
  expect(cold.caughtUp).toBe(false);
  expect(cold.activity.todos).toHaveLength(8);
  expect(cold.session.compactions).toBe(1);
  expect(cold.session.mcpErrors).toEqual(["filesystem"]);

  // perf-compare times the render after one seeding render as the warm one, so that render must
  // be the one that catches up.
  const warm = render();
  expect(warm.caughtUp).toBe(true);
  expect(warm.session.compactions).toBe(2);
  expect(warm.activity.agents).toHaveLength(1);
});

test("run directly, it takes no checkout: the same bytes to stdout from any directory, or to the one path given", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-bench-transcript-"));
  try {
    const printed = spawnSync(process.execPath, [script], { cwd: directory, encoding: "utf8" });
    expect(printed.stderr).toBe("");
    expect(printed.status).toBe(0);
    expect(printed.stdout).toBe(buildBenchTranscript());

    const output = path.join(directory, "transcript.jsonl");
    const written = spawnSync(process.execPath, [script, output], { encoding: "utf8" });
    expect(written.stderr).toBe("");
    expect(written.status).toBe(0);
    expect(written.stdout).toBe("");
    expect(fs.readFileSync(output, "utf8")).toBe(buildBenchTranscript());

    // A second argument is refused: the generator takes nothing that could vary its bytes.
    const extra = spawnSync(process.execPath, [script, directory, output], { encoding: "utf8" });
    expect(extra.status).toBe(2);
    expect(extra.stderr).toContain(
      "Usage: bun scripts/perf/bench-transcript.ts [--antigravity] [output path]",
    );

    const antigravity = spawnSync(process.execPath, [script, "--antigravity"], {
      encoding: "utf8",
    });
    expect(antigravity.stdout).toBe(buildAntigravityBenchTranscript());
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
