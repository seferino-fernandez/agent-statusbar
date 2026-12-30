import { expect, test } from "bun:test";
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
