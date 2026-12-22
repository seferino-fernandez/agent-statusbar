import { expect, test, describe } from "bun:test";
import path from "node:path";
import { createHash } from "node:crypto";
import { getDefaultPlatformRuntime } from "../../src/platform/platformRuntime";
import { memoizeReadingStore } from "../../src/readings/store";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import {
  claudeTranscriptInterpreter,
  scanClaudeTranscript as scanClaudeTranscriptParts,
} from "../../src/session/claudeTranscript";
import type { ScanOptions } from "../../src/session/claudeTranscript";
import {
  AGENT_MAP_MAX,
  AGENTS_DISPLAY_MAX,
  BACKGROUND_AGENT_MAX_MS,
  NAME_SET_MAX,
  QUEUE_COMPLETIONS_MAX,
  TODO_LIST_MAX,
  TOOL_MAP_MAX,
  USAGE_BY_MESSAGE_MAX,
} from "../../src/session/claudeTranscriptState";
import { emptyActivity, emptySessionInfo } from "../../src/session/types";
import type { Activity, SessionInfo, TodoStatus } from "../../src/session/types";
import { pruneLine } from "../../src/session/recordPruner";
import {
  FINGERPRINT_BYTES,
  scanTranscript,
  TRANSCRIPT_SCAN_BUDGET_BYTES,
} from "../../src/session/transcriptCursor";
import { foldTranscriptRecords } from "../../src/session/transcriptInterpreter";
import { isTranscriptFullyScanned } from "../helpers/readings";

/**
 * The scan cache's fingerprint algorithm, restated rather than imported.
 *
 * These tests forge cache *files*, so what they need is the on-disk format, stated in the test
 * tree and readable here. This does not detect algorithm drift (a forgery hashed the reader's
 * new way still satisfies the reader), and nothing below relies on it doing so; the drift these
 * tests do catch is a *validator* going missing, which each inversion proves on its own.
 */
const fingerprintBytes = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex").slice(0, 32);

/**
 * The reader's private bounds, restated here as the numbers this suite expects to observe. Each
 * is pinned by a test that names the surviving entries, so moving one inside the reader fails
 * here rather than passing quietly.
 */
const TOOLS_DISPLAY_MAX = 20;

const TRANSCRIPT = "/tmp/session/transcript.jsonl";
const CACHE_DIR = "/tmp/session/cache";
const ENV = { AGENT_STATUSBAR_CACHE_DIR: CACHE_DIR };

type ScanInfo = Activity & SessionInfo;

/**
 * Scan options with the render clock and store accessor the registry would hand the collector:
 * one per call, on the runtime's clock read once at the call, because each call here stands for
 * one render.
 */
function withStore(options: Omit<ScanOptions, "readingStore" | "now">): ScanOptions {
  const runtime = options.runtime ?? getDefaultPlatformRuntime();
  const now = runtime.now();
  return { ...options, now, readingStore: memoizeReadingStore(runtime, now) };
}

/** Scans once and merges the `activity` and `session` parts, so a test asserts fields of both. */
function scanClaudeTranscript(
  transcriptPath: string | undefined,
  options: Omit<ScanOptions, "readingStore" | "now">,
): ScanInfo {
  const scan = scanClaudeTranscriptParts(transcriptPath, withStore(options));
  return { ...scan.activity, ...scan.session };
}

/** The instant a direct fold dates a record that carries no timestamp of its own. */
const FOLD_NOW = new Date(Date.UTC(2026, 0, 1));

/**
 * Fold `records` straight through Claude's interpreter, one JSONL line each: no cursor, no reading
 * store and no filesystem, so what a test asserts is the fold's alone.
 */
function fold(
  records: Array<unknown>,
  options: { apiDurationMs?: number; now?: Date } = {},
): ScanInfo {
  const reading = foldTranscriptRecords(
    claudeTranscriptInterpreter(options.now ?? FOLD_NOW, options.apiDurationMs),
    records.map((record) => JSON.stringify(record)),
    FOLD_NOW,
  );
  return { ...reading.activity, ...reading.session };
}

function emptyScanInfo(): ScanInfo {
  return { ...emptyActivity(), ...emptySessionInfo() };
}

class CountingTranscriptRuntime extends MockPlatformRuntime {
  requestedTranscriptBytes = 0;
  transcriptReadPlan: Array<{ start: number; length: number }> = [];

  override readFileRangeBytes(filePath: string, start: number, length: number): Uint8Array {
    if (filePath === TRANSCRIPT) {
      this.requestedTranscriptBytes += length;
      this.transcriptReadPlan.push({ start, length });
    }
    return super.readFileRangeBytes(filePath, start, length);
  }

  resetTranscriptReadCount(): void {
    this.requestedTranscriptBytes = 0;
    this.transcriptReadPlan.length = 0;
  }
}

/** The reading directory the store keeps the scan cursor under. */
const SCAN_READING_DIR = path.join(CACHE_DIR, "transcript-scan");

function scanCacheFile(runtime: MockPlatformRuntime): string {
  return path.join(SCAN_READING_DIR, runtime.readdirSync(SCAN_READING_DIR)[0]!);
}

/** The persisted scan cursor, as far as these tests read it. */
type PersistedScanCursor = {
  transcriptPath: string;
  mode: string;
  offset: number;
  size: number;
  skip: string;
  partialRecord: string;
  headBytes: string;
  fingerprint: string;
  tailFingerprint: string;
  state: {
    usageByMessageId: Array<[string, ...Array<number>]>;
    tools: Array<[string, unknown]>;
    agents: Array<[string, unknown]>;
    queueCompletions: Array<[string, string, string]>;
  };
};

/** The cursor itself, unwrapped from the store's `{ v, at, value }` envelope. */
function scanCache(runtime: MockPlatformRuntime): PersistedScanCursor {
  const envelope: { value: PersistedScanCursor } = JSON.parse(
    runtime.readFileSync(scanCacheFile(runtime)),
  );
  return envelope.value;
}

function cachedScannerOffset(runtime: MockPlatformRuntime): number {
  const cached = scanCache(runtime);
  return cached.offset + Buffer.from(cached.partialRecord, "base64").byteLength;
}

function scanBounded(runtime: CountingTranscriptRuntime) {
  runtime.resetTranscriptReadCount();
  const info = scanClaudeTranscript(TRANSCRIPT, { runtime });
  expect(runtime.requestedTranscriptBytes).toBeLessThanOrEqual(65_536);
  return info;
}

/**
 * Scan until the reader has consumed the whole transcript. One call reads at most one budget,
 * so a transcript larger than that converges over several; the cap only stops a regression from
 * hanging the suite.
 */
function scanToCompletion(runtime: MockPlatformRuntime): ScanInfo {
  const transcriptBytes = Buffer.byteLength(runtime.readFileSync(TRANSCRIPT));
  for (let render = 0; render < 512; render++) {
    const info = scanClaudeTranscript(TRANSCRIPT, { runtime });
    if (isTranscriptFullyScanned(TRANSCRIPT, transcriptBytes, runtime)) {
      return info;
    }
  }
  throw new Error("the transcript never converged");
}

/** A runtime seeded with `lines` as the transcript, ready for scanning. */
function withTranscript(lines: Array<unknown>): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime({ env: ENV });
  // The day the records are dated, so a background agent they leave open is not judged abandoned.
  runtime.setNow(FOLD_NOW);
  runtime.writeFileSync(TRANSCRIPT, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return runtime;
}

function append(runtime: MockPlatformRuntime, lines: Array<unknown>): void {
  const existing = runtime.readFileSync(TRANSCRIPT);
  runtime.writeFileSync(
    TRANSCRIPT,
    existing + lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  );
}

const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

/** A head window a forged cache entry claims: shorter than the real one, so it covers less. */
const FORGED_HEAD_BYTES = FINGERPRINT_BYTES / 4;

function toolUse(id: string, name: string, input: Record<string, unknown> = {}, sec = 1) {
  return {
    type: "assistant",
    timestamp: at(sec),
    message: { content: [{ type: "tool_use", id, name, input }] },
  };
}

function toolResult(id: string, sec = 2, isError = false) {
  return {
    type: "user",
    timestamp: at(sec),
    message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError }] },
  };
}

/**
 * A TaskCreate as Claude Code logs it: the call carries no id, and the record holding its
 * tool_result reports the id every later TaskUpdate addresses.
 */
function createdTask(toolUseId: string, taskId: string, subject: string, sec = 1) {
  return [
    toolUse(toolUseId, "TaskCreate", { subject, description: subject }, sec),
    {
      type: "user",
      timestamp: at(sec),
      toolUseResult: { task: { id: taskId, subject } },
      message: { content: [{ type: "tool_result", tool_use_id: toolUseId }] },
    },
  ];
}

/** A usage record carrying only input tokens, for reasoning about one running total. */
const inputUsageLine = (id: string, input: number, sec: number) => ({
  type: "assistant",
  timestamp: at(sec),
  message: { id, usage: { input_tokens: input, output_tokens: 0 }, content: [] },
});

describe("transcript extraction", () => {
  test("returns an empty session when the file does not exist", () => {
    const runtime = new MockPlatformRuntime();
    expect(scanClaudeTranscriptParts("/nope.jsonl", withStore({ runtime }))).toEqual({
      activity: emptyActivity(),
      session: emptySessionInfo(),
      caughtUp: true,
    });
  });

  test("pairs tool_use with tool_result and records status", () => {
    const records = [
      toolUse("t1", "Read", { file_path: "/a/b.ts" }, 1),
      toolResult("t1", 2),
      toolUse("t2", "Bash", { command: "npm   run    build" }, 3),
      toolUse("t3", "Grep", { pattern: "TODO" }, 4),
      toolResult("t3", 5, true),
    ];

    const info = fold(records);

    expect(info.tools.map((t) => [t.name, t.status, t.target])).toEqual([
      ["Read", "completed", "/a/b.ts"],
      // A running tool has no result yet; this is what drives the ◐ indicator.
      ["Bash", "running", "npm run build"],
      ["Grep", "error", "TODO"],
    ]);
    expect(info.tools[0]!.endTime?.toISOString()).toBe(at(2));
  });

  test("caps a bash preview at 31 columns, trimming the cut text before its ellipsis", () => {
    const records = [
      toolUse("t1", "Bash", { command: "y".repeat(31) }, 1),
      toolUse("t2", "Bash", { command: `${"z".repeat(29)}   tail` }, 2),
      toolUse("t3", "Bash", { command: "echo 项目目录测试文件夹名称项目目录测试" }, 3),
    ];
    const targets = fold(records).tools.map((tool) => tool.target);
    expect(targets).toEqual([
      "y".repeat(31),
      `${"z".repeat(29)}…`,
      // Five columns of `echo ` and twelve two-column characters; a thirteenth would pass 30.
      "echo 项目目录测试文件夹名称项…",
    ]);
  });

  test("uses a safe fallback when a tool name sanitizes to empty", () => {
    const records = [toolUse("t1", "\u0007", {}, 1)];

    expect(fold(records).tools[0]!.name).toBe("tool");
  });

  test("accepts an empty tool name and stores the safe fallback", () => {
    const records = [toolUse("t1", "", {}, 1)];

    expect(fold(records).tools[0]!.name).toBe("tool");
  });

  test("captures subagents separately from tools, with resolved model", () => {
    const records = [
      toolUse("a1", "Agent", { subagent_type: "Explore", description: "Find auth" }, 1),
      {
        type: "user",
        timestamp: at(9),
        toolUseResult: { resolvedModel: "claude-haiku-4-5" },
        message: { content: [{ type: "tool_result", tool_use_id: "a1" }] },
      },
    ];

    const info = fold(records);
    expect(info.tools).toHaveLength(0);
    expect(info.agents).toHaveLength(1);
    expect(info.agents[0]).toMatchObject({
      type: "Explore",
      description: "Find auth",
      status: "completed",
      // resolvedModel wins over whatever the caller asked for.
      model: "claude-haiku-4-5",
    });
  });

  test("a subagent call named Task is an ordinary tool call, not a subagent", () => {
    const records = [
      toolUse("a1", "Task", { subagent_type: "Explore", description: "Find auth" }, 1),
      toolResult("a1", 2),
    ];

    const info = fold(records);
    expect(info.agents).toEqual([]);
    expect(info.tools.map((tool) => tool.name)).toEqual(["Task"]);
  });

  test("background agents stay running until their queue record lands", () => {
    const runtime = withTranscript([
      toolUse("bg", "Agent", { subagent_type: "Explore", run_in_background: true }, 1),
      toolResult("bg", 2),
    ]);

    let info = scanClaudeTranscript(TRANSCRIPT, { runtime });
    expect(info.agents[0]!.status).toBe("running");

    append(runtime, [
      {
        type: "queue-operation",
        operation: "enqueue",
        timestamp: at(30),
        content: "<task-id>x</task-id><tool-use-id>bg</tool-use-id>",
      },
    ]);
    info = scanClaudeTranscript(TRANSCRIPT, { runtime });
    expect(info.agents[0]!.status).toBe("completed");
    expect(info.agents[0]!.endTime?.toISOString()).toBe(at(30));
  });

  /** An Agent call that never says it runs in the background, and the result that does. */
  const asyncLaunch = [
    toolUse("bg", "Agent", { subagent_type: "Explore", description: "Find auth" }, 1),
    { ...toolResult("bg", 2), toolUseResult: { isAsync: true, status: "async_launched" } },
  ];

  test("an agent whose result says it was launched in the background stays running", () => {
    // Agents run in the background by default, so the call itself names no `run_in_background`.
    const info = fold(asyncLaunch);
    expect(info.agents[0]).toMatchObject({ id: "bg", status: "running", background: true });
    expect(info.agents[0]!.endTime).toBeUndefined();
  });

  test.each([
    ["<status>completed</status>", "completed"],
    ["<status>failed</status>", "failed"],
    ["<status>killed</status>", "killed"],
    // Neither an active status nor one this build does not know can describe an agent that ended.
    ["<status>running</status>", "completed"],
    ["<status>vanished</status>", "completed"],
    ["", "completed"],
  ])("a background agent's queue record %p ends it as %s", (statusTag, status) => {
    const runtime = withTranscript(asyncLaunch);
    expect(scanClaudeTranscript(TRANSCRIPT, { runtime }).agents[0]!.status).toBe("running");
    append(runtime, [
      {
        type: "queue-operation",
        operation: "enqueue",
        timestamp: at(30),
        content: `<tool-use-id>bg</tool-use-id>${statusTag}`,
      },
    ]);
    const info = scanClaudeTranscript(TRANSCRIPT, { runtime });
    expect(info.agents[0]).toMatchObject({ id: "bg", status });
    expect(info.agents[0]!.endTime?.toISOString()).toBe(at(30));
  });

  test.each([true, false, undefined])(
    "an agent whose result is an error has failed, with run_in_background %p",
    (background) => {
      const input = { subagent_type: "Explore", run_in_background: background };
      const info = fold([toolUse("a", "Agent", input, 1), toolResult("a", 2, true)]);
      expect(info.agents[0]).toMatchObject({ id: "a", status: "failed" });
      expect(info.agents[0]!.endTime?.toISOString()).toBe(at(2));
    },
  );

  test("a background agent with no queue record is dropped once it is too old to be running", () => {
    const started = Date.parse(at(1));
    const after = (ms: number) => fold(asyncLaunch, { now: new Date(started + ms) }).agents;
    expect(after(BACKGROUND_AGENT_MAX_MS)).toHaveLength(1);
    expect(after(BACKGROUND_AGENT_MAX_MS + 1)).toEqual([]);
  });

  test("a background agent ends at its enqueue, not at a later remove of the same tool-use id", () => {
    // Only an enqueue carries the finish time. A remove naming the same id must not move it.
    const records = [
      toolUse("bg", "Agent", { subagent_type: "Explore", run_in_background: true }, 1),
      toolResult("bg", 2),
      {
        type: "queue-operation",
        operation: "enqueue",
        timestamp: at(30),
        content: "<tool-use-id>bg</tool-use-id>",
      },
      {
        type: "queue-operation",
        operation: "remove",
        timestamp: at(45),
        content: "<tool-use-id>bg</tool-use-id>",
      },
    ];

    const info = fold(records);
    expect(info.agents[0]).toMatchObject({ id: "bg", status: "completed" });
    expect(info.agents[0]!.endTime?.toISOString()).toBe(at(30));
  });

  test.each([["in a direct fold", (records: Array<unknown>) => fold(records)]])(
    "an enqueue with a tool-use id and no timestamp leaves its background agent running %s",
    (_label, read) => {
      // With no timestamp there is no finish time to record, so nothing completes the agent.
      const info = read([
        toolUse("bg", "Agent", { subagent_type: "Explore", run_in_background: true }, 1),
        toolResult("bg", 2),
        { type: "queue-operation", operation: "enqueue", content: "<tool-use-id>bg</tool-use-id>" },
      ]);

      expect(info.agents).toHaveLength(1);
      expect(info.agents[0]).toMatchObject({ id: "bg", status: "running" });
      expect(info.agents[0]!.endTime).toBeUndefined();
    },
  );

  test("tracks skills and MCP servers, and clears an MCP error on recovery", () => {
    const runtime = withTranscript([
      toolUse("s1", "Skill", { skill: "grilling" }, 1),
      toolUse("m1", "mcp__github__search_code", {}, 2),
      toolResult("m1", 3, true),
    ]);

    let info = scanClaudeTranscript(TRANSCRIPT, { runtime });
    expect(info.skills).toEqual(["grilling"]);
    expect(info.mcpServers).toEqual(["github"]);
    expect(info.mcpErrors).toEqual(["github"]);

    append(runtime, [toolUse("m2", "mcp__github__get_me", {}, 4), toolResult("m2", 5)]);
    info = scanClaudeTranscript(TRANSCRIPT, { runtime });
    expect(info.mcpErrors).toEqual([]);
  });

  test("counts compactions", () => {
    const records = [
      { type: "user", timestamp: at(0), message: { content: [] } },
      { type: "system", subtype: "compact_boundary", timestamp: at(5), compactMetadata: {} },
      { type: "assistant", timestamp: at(7), message: { content: [] } },
      { type: "system", subtype: "compact_boundary", timestamp: at(9), compactMetadata: {} },
    ];

    const info = fold(records);
    expect(info.compactions).toBe(2);
  });

  test("tracks Claude's permission mode, which the status-line payload never carries", () => {
    // A permission-mode record is a top-level object of its own:
    // {"type":"permission-mode","permissionMode":"plan"}.
    const records = [
      { type: "permission-mode", permissionMode: "default", timestamp: at(1) },
      { type: "assistant", timestamp: at(2), message: { content: [] } },
      { type: "permission-mode", permissionMode: "plan", timestamp: at(3) },
      { type: "permission-mode", permissionMode: "bypassPermissions", timestamp: at(4) },
    ];
    // It is a change log, so the most recent record is the current mode.
    expect(fold(records).permissionMode).toBe("bypassPermissions");
  });

  test("leaves permission mode undefined when the transcript never logs one", () => {
    const records = [{ type: "assistant", timestamp: at(1), message: { content: [] } }];
    expect(fold(records).permissionMode).toBeUndefined();
  });

  test("names the session by its /rename title alone, never the random slug on its records", () => {
    const slugged = { type: "user", slug: "auto-generated-slug", timestamp: at(1) };
    expect(fold([slugged]).sessionName).toBeUndefined();
    expect(
      fold([
        slugged,
        { type: "custom-title", customTitle: "my session", timestamp: at(2) },
        slugged,
      ]).sessionName,
    ).toBe("my session");
  });

  test("resolves a relative transcript path against the runtime's cwd", () => {
    // The mock filesystem holds the transcript only at its absolute path, so the stat and every
    // read must use the path resolved against `runtime.cwd()`, never the unresolved one.
    const runtime = withTranscript([
      { type: "custom-title", customTitle: "relative session", timestamp: at(1) },
    ]);
    runtime.setCwd(path.dirname(TRANSCRIPT));

    expect(scanClaudeTranscript(path.basename(TRANSCRIPT), { runtime }).sessionName).toBe(
      "relative session",
    );
    // The persisted cursor names the absolute path, so it is the same entry an absolute scan uses.
    expect(scanCache(runtime).transcriptPath).toBe(TRANSCRIPT);
    const transcriptBytes = Buffer.byteLength(runtime.readFileSync(TRANSCRIPT));
    expect(isTranscriptFullyScanned(path.basename(TRANSCRIPT), transcriptBytes, runtime)).toBe(
      true,
    );
  });
});

describe("todos", () => {
  test("a TodoWrite call is an ordinary tool call and yields no todos", () => {
    const records = [
      toolUse("w1", "TodoWrite", { todos: [{ content: "a", status: "completed" }] }, 1),
    ];

    const info = fold(records);
    expect(info.todos).toEqual([]);
    expect(info.tools.map((tool) => tool.name)).toEqual(["TodoWrite"]);
  });

  test("TaskUpdate finds a task by the id Claude Code assigned in TaskCreate's result", () => {
    const records = [
      ...createdTask("toolu_a", "1", "First", 1),
      ...createdTask("toolu_b", "2", "Second", 2),
      toolUse("u1", "TaskUpdate", { taskId: "1", status: "completed" }, 3),
      toolUse("u2", "TaskUpdate", { taskId: "2", status: "in_progress" }, 4),
    ];

    expect(fold(records).todos).toEqual([
      { content: "First", status: "completed" },
      { content: "Second", status: "in_progress" },
    ]);
  });

  test.each<[string, TodoStatus]>([
    ["pending", "pending"],
    ["not_started", "pending"],
    ["complete", "completed"],
    ["done", "completed"],
  ])("TaskUpdate's status %p moves an in-progress task to %p", (alias, expected) => {
    const records = [
      ...createdTask("toolu_a", "1", "First", 1),
      toolUse("u1", "TaskUpdate", { taskId: "1", status: "in_progress" }, 2),
      toolUse("u2", "TaskUpdate", { taskId: "1", status: alias }, 3),
    ];

    expect(fold(records).todos).toEqual([{ content: "First", status: expected }]);
  });

  test('TaskUpdate\'s status "running" moves a pending task to in_progress', () => {
    const records = [
      ...createdTask("toolu_a", "1", "First", 1),
      toolUse("u1", "TaskUpdate", { taskId: "1", status: "running" }, 2),
    ];

    expect(fold(records).todos).toEqual([{ content: "First", status: "in_progress" }]);
  });

  test("a TaskUpdate naming the tool-use id rather than the assigned id addresses nothing", () => {
    const records = [
      ...createdTask("toolu_a", "1", "First", 1),
      toolUse("u1", "TaskUpdate", { taskId: "toolu_a", status: "completed" }, 2),
    ];

    expect(fold(records).todos).toEqual([{ content: "First", status: "pending" }]);
  });

  test("TaskCreate retains only the newest bounded task state and keeps updates aligned", () => {
    const runtime = withTranscript(
      Array.from({ length: TODO_LIST_MAX + 2 }, (_, index) =>
        createdTask(`create-${index}`, String(index), `Task ${index}`),
      ).flat(),
    );

    const first = scanToCompletion(runtime);
    expect(first.todos).toHaveLength(TODO_LIST_MAX);
    expect(first.todos[0]).toEqual({ content: "Task 2", status: "pending" });
    expect(first.todos.at(-1)).toEqual({ content: "Task 201", status: "pending" });

    append(runtime, [
      toolUse("update-evicted", "TaskUpdate", { taskId: "1", status: "completed" }, 2),
      toolUse("update-retained", "TaskUpdate", { taskId: "201", status: "completed" }, 3),
    ]);
    const resumed = scanToCompletion(runtime);
    expect(resumed.todos[0]).toEqual({ content: "Task 2", status: "pending" });
    expect(resumed.todos.at(-1)).toEqual({ content: "Task 201", status: "completed" });
  });

  test("evicting the oldest task shifts every retained task id left within one scan", () => {
    // The test above updates only across a cache round trip, which rebuilds the id map from
    // the retained tail. Here the evictions and the updates share one in-memory fold, so the map
    // the updates resolve through is the one each eviction shifted. Each pair is createdTask's
    // shape cut to the fields the fold reads.
    const created = Array.from({ length: TODO_LIST_MAX + 2 }, (_, index) => [
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: `c${index}`,
              name: "TaskCreate",
              input: { subject: `T${index}` },
            },
          ],
        },
      },
      {
        type: "user",
        toolUseResult: { task: { id: String(index) } },
        message: { content: [{ type: "tool_result", tool_use_id: `c${index}` }] },
      },
    ]).flat();
    const records = [
      ...created,
      toolUse("u-middle", "TaskUpdate", { taskId: "100", status: "completed" }, 2),
    ];

    // A direct fold of every record, so no cursor or cache plays any part.
    const middle = fold(records);
    expect(middle.todos).toEqual(
      Array.from({ length: TODO_LIST_MAX }, (_, i) => ({
        content: `T${i + 2}`,
        status: i + 2 === 100 ? "completed" : "pending",
      })),
    );

    // "1" was evicted along with its task, so updating it addresses nothing.
    const evicted = fold([
      ...records,
      toolUse("u-evicted", "TaskUpdate", { taskId: "1", status: "completed" }, 3),
    ]);
    expect(evicted.todos).toEqual(middle.todos);
  });

  test("duplicate-content tasks keep distinct identities", () => {
    const records = [
      ...createdTask("c1", "1", "dupe", 1),
      ...createdTask("c2", "2", "dupe", 2),
      toolUse("u1", "TaskUpdate", { taskId: "2", status: "completed" }, 3),
    ];

    expect(fold(records).todos).toEqual([
      { content: "dupe", status: "pending" },
      { content: "dupe", status: "completed" },
    ]);
  });
});

const usageLine = (id: string | undefined, out: number, sec: number) => ({
  type: "assistant",
  timestamp: at(sec),
  message: {
    ...(id ? { id } : {}),
    usage: { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 5 },
    content: [],
  },
});

describe("token accounting", () => {
  test("a re-logged message is counted once, not twice", () => {
    const records = [
      usageLine("msg_1", 100, 1),
      usageLine("msg_1", 100, 2), // Claude Code dual-logs the same response
      usageLine("msg_2", 50, 3),
    ];

    const info = fold(records);
    expect(info.tokens.outputTokens).toBe(150);
    expect(info.tokens.inputTokens).toBe(20);
  });

  test("records without an id fall back to skipping consecutive duplicates", () => {
    const records = [
      usageLine(undefined, 100, 1),
      usageLine(undefined, 100, 2), // identical and consecutive, so skipped
      usageLine(undefined, 70, 3),
    ];
    expect(fold(records).tokens.outputTokens).toBe(170);
  });

  test("derives output throughput from the API duration", () => {
    const info = fold([usageLine("msg_1", 1000, 1)], { apiDurationMs: 4000 });
    expect(info.outputTokensPerSec).toBeCloseTo(250, 5);
  });

  test("no throughput is reported when the duration is unknown", () => {
    const records = [usageLine("msg_1", 1000, 1)];
    expect(fold(records).outputTokensPerSec).toBeUndefined();
  });

  test("the usage window persists as positional tuples, with no per-entry keys", () => {
    const runtime = withTranscript([
      usageLine("msg_1", 100, 1),
      usageLine("msg_1", 120, 2),
      usageLine("msg_2", 50, 3),
    ]);
    scanClaudeTranscript(TRANSCRIPT, { runtime });
    // [id, input, output, cache creation, cache read], in first-seen order; msg_1 holds its
    // high-water mark.
    expect(scanCache(runtime).state.usageByMessageId).toEqual([
      ["msg_1", 10, 120, 0, 5],
      ["msg_2", 10, 50, 0, 5],
    ]);
  });

  // Each forgery replaces msg_target's high-water mark. The negative row is the one an accepting
  // validator would let through to the totals: re-logging 100 against a mark of -1000 adds 1100.
  test.each([
    ["a negative count", ["msg_target", -1000, 0, 0, 0]],
    ["a non-numeric count", ["msg_target", "poison", 0, 0, 0]],
    ["a null count", ["msg_target", null, 0, 0, 0]],
    ["a missing count", ["msg_target", 100, 0, 0]],
    ["a non-string id", [7, 100, 0, 0, 0]],
    [
      "the previous version's object form",
      [
        "msg_target",
        { inputTokens: -1000, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
      ],
    ],
  ])("a persisted usage tuple with %s rejects the cursor and rescans", (_, forgedRow) => {
    const runtime = withTranscript([inputUsageLine("msg_target", 100, 1)]);
    expect(scanClaudeTranscript(TRANSCRIPT, { runtime }).tokens.inputTokens).toBe(100);

    const cachePath = scanCacheFile(runtime);
    const cached = scanCache(runtime);
    const forged = { ...cached, state: { ...cached.state, usageByMessageId: [forgedRow] } };
    runtime.writeFileSync(cachePath, envelopeAround(runtime, JSON.stringify(forged)));
    append(runtime, [inputUsageLine("msg_target", 100, 2)]);

    // Rejected, so the scan restarts from byte 0 and sees both logs of one response.
    const tokens = scanToCompletion(runtime).tokens;
    expect(tokens.inputTokens).toBe(100);
    expect(Object.values(tokens).every(Number.isFinite)).toBe(true);
  });

  // The map guards against a re-log of the same id after eviction, which depends on the DISTANCE
  // between an id's first and last log, not on session length or on the distinct ids a session
  // sees (3,070 observed). That distance, measured across a local corpus of 781 real Claude Code
  // transcripts (~232K records, 94,666 usage-bearing): global max 365 (usage-bearing
  // indices 95 to 460), second-highest 18, p99 4, p90 2, p50 1. This test pins that the cap
  // survives the measured worst-case gap, not the cap's exact value, so it stays green across cap
  // changes by design. A cap sweep puts the boundary exactly at this constant: PASS at 1024, 8192
  // and 366, FAIL at 365 and below.
  const REALISTIC_RELOG_DISTANCE = 365; // measured global-max re-log distance, see comment above

  test("a message re-logged within a realistic distance is still deduplicated", () => {
    const runtime = withTranscript([
      inputUsageLine("msg_target", 100, 1),
      // Filler between the two logs of msg_target, at the worst distance measured across 781
      // real transcripts, well inside USAGE_BY_MESSAGE_MAX, so the id is never evicted.
      ...Array.from({ length: REALISTIC_RELOG_DISTANCE }, (_, i) =>
        inputUsageLine(`filler_${i}`, 0, 2),
      ),
      inputUsageLine("msg_target", 100, 3), // Claude Code's normal dual-log of one response
    ]);

    expect(scanToCompletion(runtime).tokens.inputTokens).toBe(100); // deduplicated, not 200
  });

  test("the persisted dedup map keeps the newest USAGE_BY_MESSAGE_MAX ids and evicts the oldest", () => {
    // The target is logged first, so it is the oldest entry and the first evicted. Every filler
    // reports zero tokens, so the session total is the target's contribution alone, and there
    // are exactly enough of them to push the target out.
    const runtime = withTranscript([
      inputUsageLine("msg_target", 100, 1),
      ...Array.from({ length: USAGE_BY_MESSAGE_MAX }, (_, i) =>
        inputUsageLine(`filler_${i}`, 0, 2),
      ),
    ]);
    expect(scanToCompletion(runtime).tokens.inputTokens).toBe(100);
    const retained: Array<string> = scanCache(runtime).state.usageByMessageId.map(
      ([id]: [string, ...Array<number>]) => id,
    );
    expect(retained).toHaveLength(USAGE_BY_MESSAGE_MAX);
    expect(retained).not.toContain("msg_target");
    expect(retained).toContain("filler_0");
  });
});

const line = (name: string, index: number) =>
  JSON.stringify(toolUse(`${name}-${index}`, name, { padding: "x".repeat(1000) }, index));

// A transcript scanned once, then rewritten at `at` and grown past one scan budget. What the
// rescan from byte zero reaches is what both 512-byte windows left of the 64 KiB budget.
const progressAfterRewrite = (at: "head" | "tail"): number => {
  const runtime = new CountingTranscriptRuntime({ env: ENV });
  const first = Array.from({ length: 10 }, (_, index) => line("Read", index)).join("\n") + "\n";
  runtime.writeFileSync(TRANSCRIPT, first);
  scanBounded(runtime);
  expect(cachedScannerOffset(runtime)).toBe(Buffer.byteLength(first));

  // Same length either way: the first record's name sits in the head window, and the last
  // record's padding in the tail window.
  const lastPadding = first.lastIndexOf("xxxx");
  const rewritten =
    at === "head"
      ? first.replace('"name":"Read"', '"name":"Edit"')
      : first.slice(0, lastPadding) + "yyyy" + first.slice(lastPadding + 4);
  const grown = Array.from({ length: 80 }, (_, index) => line("Grep", index)).join("\n");
  runtime.writeFileSync(TRANSCRIPT, rewritten + grown + "\n");
  scanBounded(runtime);
  return cachedScannerOffset(runtime);
};

describe("incremental scanning", () => {
  test("a resumed scan matches a scan of the whole file", () => {
    const first = [
      toolUse("t1", "Read", { file_path: "/a.ts" }, 1),
      toolResult("t1", 2),
      toolUse("s1", "Skill", { skill: "tdd" }, 3),
      {
        type: "assistant",
        timestamp: at(4),
        message: { id: "m1", usage: { output_tokens: 40 }, content: [] },
      },
    ];
    const second = [
      toolUse("t2", "Edit", { file_path: "/b.ts" }, 5),
      { type: "system", subtype: "compact_boundary", timestamp: at(6), compactMetadata: {} },
      {
        type: "assistant",
        timestamp: at(7),
        message: { id: "m2", usage: { output_tokens: 60 }, content: [] },
      },
    ];

    const incremental = withTranscript(first);
    scanClaudeTranscript(TRANSCRIPT, { runtime: incremental }); // warms the cache
    append(incremental, second);
    const resumed = scanClaudeTranscript(TRANSCRIPT, { runtime: incremental });

    const full = withTranscript([...first, ...second]);
    const oneShot = scanClaudeTranscript(TRANSCRIPT, { runtime: full });

    expect(resumed).toEqual(oneShot);
    expect(resumed.tokens.outputTokens).toBe(100);
    expect(resumed.compactions).toBe(1);
  });

  test("an oversized UTF-8 record is discarded incrementally before a valid record", () => {
    const runtime = new CountingTranscriptRuntime({ env: ENV });
    const valid = JSON.stringify(toolUse("after", "Edit", { file_path: "/after.ts" }, 2));
    runtime.writeFileSync(TRANSCRIPT, `${"é".repeat(75_000)}\n${valid}\n`);

    expect(scanBounded(runtime).tools).toHaveLength(0);
    expect(scanCache(runtime)).toMatchObject({
      offset: 0,
      mode: "record",
    });
    expect(Buffer.from(scanCache(runtime).partialRecord, "base64")).toHaveLength(65_536);

    let info = emptyScanInfo();
    for (let render = 0; render < 4; render++) {
      info = scanBounded(runtime);
    }
    expect(info.tools.map((tool) => [tool.name, tool.target])).toEqual([["Edit", "/after.ts"]]);
    expect(scanCache(runtime)).toMatchObject({
      offset: runtime.statSync(TRANSCRIPT)!.size,
      mode: "record",
    });
  });

  test("valid JSON inside a discarded oversized record is not resumed into as a record", () => {
    // The entry's `mode` is the only thing that remembers the scanner is mid-record. Without it
    // persisting, the next render treats the byte it stopped on as a record boundary, and an
    // oversized line whose tail is well-formed JSON injects a tool that was never logged.
    const runtime = new CountingTranscriptRuntime({ env: ENV });
    const injected = JSON.stringify(toolUse("injected", "Injected", {}, 5));
    // One byte past the budget: the first render retains the whole budget as a legal partial,
    // the second sees the byte that proves the record oversized and stops exactly here.
    const prefix = "x".repeat(TRANSCRIPT_SCAN_BUDGET_BYTES + 1);
    runtime.writeFileSync(TRANSCRIPT, `${prefix}${injected}\n`);
    expect(runtime.readFileSync(TRANSCRIPT).indexOf(injected)).toBe(
      TRANSCRIPT_SCAN_BUDGET_BYTES + 1,
    );

    let info = emptyScanInfo();
    for (let render = 0; render < 4; render++) {
      info = scanBounded(runtime);
    }

    expect(info.tools).toHaveLength(0);
    expect(scanCache(runtime)).toMatchObject({
      offset: runtime.statSync(TRANSCRIPT)!.size,
      mode: "record",
      partialRecord: "",
    });
  });

  test("a growing legal 65,000-byte record is retained across validated windows", () => {
    const runtime = new CountingTranscriptRuntime({ env: ENV });
    const base = JSON.stringify({ ...toolUse("legal", "Read", {}, 1), padding: "" });
    const record = JSON.stringify({
      ...toolUse("legal", "Read", {}, 1),
      padding: "x".repeat(65_000 - Buffer.byteLength(base)),
    });
    expect(Buffer.byteLength(record)).toBe(65_000);

    runtime.writeFileSync(TRANSCRIPT, record.slice(0, 20_000));
    scanBounded(runtime);
    expect(cachedScannerOffset(runtime)).toBe(20_000);

    runtime.writeFileSync(TRANSCRIPT, record.slice(0, 40_000));
    scanBounded(runtime);
    expect(cachedScannerOffset(runtime)).toBe(40_000);

    runtime.writeFileSync(TRANSCRIPT, record);
    scanBounded(runtime);
    expect(cachedScannerOffset(runtime)).toBe(65_000);
    expect(scanCache(runtime).mode).toBe("record");

    runtime.writeFileSync(TRANSCRIPT, `${record}\n`);
    const info = scanBounded(runtime);
    expect(info.tools.map((tool) => tool.name)).toEqual(["Read"]);
    expect(scanCache(runtime).offset).toBe(65_001);
  });

  test("an exactly 65,536-byte record remains legal across a cache hit", () => {
    const runtime = new CountingTranscriptRuntime({ env: ENV });
    const base = JSON.stringify({ ...toolUse("exact", "Read", {}, 1), padding: "" });
    const record = JSON.stringify({
      ...toolUse("exact", "Read", {}, 1),
      padding: "x".repeat(65_536 - Buffer.byteLength(base)),
    });
    runtime.writeFileSync(TRANSCRIPT, record);

    expect(scanBounded(runtime).tools).toHaveLength(0);
    expect(Buffer.from(scanCache(runtime).partialRecord, "base64")).toHaveLength(65_536);

    runtime.writeFileSync(TRANSCRIPT, `${record}\n`);
    expect(scanBounded(runtime).tools.map((tool) => tool.name)).toEqual(["Read"]);
    expect(scanCache(runtime).offset).toBe(65_537);
  });

  test("a growing 300,000-byte record discards monotonically then parses a valid record", () => {
    const runtime = new CountingTranscriptRuntime({ env: ENV });
    const oversized = "é".repeat(150_000);
    const valid = JSON.stringify(toolUse("after-growing", "Edit", {}, 2));
    let previousProgress = 0;

    for (let bytes = 60_000; bytes <= 300_000; bytes += 60_000) {
      const suffix = bytes === 300_000 ? `\n${valid}\n` : "";
      runtime.writeFileSync(
        TRANSCRIPT,
        Buffer.from(oversized).subarray(0, bytes).toString() + suffix,
      );
      const info = scanBounded(runtime);
      const progress = cachedScannerOffset(runtime);
      expect(progress).toBeGreaterThan(previousProgress);
      previousProgress = progress;
      if (bytes < 300_000) {
        expect(info.tools).toHaveLength(0);
      }
    }

    while (cachedScannerOffset(runtime) < runtime.statSync(TRANSCRIPT)!.size) {
      const progress = cachedScannerOffset(runtime);
      scanBounded(runtime);
      expect(cachedScannerOffset(runtime)).toBeGreaterThan(progress);
    }

    expect(scanCache(runtime)).toMatchObject({
      offset: runtime.statSync(TRANSCRIPT)!.size,
      mode: "record",
      partialRecord: "",
    });
    expect(scanBounded(runtime).tools.map((tool) => tool.name)).toEqual(["Edit"]);
  });

  test("same-size same-mtime head replacement invalidates partial-record state immediately", () => {
    const runtime = new CountingTranscriptRuntime({ env: ENV });
    const complete = JSON.stringify(toolUse("old", "Read", {}, 1)) + "\n";
    const partial = JSON.stringify({ type: "user", content: "x".repeat(20_000) }).slice(0, -1);
    runtime.writeFileSync(TRANSCRIPT, complete + partial);
    expect(scanBounded(runtime).tools.map((tool) => tool.name)).toEqual(["Read"]);
    expect(Buffer.from(scanCache(runtime).partialRecord, "base64").byteLength).toBeGreaterThan(0);

    const original = runtime.readFileSync(TRANSCRIPT);
    const replacement = original.replace('"name":"Read"', '"name":"Edit"');
    expect(Buffer.byteLength(replacement)).toBe(Buffer.byteLength(original));
    runtime.writeFileSync(TRANSCRIPT, replacement);

    expect(scanBounded(runtime).tools.map((tool) => tool.name)).toEqual(["Edit"]);
  });

  test("a head mismatch still spends both fingerprint windows before reading records", () => {
    expect(progressAfterRewrite("head")).toBe(64 * 1024 - 2 * 512);
    expect(progressAfterRewrite("tail")).toBe(64 * 1024 - 2 * 512);
  });

  test("replacement and truncation detection remain bounded", () => {
    const runtime = new CountingTranscriptRuntime({ env: ENV });
    const records = (name: string, count: number) =>
      Array.from({ length: count }, (_, index) =>
        toolUse(`${name}-${index}`, name, { padding: "x".repeat(9000) }, index),
      );
    runtime.writeFileSync(
      TRANSCRIPT,
      records("Read", 12)
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    );
    for (let render = 0; render < 4; render++) {
      scanBounded(runtime);
    }

    runtime.writeFileSync(
      TRANSCRIPT,
      records("Write", 13)
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    );
    let replaced = emptyScanInfo();
    for (let render = 0; render < 5; render++) {
      replaced = scanBounded(runtime);
    }
    expect(replaced.tools.every((tool) => tool.name === "Write")).toBe(true);

    runtime.writeFileSync(TRANSCRIPT, JSON.stringify(toolUse("only", "Glob", {}, 1)) + "\n");
    expect(scanBounded(runtime).tools.map((tool) => tool.name)).toEqual(["Glob"]);
  });

  test("a self-consistent shortened head cache cannot hide a middle same-size rewrite", () => {
    // The leading record is short on purpose: it puts the tool name inside the honest head
    // window but past the shorter one a forged entry would claim, which is the only band where
    // the exact-length check is what decides the outcome.
    const runtime = withTranscript([
      {
        type: "user",
        timestamp: at(1),
        message: { content: "x".repeat(40) },
      },
      toolUse("tool", "Read", { padding: "y".repeat(700) }, 2),
      {
        type: "user",
        timestamp: at(3),
        message: { content: "z".repeat(700) },
      },
    ]);
    expect(scanClaudeTranscript(TRANSCRIPT, { runtime }).tools[0]!.name).toBe("Read");

    const original = runtime.readFileSync(TRANSCRIPT);
    const rewriteAt = original.indexOf('"name":"Read"');
    const rewriteEnd = rewriteAt + '"name":"Read"'.length;
    // The rewrite is strictly inside the band an honest head window covers and the forged one
    // abandons, and outside the tail window, so nothing but the head fingerprint can catch it.
    expect(rewriteAt).toBeGreaterThanOrEqual(FORGED_HEAD_BYTES);
    expect(rewriteEnd).toBeLessThanOrEqual(FINGERPRINT_BYTES);
    expect(rewriteEnd).toBeLessThan(Buffer.byteLength(original) - FINGERPRINT_BYTES);

    const cachePath = scanCacheFile(runtime);
    const cached = scanCache(runtime);
    const shortenedHead = Buffer.from(cached.headBytes, "base64").subarray(0, FORGED_HEAD_BYTES);
    const tampered = {
      ...cached,
      headBytes: shortenedHead.toString("base64"),
      fingerprint: fingerprintBytes(shortenedHead),
    };
    // This forged entry is within both upper bounds (FINGERPRINT_BYTES and its own size) and is
    // self-consistent.
    expect(shortenedHead.byteLength).toBeLessThanOrEqual(FINGERPRINT_BYTES);
    expect(shortenedHead.byteLength).toBeLessThanOrEqual(tampered.size);
    expect(fingerprintBytes(shortenedHead)).toBe(tampered.fingerprint);
    runtime.writeFileSync(cachePath, envelopeAround(runtime, JSON.stringify(tampered)));

    const replacement = original.replace('"name":"Read"', '"name":"Edit"');
    expect(Buffer.byteLength(replacement)).toBe(Buffer.byteLength(original));
    expect(replacement.slice(0, FORGED_HEAD_BYTES)).toBe(original.slice(0, FORGED_HEAD_BYTES));
    expect(replacement.slice(-FINGERPRINT_BYTES)).toBe(original.slice(-FINGERPRINT_BYTES));
    runtime.writeFileSync(TRANSCRIPT, replacement);

    expect(scanClaudeTranscript(TRANSCRIPT, { runtime }).tools[0]!.name).toBe("Edit");

    // Rejection alone would only be a cache miss. The entry that rescan wrote must cover the
    // rewritten region too, so the next same-size rewrite in the same band is caught rather
    // than resumed over: the file keeps its size and its mtime, leaving the restored head
    // window as the only thing that can notice.
    const restoredHead = Buffer.from(scanCache(runtime).headBytes, "base64");
    expect(restoredHead.byteLength).toBe(FINGERPRINT_BYTES);
    expect(restoredHead.subarray(rewriteAt, rewriteEnd).toString()).toBe('"name":"Edit"');

    const again = replacement.replace('"name":"Edit"', '"name":"Glob"');
    expect(Buffer.byteLength(again)).toBe(Buffer.byteLength(replacement));
    runtime.writeFileSync(TRANSCRIPT, again);
    expect(runtime.statSync(TRANSCRIPT)!.size).toBe(Buffer.byteLength(original));
    expect(scanClaudeTranscript(TRANSCRIPT, { runtime }).tools[0]!.name).toBe("Glob");
  });

  test("a same-size replacement preserving both fingerprints is rescanned after mtime changes", () => {
    const runtime = withTranscript([
      {
        type: "user",
        timestamp: at(1),
        message: { content: "x".repeat(600) },
      },
      toolUse("tool", "Read", { file_path: "/old.ts" }, 2),
      {
        type: "user",
        timestamp: at(3),
        message: { content: "y".repeat(600) },
      },
    ]);
    expect(scanClaudeTranscript(TRANSCRIPT, { runtime }).tools[0]!.name).toBe("Read");

    const original = runtime.readFileSync(TRANSCRIPT);
    const replacement = original.replace('"name":"Read"', '"name":"Edit"');
    expect(Buffer.byteLength(replacement)).toBe(Buffer.byteLength(original));
    expect(replacement.slice(0, 512)).toBe(original.slice(0, 512));
    expect(replacement.slice(-512)).toBe(original.slice(-512));
    runtime.setNow(new Date("2030-01-01T00:00:00.000Z"));
    runtime.writeFileSync(TRANSCRIPT, replacement);

    expect(scanClaudeTranscript(TRANSCRIPT, { runtime }).tools[0]!.name).toBe("Edit");
  });

  test("malformed lines are skipped without aborting the scan", () => {
    const runtime = new MockPlatformRuntime();
    runtime.writeFileSync(
      TRANSCRIPT,
      [
        JSON.stringify(toolUse("t1", "Read", {}, 1)),
        "{ this is not json",
        "",
        JSON.stringify(toolUse("t2", "Edit", {}, 2)),
      ].join("\n") + "\n",
    );
    expect(scanClaudeTranscript(TRANSCRIPT, { runtime }).tools).toHaveLength(2);
  });

  test("a bare null record is skipped without aborting the scan", () => {
    const records = [toolUse("t1", "Read", {}, 1), null, toolUse("t2", "Edit", {}, 2)];

    expect(fold(records).tools).toHaveLength(2);
  });

  test("a null content block is skipped without aborting the scan", () => {
    const records = [
      toolUse("t1", "Read", {}, 1),
      { type: "assistant", timestamp: at(2), message: { content: [null] } },
      toolUse("t2", "Edit", {}, 3),
    ];

    expect(fold(records).tools).toHaveLength(2);
  });

  test("a queue record with non-string content is skipped without aborting the scan", () => {
    const records = [
      toolUse("t1", "Read", {}, 1),
      {
        type: "queue-operation",
        operation: "enqueue",
        timestamp: at(2),
        content: ["unexpected"],
      },
      toolUse("t2", "Edit", {}, 3),
    ];

    expect(fold(records).tools).toHaveLength(2);
  });

  test("a queued user prompt with no tool-use id is skipped without aborting the scan", () => {
    // The common queue record (a prompt typed while Claude works) names no tool-use id.
    // A scan that threw on it would never save progress past it, blanking every transcript widget.
    const records = [
      toolUse("t1", "Read", {}, 1),
      { type: "queue-operation", operation: "enqueue", timestamp: at(2), content: "just run it" },
      toolUse("t2", "Edit", {}, 3),
    ];

    expect(fold(records).tools.map((tool) => tool.name)).toEqual(["Read", "Edit"]);
  });

  test("a cold scan reads exactly the scan budget", () => {
    // Built from the imported constant, not a hardcoded byte count, so this stays meaningful at
    // any budget value: large enough to force the scanner to hit whatever ceiling is configured.
    const lineCount = Math.ceil((TRANSCRIPT_SCAN_BUDGET_BYTES * 3) / 9100) + 1;
    const runtime = new CountingTranscriptRuntime({ env: ENV });
    runtime.writeFileSync(
      TRANSCRIPT,
      Array.from({ length: lineCount }, (_, index) =>
        JSON.stringify(toolUse(`t${index}`, "Read", { padding: "x".repeat(9000) }, index)),
      ).join("\n") + "\n",
    );
    const transcriptBytes = runtime.statSync(TRANSCRIPT)!.size;
    expect(transcriptBytes).toBeGreaterThan(TRANSCRIPT_SCAN_BUDGET_BYTES);

    // A cold scan: no cursor to resume, so no fingerprint windows, only the record read.
    scanClaudeTranscript(TRANSCRIPT, { runtime });
    const actualScanCeiling = runtime.requestedTranscriptBytes;

    // The scanner's observed behaviour must equal the shared constant exactly, not merely sit
    // under some literal that happens to match it.
    expect(actualScanCeiling).toBe(TRANSCRIPT_SCAN_BUDGET_BYTES);
  });
});

describe("bounds on untrusted input", () => {
  const OVERFLOW = 15;

  test("only the most recent tools are surfaced", () => {
    const lines = Array.from({ length: TOOLS_DISPLAY_MAX + OVERFLOW }, (_, i) =>
      toolUse(`t${i}`, "Read", { file_path: `/f${i}.ts` }, i),
    );
    const info = scanClaudeTranscript(TRANSCRIPT, { runtime: withTranscript(lines) });
    // Naming the survivors, not counting them: an off-by-one at either end of the window would
    // keep the length right and the contents wrong.
    expect(info.tools.map((tool) => tool.target)).toEqual(
      Array.from({ length: TOOLS_DISPLAY_MAX }, (_, i) => `/f${OVERFLOW + i}.ts`),
    );
  });

  test("the retained tool map does not grow without bound", () => {
    const lines = Array.from({ length: TOOL_MAP_MAX + OVERFLOW }, (_, i) =>
      toolUse(`t${i}`, "Read", {}, i),
    );
    const runtime = withTranscript(lines);
    scanClaudeTranscript(TRANSCRIPT, { runtime });
    // The persisted map keeps far more than is displayed, because a tool_result can arrive
    // many records after its tool_use, but it keeps the newest, and it keeps a bounded number.
    const retained: Array<string> = scanCache(runtime).state.tools.map(
      ([id]: [string, unknown]) => id,
    );
    expect(retained).toEqual(Array.from({ length: TOOL_MAP_MAX }, (_, i) => `t${OVERFLOW + i}`));
  });

  test("distinct skill names are capped", () => {
    const lines = Array.from({ length: NAME_SET_MAX + OVERFLOW }, (_, i) =>
      toolUse(`s${i}`, "Skill", { skill: `skill-${i}` }, i),
    );
    const info = scanClaudeTranscript(TRANSCRIPT, { runtime: withTranscript(lines) });
    expect(info.skills).toEqual(
      Array.from({ length: NAME_SET_MAX }, (_, i) => `skill-${OVERFLOW + i}`),
    );
  });

  test("terminal control sequences in transcript text are neutralized", () => {
    const runtime = withTranscript([
      toolUse("t1", "Read", { file_path: "/a\x1b[31mred\x07.ts" }, 1),
    ]);
    const target = scanClaudeTranscript(TRANSCRIPT, { runtime }).tools[0]!.target!;
    expect(target).not.toContain("\x1b");
    expect(target).not.toContain("\x07");
    // Control bytes become spaces, so the text stays readable and inert.
    expect(target).toBe("/a [31mred .ts");
  });

  test("an over-long CJK or emoji name is capped at 64 columns between grapheme clusters", () => {
    const records = [
      toolUse("s1", "Skill", { skill: "界".repeat(40) }, 1),
      toolUse("s2", "Skill", { skill: "👩‍💻".repeat(40) }, 2),
      toolUse("t1", "界".repeat(40), {}, 3),
    ];
    const info = fold(records);
    expect(info.skills).toEqual([`${"界".repeat(31)}…`, `${"👩‍💻".repeat(31)}…`]);
    expect(info.tools.map((tool) => tool.name)).toContain(`${"界".repeat(31)}…`);
  });
});

describe("unpinned caps", () => {
  test("the retained agent map does not grow without bound", () => {
    const OVERFLOW = 1;
    const lines = Array.from({ length: AGENT_MAP_MAX + OVERFLOW }, (_, i) =>
      toolUse(`a${i}`, "Agent", { subagent_type: "Explore" }, i),
    );
    const runtime = withTranscript(lines);
    scanClaudeTranscript(TRANSCRIPT, { runtime });
    // Naming the survivors, not counting them: the persisted map keeps far more than is
    // displayed (a tool_result, or here a completion record, can arrive long after its
    // tool_use), but it keeps the newest, and it keeps a bounded number.
    const retained: Array<string> = scanCache(runtime).state.agents.map(
      ([id]: [string, unknown]) => id,
    );
    expect(retained).toEqual(Array.from({ length: AGENT_MAP_MAX }, (_, i) => `a${OVERFLOW + i}`));
  });

  test("only the most recently invoked subagents are surfaced", () => {
    const OVERFLOW = 1;
    const lines = Array.from({ length: AGENTS_DISPLAY_MAX + OVERFLOW }, (_, i) =>
      toolUse(`g${i}`, "Agent", { subagent_type: "Explore" }, i),
    );
    // Well under AGENT_MAP_MAX, so nothing here is evicted from the retained map; this isolates
    // the display slice from the retention cap above.
    const info = scanClaudeTranscript(TRANSCRIPT, { runtime: withTranscript(lines) });
    expect(info.agents.map((a) => a.id)).toEqual(
      Array.from({ length: AGENTS_DISPLAY_MAX }, (_, i) => `g${OVERFLOW + i}`),
    );
  });

  test("a background agent's completion survives its queue record aging out of the ring", () => {
    // Scan 1 sees the Agent call and its enqueue together, and the join runs before the cache is
    // published, so "completed" and its endTime are written into the agent and persisted. Scan 2
    // appends enough unrelated enqueues to evict the original from the 200-entry ring, so the join
    // input is gone for good. A cache that held `running` would leave nothing to re-derive the
    // completion from, and the agent would tick upward forever.
    const runtime = withTranscript([
      toolUse("bg", "Agent", { subagent_type: "Explore", run_in_background: true }, 1),
      {
        type: "queue-operation",
        operation: "enqueue",
        timestamp: at(30),
        content: "<tool-use-id>bg</tool-use-id>",
      },
    ]);

    const first = scanClaudeTranscript(TRANSCRIPT, { runtime });
    expect(first.agents[0]).toMatchObject({ id: "bg", status: "completed" });
    expect(first.agents[0]!.endTime?.toISOString()).toBe(at(30));

    // QUEUE_COMPLETIONS_MAX distinct new ids, so "bg", the ring's oldest, is evicted.
    append(
      runtime,
      Array.from({ length: QUEUE_COMPLETIONS_MAX }, (_, i) => ({
        type: "queue-operation",
        operation: "enqueue",
        timestamp: at(100 + i),
        content: `<tool-use-id>other${i}</tool-use-id>`,
      })),
    );

    const second = scanClaudeTranscript(TRANSCRIPT, { runtime });
    expect(scanCache(runtime).state.queueCompletions.map(([id]) => id)).not.toContain("bg");
    expect(second.agents[0]).toMatchObject({ id: "bg", status: "completed" });
    expect(second.agents[0]!.endTime?.toISOString()).toBe(at(30));
  });

  test("a completion still inside the queue-completions cap completes its background agent", () => {
    const OVERFLOW = 1;
    const total = QUEUE_COMPLETIONS_MAX + OVERFLOW;
    // 201 distinct enqueue records, so the oldest (q0) is evicted the moment the 201st
    // (q200) is inserted; q1 is the oldest survivor, right at the boundary.
    const enqueues = Array.from({ length: total }, (_, i) => ({
      type: "queue-operation",
      operation: "enqueue",
      timestamp: at(i),
      content: `<tool-use-id>q${i}</tool-use-id>`,
    }));
    const lines = [
      ...enqueues,
      // One Agent block, so AGENT_MAP_MAX plays no part; this isolates the completions cap.
      toolUse("q1", "Agent", { subagent_type: "Explore", run_in_background: true }, 1001),
    ];
    const info = scanClaudeTranscript(TRANSCRIPT, { runtime: withTranscript(lines) });
    const boundaryRetained = info.agents.find((a) => a.id === "q1")!;

    // Its completion record survived, so it completes at exactly the enqueue's timestamp.
    expect(boundaryRetained.status).toBe("completed");
    expect(boundaryRetained.endTime?.toISOString()).toBe(at(1));
  });
});

// On-disk fingerprint golden. Nothing else in this suite fails if `fingerprintBytes`
// (`src/session/transcriptCursor.ts`) moves its byte window or its digest slice. The two hex
// strings below are the on-disk cache format: the fingerprints `scanClaudeTranscript` writes for
// the fixed content below, matching a sha256 over the same byte ranges. A deliberate algorithm
// change must update both literals, and invalidates every warm cache already on disk; this test
// makes that cost visible.

describe("scan-cache fingerprint golden", () => {
  test("the on-disk fingerprint and tailFingerprint match the golden hex for a fixed transcript prefix", () => {
    // Longer than FINGERPRINT_BYTES (512) so both the head and tail windows are the real
    // 512-byte windows, not the short-file edge case; short enough to scan to completion in one
    // call, so both windows are computed over the file's final, converged state.
    const FIXED_CONTENT = "x".repeat(600) + "\n";
    const runtime = new MockPlatformRuntime({ env: ENV });
    runtime.writeFileSync(TRANSCRIPT, FIXED_CONTENT);

    scanClaudeTranscript(TRANSCRIPT, { runtime });

    const cached = scanCache(runtime);
    expect(cached.fingerprint).toBe("64164443bb63e338ef1cfdb12a57117c");
    expect(cached.tailFingerprint).toBe("d45c5a2875b6a84b45da8ff880b75c07");
  });
});

// Cache validator inversions.
//
// Each test below forges a cache entry that breaks exactly one `decodeCursorEntry` check while
// satisfying every other one, and pairs it with a scanner state naming a tool the transcript
// never contained. A rejected entry forces a rescan and the ghost never appears; an accepted
// one resumes the forged state and reports the ghost, so each test fails with its own check
// deleted from `src/session/transcriptCursor.ts`.
//
// Nothing here reaches into the reader: the forgery is a cache *file*, written where the reader
// will look for it, and the verdict is read off `scanClaudeTranscript`'s own output.

/** A tool no transcript in this file contains: seeing it proves a forged entry was accepted. */
const GHOST = "GhostFromCache";

const GHOST_TOOL: [string, unknown] = [
  "ghost",
  { id: "ghost", name: GHOST, status: "completed", startTime: at(9) },
];

/** A cache entry under forgery, where any field may hold any shape. */
type ForgeableEntry = Record<string, unknown>;

/**
 * Re-wrap a forged cursor in the envelope the store persists it inside, keeping the `at` stamp
 * the real publication wrote so freshness is unchanged and only the forgery is under test.
 */
function envelopeAround(runtime: MockPlatformRuntime, forgedValue: string): string {
  const envelope = JSON.parse(runtime.readFileSync(scanCacheFile(runtime))) as {
    v: number;
    at: number;
  };
  return `{"v":${envelope.v},"at":${envelope.at},"value":${forgedValue}}`;
}

/** The warm entry with its scanner state replaced by one naming {@link GHOST}. */
function withGhostState(entry: ForgeableEntry) {
  return {
    ...entry,
    state: { ...(entry.state as ForgeableEntry), tools: [GHOST_TOOL] },
  };
}

/**
 * Rewrite the warm cache entry as `forge` describes and return the tool names the next scan
 * reports. `forge` may return raw JSON text for payloads `JSON.stringify` cannot produce.
 */
function scanWithForgedCache(
  runtime: MockPlatformRuntime,
  forge: (entry: ForgeableEntry) => ForgeableEntry | string,
): Array<string> {
  return scanResultWithForgedCache(runtime, forge).tools.map((tool) => tool.name);
}

/** Rewrite the warm cache entry as `forge` describes and return the next scan's full result. */
function scanResultWithForgedCache(
  runtime: MockPlatformRuntime,
  forge: (entry: ForgeableEntry) => ForgeableEntry | string,
): ScanInfo {
  const cachePath = scanCacheFile(runtime);
  const entry = scanCache(runtime) as ForgeableEntry;
  const forged = forge(withGhostState(entry));
  const value = typeof forged === "string" ? forged : JSON.stringify(forged);
  runtime.writeFileSync(cachePath, envelopeAround(runtime, value));
  return scanClaudeTranscript(TRANSCRIPT, { runtime });
}

/** Base64 of `bytes`, the encoding every raw window in a cache entry uses. */
const encode = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

/** Decode a base64 field of a cache entry. */
const decode = (value: unknown): Buffer => Buffer.from(value as string, "base64");

/**
 * A transcript longer than both fingerprint windows, scanned once so its cache entry is warm,
 * complete (offset at EOF, no retained partial) and internally consistent.
 */
function warmCache(): MockPlatformRuntime {
  const runtime = withTranscript([
    { type: "user", timestamp: at(1), message: { content: "x".repeat(600) } },
    toolUse("real", "Read", { file_path: "/real.ts" }, 2),
    { type: "user", timestamp: at(3), message: { content: "z".repeat(600) } },
  ]);
  expect(scanClaudeTranscript(TRANSCRIPT, { runtime }).tools.map((t) => t.name)).toEqual(["Read"]);
  return runtime;
}

/**
 * {@link warmCache}'s transcript, then an unterminated record with a 70,000-byte string, scanned to
 * the end of the file: the entry is parked in pruning mode inside a cut string.
 */
function parkedPruningCache(): MockPlatformRuntime {
  const runtime = warmCache();
  const unterminated = `{"type":"user","message":{"content":"${"x".repeat(70_000)}`;
  runtime.writeFileSync(TRANSCRIPT, runtime.readFileSync(TRANSCRIPT) + unterminated);
  scanToCompletion(runtime);
  expect(scanCache(runtime)).toMatchObject({ mode: "pruning", skip: "string", partialRecord: "" });
  return runtime;
}

describe("cache validator inversions", () => {
  test("the ghost state alone is accepted, so every rejection below is the check's doing", () => {
    expect(scanWithForgedCache(warmCache(), (entry) => entry)).toEqual([GHOST]);
  });

  test("the ghost state parked in pruning mode inside a cut string is accepted", () => {
    expect(scanWithForgedCache(parkedPruningCache(), (entry) => entry)).toEqual([GHOST]);
  });

  test("persisted todo ids stay aligned when the retained tail is revived", () => {
    const runtime = warmCache();
    const todos = Array.from({ length: TODO_LIST_MAX + 2 }, (_, index) => ({
      content: `Task ${index}`,
      status: "pending",
    }));
    append(runtime, [
      toolUse("update-dropped", "TaskUpdate", { taskId: "dropped", status: "completed" }, 4),
      toolUse("update-retained", "TaskUpdate", { taskId: "retained", status: "completed" }, 5),
    ]);

    const result = scanResultWithForgedCache(runtime, (entry) => ({
      ...entry,
      state: {
        ...(entry.state as ForgeableEntry),
        todos,
        taskIdToIndex: [
          ["dropped", 0],
          ["retained", TODO_LIST_MAX],
        ],
      },
    }));

    const dropped = todos.length - TODO_LIST_MAX;
    expect(result.todos.map((todo) => todo.content)).toEqual(
      todos.slice(dropped).map((todo) => todo.content),
    );
    // The retained id addressed `TODO_LIST_MAX` before the trim and must address the same task
    // after it; the dropped one must address nothing rather than aliasing onto the first survivor.
    expect(result.todos.at(-2)).toEqual({
      content: `Task ${TODO_LIST_MAX}`,
      status: "completed",
    });
    expect(result.todos[0]).toEqual({ content: `Task ${dropped}`, status: "pending" });
  });

  // Seven clauses in decodeCursorEntry have no test here. Each is subsumed by a neighbour that
  // rejects the same payload, and carries a `subsumed by` note naming that neighbour in
  // `src/session/transcriptCursor.ts`. A forgery aimed at one is rejected by its neighbour, so its
  // test would stay green with the clause removed and prove nothing. The seven are `!parsed`,
  // `typeof mtimeMs`, `typeof fingerprint`, `headBytes.byteLength > size`,
  // `typeof tailFingerprint`, the tail-length check, and `!parsed.state`.

  test("an entry describing a different transcript path is rejected", () => {
    const names = scanWithForgedCache(warmCache(), (entry) => ({
      ...entry,
      transcriptPath: "/tmp/session/someone-elses.jsonl",
    }));
    expect(names).toEqual(["Read"]);
  });

  test("a non-numeric offset is rejected even when every window agrees with it", () => {
    // "" coerces through the remaining arithmetic as zero, so the tail windows can be made
    // self-consistent with it; only the type check stands between it and a resumed scan.
    const names = scanWithForgedCache(warmCache(), (entry) => ({
      ...entry,
      offset: "",
      tailBytes: "",
      tailFingerprint: fingerprintBytes(new Uint8Array()),
    }));
    expect(names).toEqual(["Read"]);
  });

  test("a negative offset is rejected even when the retained prefix cancels it out", () => {
    const names = scanWithForgedCache(warmCache(), (entry) => ({
      ...entry,
      offset: -1,
      partialRecord: encode(Buffer.from("x")),
      tailBytes: "",
      tailFingerprint: fingerprintBytes(new Uint8Array()),
    }));
    expect(names).toEqual(["Read"]);
  });

  test("a mode that is not one of the three is rejected", () => {
    const names = scanWithForgedCache(warmCache(), (entry) => ({ ...entry, mode: "yes" }));
    expect(names).toEqual(["Read"]);
  });

  test("a non-string partial record is rejected", () => {
    // A byte array decodes exactly like the base64 string it replaces, so every length and
    // fingerprint check downstream still agrees.
    const names = scanWithForgedCache(warmCache(), (entry) => ({ ...entry, partialRecord: [] }));
    expect(names).toEqual(["Read"]);
  });

  test.each([
    ["discard", warmCache, { mode: "discard" }],
    ["pruning", parkedPruningCache, {}],
  ])("%s mode is rejected alongside a retained partial record", (_, cache, forged) => {
    const names = scanWithForgedCache(cache(), (entry) => ({
      ...entry,
      ...forged,
      offset: (entry.offset as number) - 10,
      partialRecord: encode(Buffer.alloc(10, 0x78)),
    }));
    expect(names).toEqual(["Read"]);
  });

  test("a non-string skeleton is rejected", () => {
    // A byte array decodes exactly like the base64 string it replaces, so every check of the
    // skeleton's bytes downstream still agrees.
    const names = scanWithForgedCache(parkedPruningCache(), (entry) => ({
      ...entry,
      skeleton: Array.from(decode(entry.skeleton)),
    }));
    expect(names).toEqual(["Read"]);
  });

  test("a skeleton larger than the scan budget is rejected even when it lexes", () => {
    const skeleton = `{"a":[${"1,".repeat(TRANSCRIPT_SCAN_BUDGET_BYTES)}`.slice(
      0,
      TRANSCRIPT_SCAN_BUDGET_BYTES + 1,
    );
    const names = scanWithForgedCache(parkedPruningCache(), (entry) => ({
      ...entry,
      skeleton: encode(Buffer.from(skeleton)),
      skip: "none",
    }));
    expect(names).toEqual(["Read"]);
  });

  test.each([
    ["pruning mode with an empty skeleton", { mode: "pruning", skeleton: "", skip: "none" }],
    ["record mode with a skeleton", { skeleton: encode(Buffer.from("{")) }],
  ])("%s is rejected", (_, forged) => {
    const names = scanWithForgedCache(warmCache(), (entry) => ({ ...entry, ...forged }));
    expect(names).toEqual(["Read"]);
  });

  test("a skip that is not one of the four is rejected", () => {
    const names = scanWithForgedCache(parkedPruningCache(), (entry) => ({ ...entry, skip: "yes" }));
    expect(names).toEqual(["Read"]);
  });

  test("a skip other than none outside pruning mode is rejected", () => {
    const names = scanWithForgedCache(warmCache(), (entry) => ({ ...entry, skip: "rest" }));
    expect(names).toEqual(["Read"]);
  });

  test.each([
    ["a skeleton the lexer rejects", { skeleton: encode(Buffer.from("xyz")), skip: "none" }],
    [
      "a cut string's skip on a skeleton outside a string",
      { skeleton: encode(Buffer.from('{"a":1')), skip: "string" },
    ],
    ["a frozen skip on a skeleton still open", { skip: "rest" }],
  ])("%s is rejected", (_, forged) => {
    const names = scanWithForgedCache(parkedPruningCache(), (entry) => ({ ...entry, ...forged }));
    expect(names).toEqual(["Read"]);
  });

  test("a non-numeric size is rejected", () => {
    const names = scanWithForgedCache(warmCache(), (entry) => ({
      ...entry,
      size: String(entry.size),
    }));
    expect(names).toEqual(["Read"]);
  });

  test("a size smaller than the progress it claims is rejected", () => {
    const names = scanWithForgedCache(warmCache(), (entry) => ({
      ...entry,
      size: (entry.size as number) - 1,
    }));
    expect(names).toEqual(["Read"]);
  });

  test("a non-finite mtime is rejected", () => {
    // JSON.stringify cannot emit -Infinity, but JSON.parse produces it from an overflowing
    // literal, and -Infinity satisfies every ordering comparison the scanner makes.
    const runtime = warmCache();
    append(runtime, [toolUse("later", "Write", { file_path: "/later.ts" }, 4)]);
    const names = scanWithForgedCache(runtime, (entry) =>
      JSON.stringify(entry).replace(`"mtimeMs":${entry.mtimeMs as number}`, '"mtimeMs":-1e999'),
    );
    expect(names).toEqual(["Read", "Write"]);
  });

  test("a non-string head window is rejected", () => {
    const names = scanWithForgedCache(warmCache(), (entry) => ({
      ...entry,
      headBytes: Array.from(decode(entry.headBytes)),
    }));
    expect(names).toEqual(["Read"]);
  });

  test("a head window shorter than the file's is rejected even when self-consistent", () => {
    // The scanner fingerprints the file over whatever length the entry supplies, so a short
    // window with a matching hash would otherwise pass. Only the exact-length check stops it.
    const names = scanWithForgedCache(warmCache(), (entry) => {
      const shortened = decode(entry.headBytes).subarray(0, FORGED_HEAD_BYTES);
      return { ...entry, headBytes: encode(shortened), fingerprint: fingerprintBytes(shortened) };
    });
    expect(names).toEqual(["Read"]);
  });

  test("head bytes that do not hash to the entry's fingerprint are rejected", () => {
    // The retained bytes seed the next entry's head window, so bytes the fingerprint never
    // covered must not be adopted just because the file's own head still matches.
    const names = scanWithForgedCache(warmCache(), (entry) => ({
      ...entry,
      headBytes: encode(Buffer.alloc(decode(entry.headBytes).byteLength, 0x41)),
    }));
    expect(names).toEqual(["Read"]);
  });

  test("a non-string tail window is rejected", () => {
    const names = scanWithForgedCache(warmCache(), (entry) => ({
      ...entry,
      tailBytes: Array.from(decode(entry.tailBytes)),
    }));
    expect(names).toEqual(["Read"]);
  });

  test("tail bytes that do not hash to the entry's tail fingerprint are rejected", () => {
    const names = scanWithForgedCache(warmCache(), (entry) => ({
      ...entry,
      tailBytes: encode(Buffer.alloc(decode(entry.tailBytes).byteLength, 0x41)),
    }));
    expect(names).toEqual(["Read"]);
  });

  test("a retained partial record larger than the scan budget is rejected", () => {
    const runtime = new CountingTranscriptRuntime({ env: ENV });
    runtime.writeFileSync(
      TRANSCRIPT,
      Array.from({ length: 9 }, (_, index) =>
        JSON.stringify(toolUse(`t${index}`, "Read", { padding: "x".repeat(9000) }, index)),
      ).join("\n") + "\n",
    );
    scanBounded(runtime);

    const oversized = TRANSCRIPT_SCAN_BUDGET_BYTES + 1;
    const names = scanWithForgedCache(runtime, (entry) => {
      const prefix = Buffer.from(runtime.readFileSync(TRANSCRIPT)).subarray(0, oversized);
      const tail = prefix.subarray(-FINGERPRINT_BYTES);
      return {
        ...entry,
        offset: 0,
        partialRecord: encode(prefix),
        tailBytes: encode(tail),
        tailFingerprint: fingerprintBytes(tail),
      };
    });
    expect(names).not.toContain(GHOST);
  });
});

/**
 * A tool_result record over the scan budget, with its keys in the order Claude Code writes them:
 * the block's `type` and `tool_use_id` (in either order) before a 100,000-byte body, `is_error`
 * after it unless `errorBeforeBody`, and the record's `timestamp` and `toolUseResult` after its
 * message. `toolUseResult` adds its keys after the result's own 100,000-byte `stdout`.
 */
function oversizedToolResult(
  id: string,
  options: {
    idFirst?: boolean;
    isError?: boolean;
    errorBeforeBody?: boolean;
    toolUseResult?: Record<string, unknown>;
  } = {},
) {
  const body = "x".repeat(100_000);
  const isError = options.isError ?? false;
  const ids = options.idFirst
    ? { tool_use_id: id, type: "tool_result" }
    : { type: "tool_result", tool_use_id: id };
  const block = options.errorBeforeBody
    ? { ...ids, is_error: isError, content: body }
    : { ...ids, content: body, is_error: isError };
  return {
    parentUuid: "parent",
    isSidechain: false,
    type: "user",
    message: { role: "user", content: [block] },
    uuid: "result",
    timestamp: at(2),
    toolUseResult: { stdout: body, ...options.toolUseResult },
  };
}

/** An assistant record after the tool records, so the oversized one is not the last line. */
const later = {
  type: "assistant",
  timestamp: at(3),
  message: { content: [{ type: "text", text: "done" }] },
};

/** Scan render by render, each within the budget, until the cursor says it is caught up. */
function scanUntilCaughtUp(records: Array<unknown>) {
  const runtime = new CountingTranscriptRuntime({ env: ENV });
  runtime.setNow(FOLD_NOW);
  runtime.writeFileSync(
    TRANSCRIPT,
    records.map((record) => `${JSON.stringify(record)}\n`).join(""),
  );
  for (let render = 0; render < 16; render++) {
    runtime.resetTranscriptReadCount();
    const scan = scanClaudeTranscriptParts(TRANSCRIPT, withStore({ runtime }));
    expect(runtime.requestedTranscriptBytes).toBeLessThanOrEqual(TRANSCRIPT_SCAN_BUDGET_BYTES);
    if (scan.caughtUp) {
      return scan;
    }
  }
  throw new Error("the transcript never caught up");
}

const statuses = (scan: { activity: Activity }) =>
  scan.activity.tools.map((tool) => [tool.id, tool.status]);

describe("a tool_result over the scan budget", () => {
  test.each([
    ["type before tool_use_id", false],
    ["tool_use_id before type", true],
  ])("completes its tool when the block has %s", (_, idFirst) => {
    const result = oversizedToolResult("t1", { idFirst });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeGreaterThan(TRANSCRIPT_SCAN_BUDGET_BYTES);

    const scan = scanUntilCaughtUp([toolUse("t1", "Read", { file_path: "/a" }, 1), result, later]);

    expect(statuses(scan)).toEqual([["t1", "completed"]]);
    expect(scan.activity.tools[0]!.endTime?.toISOString()).toBe(at(2));
  });

  test("errors its tool when is_error follows the body", () => {
    const scan = scanUntilCaughtUp([
      toolUse("t1", "Read", { file_path: "/a" }, 1),
      oversizedToolResult("t1", { isError: true }),
      later,
    ]);

    expect(statuses(scan)).toEqual([["t1", "error"]]);
  });

  test("re-files a TaskCreate's task under the id its toolUseResult assigns", () => {
    const scan = scanUntilCaughtUp([
      toolUse("c1", "TaskCreate", { subject: "Survey", description: "Survey" }, 1),
      oversizedToolResult("c1", { toolUseResult: { task: { id: "7", subject: "Survey" } } }),
      toolUse("u1", "TaskUpdate", { taskId: "7", status: "completed" }, 3),
      later,
    ]);

    expect(scan.activity.todos).toEqual([{ content: "Survey", status: "completed" }]);
  });

  test("sets an Agent's model from its toolUseResult's resolvedModel", () => {
    const scan = scanUntilCaughtUp([
      toolUse("a1", "Agent", { subagent_type: "Explore", description: "survey" }, 1),
      oversizedToolResult("a1", { toolUseResult: { resolvedModel: "claude-haiku-4-5" } }),
      later,
    ]);

    expect(scan.activity.agents).toHaveLength(1);
    expect(scan.activity.agents[0]).toMatchObject({ id: "a1", model: "claude-haiku-4-5" });
  });

  test("errors its tool when is_error precedes the body", () => {
    const scan = scanUntilCaughtUp([
      toolUse("t1", "Read", { file_path: "/a" }, 1),
      oversizedToolResult("t1", { isError: true, errorBeforeBody: true }),
      later,
    ]);

    expect(statuses(scan)).toEqual([["t1", "error"]]);
  });

  test("a result lookalike nested in an oversized tool call's input closes nothing", () => {
    const write = {
      type: "assistant",
      timestamp: at(2),
      message: {
        content: [
          {
            type: "tool_use",
            id: "w1",
            name: "Write",
            input: {
              file_path: "/b",
              echo: { type: "tool_result", tool_use_id: "t1" },
              content: "x".repeat(100_000),
            },
          },
        ],
      },
    };

    const scan = scanUntilCaughtUp([toolUse("t1", "Read", { file_path: "/a" }, 1), write, later]);

    // w1 is the oversized call itself, which its pruned record registers.
    expect(statuses(scan)).toEqual([
      ["t1", "running"],
      ["w1", "running"],
    ]);
  });
});

/**
 * An assistant tool_use record over the scan budget, with its keys in the order Claude Code writes
 * them: the block's `type`, `id` and `name` before an `input` whose last key holds a
 * 100,000-byte string, and the record's `timestamp` after its message.
 */
function oversizedToolUse(id: string, name: string, input: Record<string, unknown>) {
  return {
    parentUuid: "parent",
    isSidechain: false,
    type: "assistant",
    message: {
      id: "msg_oversized",
      type: "message",
      role: "assistant",
      model: "claude-opus-4-5",
      content: [{ type: "tool_use", id, name, input }],
    },
    uuid: "call",
    timestamp: at(1),
  };
}

describe("a tool_use over the scan budget", () => {
  const write = oversizedToolUse("w1", "Write", {
    file_path: "/b",
    content: "x".repeat(100_000),
  });

  test("is registered and completed by its later tool_result", () => {
    expect(Buffer.byteLength(JSON.stringify(write))).toBeGreaterThan(TRANSCRIPT_SCAN_BUDGET_BYTES);

    const scan = scanUntilCaughtUp([write, toolResult("w1", 2), later]);

    expect(scan.activity.tools.map((tool) => [tool.id, tool.name, tool.status])).toEqual([
      ["w1", "Write", "completed"],
    ]);
    expect(scan.activity.tools[0]).toMatchObject({ target: "/b" });
    expect(scan.activity.tools[0]!.startTime?.toISOString()).toBe(at(1));
  });

  test("runs until its tool_result arrives", () => {
    const scan = scanUntilCaughtUp([write, later]);

    expect(statuses(scan)).toEqual([["w1", "running"]]);
  });

  test("a call lookalike nested in its input registers nothing", () => {
    const nested = oversizedToolUse("w1", "Write", {
      file_path: "/b",
      echo: { type: "tool_use", id: "ghost", name: "Read" },
      content: "x".repeat(100_000),
    });

    const scan = scanUntilCaughtUp([nested, later]);

    expect(statuses(scan)).toEqual([["w1", "running"]]);
  });

  test("an Agent call opens a subagent row", () => {
    const agent = oversizedToolUse("a1", "Agent", {
      subagent_type: "Explore",
      description: "survey",
      prompt: "x".repeat(100_000),
    });

    const scan = scanUntilCaughtUp([agent, later]);

    expect(scan.activity.agents.map((entry) => [entry.id, entry.type, entry.status])).toEqual([
      ["a1", "Explore", "running"],
    ]);
    expect(scan.activity.agents[0]!.description).toBe("survey");
  });

  test("a background Agent call runs past its tool_result and completes on its enqueue", () => {
    const agent = oversizedToolUse("a1", "Agent", {
      subagent_type: "Explore",
      description: "survey",
      prompt: "x".repeat(100_000),
      run_in_background: true,
    });
    const enqueued = {
      type: "queue-operation",
      operation: "enqueue",
      timestamp: at(30),
      content: "<tool-use-id>a1</tool-use-id>",
    };

    const running = scanUntilCaughtUp([agent, toolResult("a1", 2), later]);
    expect(running.activity.agents[0]).toMatchObject({ background: true, status: "running" });

    const done = scanUntilCaughtUp([agent, toolResult("a1", 2), enqueued, later]);
    expect(done.activity.agents[0]).toMatchObject({ id: "a1", status: "completed" });
    expect(done.activity.agents[0]!.endTime?.toISOString()).toBe(at(30));
  });

  test("a TaskUpdate applies the status that follows its 100,000-byte description", () => {
    const update = oversizedToolUse("u1", "TaskUpdate", {
      taskId: "7",
      subject: "Survey",
      description: "x".repeat(100_000),
      status: "completed",
    });

    const scan = scanUntilCaughtUp([...createdTask("c1", "7", "Survey", 1), update, later]);

    expect(scan.activity.todos).toEqual([{ content: "Survey", status: "completed" }]);
  });
});

/**
 * An assistant record over the scan budget as Claude Code writes it: `message.id` before a
 * 100,000-byte `content`, `message.usage` after it, and the record's `timestamp` last.
 */
function oversizedUsage(id: string, sec: number) {
  return {
    parentUuid: "parent",
    type: "assistant",
    message: {
      id,
      type: "message",
      role: "assistant",
      model: "claude-opus-4-5",
      content: [{ type: "text", text: "x".repeat(100_000) }],
      usage: { input_tokens: 10, output_tokens: 300, cache_read_input_tokens: 5 },
    },
    uuid: "usage",
    timestamp: at(sec),
  };
}

describe("an assistant record over the scan budget", () => {
  test("adds the usage that follows its content", () => {
    const record = oversizedUsage("msg_big", 1);
    expect(Buffer.byteLength(JSON.stringify(record))).toBeGreaterThan(TRANSCRIPT_SCAN_BUDGET_BYTES);

    const scan = scanUntilCaughtUp([record, later]);

    expect(scan.session.tokens).toMatchObject({ inputTokens: 10, outputTokens: 300 });
  });

  test("a second write of the same message.id is not counted twice", () => {
    const scan = scanUntilCaughtUp([
      oversizedUsage("msg_big", 1),
      oversizedUsage("msg_big", 2),
      later,
    ]);

    expect(scan.session.tokens).toMatchObject({ inputTokens: 10, outputTokens: 300 });
  });
});

/**
 * A tool_result record that stays over the scan budget with every string cut: a small message
 * with `t1`'s result, its `timestamp`, then `toolUseResult.lines`, a flat array of strings under
 * 100 bytes each.
 */
const frozenToolResult = {
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
  timestamp: at(2),
  toolUseResult: { lines: Array.from({ length: 2000 }, (_, i) => `line ${i} ${"z".repeat(60)}`) },
};

describe("a record that stays over the scan budget once pruned", () => {
  test("is frozen and handed over, so it completes its tool at its own timestamp", () => {
    expect(Buffer.byteLength(JSON.stringify(frozenToolResult))).toBeGreaterThan(
      1.5 * TRANSCRIPT_SCAN_BUDGET_BYTES,
    );

    const scan = scanUntilCaughtUp([
      toolUse("t1", "Read", { file_path: "/a" }, 1),
      frozenToolResult,
      later,
    ]);

    expect(statuses(scan)).toEqual([["t1", "completed"]]);
    expect(scan.activity.tools[0]!.endTime?.toISOString()).toBe(at(2));
  });
});

/**
 * An `api-request-blob` record as Claude Code writes it: its `type` first, no timestamp, and a
 * message re-sending earlier blocks.
 */
function requestBlob(role: string, content: Array<unknown>) {
  return { type: "api-request-blob", message: { role, content } };
}

/** A completed call and its result, then a blob replaying the call, then an ordinary record. */
function replayedCall(id: string, name: string, input: Record<string, unknown>) {
  const call = toolUse(id, name, input, 1);
  const result = toolResult(id, 2);
  return [call, result, requestBlob("assistant", call.message.content), later];
}

const runningAgents = (agents: Activity["agents"]) =>
  agents.filter((entry) => entry.status === "running").map((entry) => entry.id);

describe("an api-request-blob replay", () => {
  const bash = replayedCall("t1", "Bash", { command: "ls" });
  const agent = replayedCall("a1", "Agent", { subagent_type: "Explore", description: "survey" });

  test("leaves a completed tool completed in the fold", () => {
    expect(fold(bash).tools.map((tool) => [tool.id, tool.status])).toEqual([["t1", "completed"]]);
  });

  test("reopens no completed foreground agent", () => {
    expect(runningAgents(fold(agent).agents)).toEqual([]);
    expect(runningAgents(scanUntilCaughtUp(agent).activity.agents)).toEqual([]);
  });

  describe("over the scan budget", () => {
    const pad = "x".repeat(100_000);
    const write = toolUse("w1", "Write", { file_path: "/b", content: "short" }, 1);
    const explore = toolUse("a1", "Agent", { subagent_type: "Explore", description: "survey" }, 1);
    const oversizedBlob = (call: typeof write) =>
      requestBlob("assistant", [
        { ...call.message.content[0], input: { ...call.message.content[0]!.input, pad } },
      ]);

    test("leaves a completed tool completed", () => {
      const blob = oversizedBlob(write);
      expect(Buffer.byteLength(JSON.stringify(blob))).toBeGreaterThan(TRANSCRIPT_SCAN_BUDGET_BYTES);

      const scan = scanUntilCaughtUp([write, toolResult("w1", 2), blob, later]);

      expect(statuses(scan)).toEqual([["w1", "completed"]]);
    });

    test("reopens no completed foreground agent", () => {
      const scan = scanUntilCaughtUp([explore, toolResult("a1", 2), oversizedBlob(explore), later]);

      expect(runningAgents(scan.activity.agents)).toEqual([]);
    });
  });
});

describe("an oversized assistant record that writes its type after its message", () => {
  test("still registers its tool_use", () => {
    const { type, ...rest } = oversizedToolUse("w1", "Write", { content: "x".repeat(100_000) });
    const typeLast = { ...rest, type };
    expect(Object.keys(typeLast).indexOf("type")).toBeGreaterThan(
      Object.keys(typeLast).indexOf("message"),
    );

    const scan = scanUntilCaughtUp([typeLast, later]);

    expect(statuses(scan)).toEqual([["w1", "running"]]);
  });
});

/** Claude's interpreter, recording every record a cursor or a fold hands it before folding it. */
function capturingClaudeInterpreter(heard: Array<string | null>) {
  const claude = claudeTranscriptInterpreter(FOLD_NOW);
  return {
    ...claude,
    apply(state: Parameters<typeof claude.apply>[0], record: string | null, now: Date) {
      heard.push(record);
      claude.apply(state, record, now);
    },
  };
}

describe("the cursor and the fold agree on records over the scan budget", () => {
  const body = "x".repeat(100_000);
  const fixtures: Array<[string, Array<unknown>]> = [
    ["usage after content", [oversizedUsage("msg_big", 1), oversizedUsage("msg_big", 2), later]],
    [
      "a result's is_error after its body",
      [toolUse("t1", "Read", { file_path: "/a" }, 1), oversizedToolResult("t1", { isError: true })],
    ],
    [
      "a result's toolUseResult task id",
      [
        toolUse("c1", "TaskCreate", { subject: "Survey" }, 1),
        oversizedToolResult("c1", { toolUseResult: { task: { id: "7" } } }),
        toolUse("u1", "TaskUpdate", { taskId: "7", status: "completed" }, 3),
      ],
    ],
    [
      "a result's resolvedModel",
      [
        toolUse("a1", "Agent", { subagent_type: "Explore" }, 1),
        oversizedToolResult("a1", { toolUseResult: { resolvedModel: "claude-haiku-4-5" } }),
      ],
    ],
    [
      "a call's input after its body",
      [
        oversizedToolUse("w1", "Write", { file_path: "/b", content: body }),
        oversizedToolUse("a1", "Agent", { prompt: body, run_in_background: true }),
        toolResult("w1", 2),
      ],
    ],
    [
      "a TaskUpdate's status after its description",
      [
        ...createdTask("c1", "7", "Survey", 1),
        oversizedToolUse("u1", "TaskUpdate", {
          taskId: "7",
          description: body,
          status: "completed",
        }),
      ],
    ],
    ["a frozen record", [toolUse("t1", "Read", { file_path: "/a" }, 1), frozenToolResult]],
    ...(
      [
        ["a result with type before tool_use_id", {}],
        ["a result with tool_use_id before type", { idFirst: true }],
        ["a result's is_error before its body", { isError: true, errorBeforeBody: true }],
      ] as const
    ).map(([name, options]): [string, Array<unknown>] => [
      name,
      [toolUse("t1", "Read", { file_path: "/a" }, 1), oversizedToolResult("t1", options)],
    ]),
    [
      "a result lookalike in a call's input",
      [
        toolUse("t1", "Read", { file_path: "/a" }, 1),
        oversizedToolUse("w1", "Write", {
          file_path: "/b",
          echo: { type: "tool_result", tool_use_id: "t1" },
          content: body,
        }),
      ],
    ],
    [
      "a call lookalike in a call's input",
      [
        oversizedToolUse("w1", "Write", {
          file_path: "/b",
          echo: { type: "tool_use", id: "ghost", name: "Read" },
          content: body,
        }),
      ],
    ],
    [
      "an Agent call's description before its prompt",
      [
        oversizedToolUse("a1", "Agent", {
          subagent_type: "Explore",
          description: "survey",
          prompt: body,
        }),
      ],
    ],
    [
      "a background Agent completed by its enqueue",
      [
        oversizedToolUse("a1", "Agent", { prompt: body, run_in_background: true }),
        toolResult("a1", 2),
        {
          type: "queue-operation",
          operation: "enqueue",
          timestamp: at(30),
          content: "<tool-use-id>a1</tool-use-id>",
        },
      ],
    ],
    [
      "a record that writes its type after its message",
      [
        (({ type, ...rest }) => ({ ...rest, type }))(
          oversizedToolUse("w1", "Write", { content: body }),
        ),
      ],
    ],
    ...[
      toolUse("w1", "Write", { file_path: "/b", content: "short" }, 1),
      toolUse("a1", "Agent", { subagent_type: "Explore", description: "survey" }, 1),
    ].map((call): [string, Array<unknown>] => {
      const block = call.message.content[0]!;
      const replay = requestBlob("assistant", [{ ...block, input: { ...block.input, pad: body } }]);
      return [
        `an api-request-blob replaying ${block.name}`,
        [call, toolResult(block.id, 2), replay],
      ];
    }),
  ];

  test.each(fixtures)("%s", (_, records) => {
    const lines = [...records, later].map((record) => JSON.stringify(record));
    const handed = lines.map((line) =>
      Buffer.byteLength(line) > TRANSCRIPT_SCAN_BUDGET_BYTES
        ? pruneLine(line, TRANSCRIPT_SCAN_BUDGET_BYTES)
        : line,
    );
    expect(handed).not.toEqual(lines);

    const cursorHeard: Array<string | null> = [];
    const runtime = new MockPlatformRuntime({ env: ENV });
    runtime.writeFileSync(TRANSCRIPT, lines.map((line) => `${line}\n`).join(""));
    const capturing = capturingClaudeInterpreter(cursorHeard);
    for (let render = 0; render < 16; render++) {
      if (scanTranscript(capturing, TRANSCRIPT, withStore({ runtime }))?.caughtUp) {
        break;
      }
    }
    expect(cursorHeard).toEqual(handed);

    const foldHeard: Array<string | null> = [];
    foldTranscriptRecords(capturingClaudeInterpreter(foldHeard), lines, FOLD_NOW);
    expect(foldHeard).toEqual(handed);

    const scan = scanUntilCaughtUp([...records, later]);
    const folded = fold([...records, later]);
    expect(scan.activity.tools).toEqual(folded.tools);
    expect(scan.activity.todos).toEqual(folded.todos);
    expect(scan.session.tokens).toEqual(folded.tokens);
  });
});

describe("transcriptScanReading version 2", () => {
  test.each([
    ["skills"],
    ["mcpServers"],
    ["mcpErrors"],
    ["usageByMessageId"],
    ["queueCompletions"],
    ["taskIdToIndex"],
  ])("missing required field '%s' is rejected", (fieldName) => {
    const names = scanWithForgedCache(warmCache(), (entry) => {
      const state = entry.state as Record<string, unknown>;
      const { [fieldName]: _, ...stateWithoutField } = state;
      return {
        ...entry,
        state: stateWithoutField,
      };
    });
    // A missing required field rejects the cached state, so the transcript is rescanned.
    expect(names).toEqual(["Read"]);
  });

  test("missing todos array is rejected", () => {
    const names = scanWithForgedCache(warmCache(), (entry) => {
      const state = entry.state as Record<string, unknown>;
      const { todos: _, ...stateWithoutTodos } = state;
      return {
        ...entry,
        state: stateWithoutTodos,
      };
    });
    expect(names).toEqual(["Read"]);
  });

  test("non-numeric compactions is rejected", () => {
    const names = scanWithForgedCache(warmCache(), (entry) => ({
      ...entry,
      state: {
        ...(entry.state as ForgeableEntry),
        compactions: "0",
      },
    }));
    expect(names).toEqual(["Read"]);
  });

  test("null tokens is rejected", () => {
    const names = scanWithForgedCache(warmCache(), (entry) => ({
      ...entry,
      state: {
        ...(entry.state as ForgeableEntry),
        tokens: null,
      },
    }));
    expect(names).toEqual(["Read"]);
  });
});

// What the cursor persists.
//
// The cursor keeps only what the next scan and `finalize` can still use: every tool and agent
// finalize would still show running, the displayed tail of each, and the usage window as
// positional tuples. Each claim below is read off the persisted entry or off the scan's output.

const enqueue = (toolUseId: string, sec: number, status = "completed") => ({
  type: "queue-operation",
  operation: "enqueue",
  timestamp: at(sec),
  content: `<tool-use-id>${toolUseId}</tool-use-id><status>${status}</status>`,
});

const persistedIds = (runtime: MockPlatformRuntime, map: "tools" | "agents"): Array<string> =>
  scanCache(runtime).state[map].map(([id]: [string, unknown]) => id);

describe("the persisted cursor keeps only what a resumed scan needs", () => {
  /** A foreground subagent and the tool_result that finishes it. */
  const foregroundAgent = (id: string, sec: number) => [
    toolUse(id, "Agent", { subagent_type: "Explore" }, sec),
    toolResult(id, sec + 1),
  ];

  /** A Read call and its result. */
  const completedTool = (id: string, sec: number) => [
    toolUse(id, "Read", { file_path: `/${id}.ts` }, sec),
    toolResult(id, sec + 1),
  ];

  /**
   * Everything up to the scan boundary. At that point `late` (an MCP call) and `bg` (a background
   * agent its own tool_result does not finish) are still open and older than both displayed
   * tails: 25 completed tools and 12 finished foreground agents come after them.
   */
  const beforeBoundary = [
    inputUsageLine("msg_relog", 100, 1),
    toolUse("late", "mcp__github__search_code", {}, 2),
    toolUse("bg", "Agent", { subagent_type: "Explore", run_in_background: true }, 3),
    toolResult("bg", 4),
    ...Array.from({ length: 12 }, (_, i) => foregroundAgent(`fg${i}`, 10 + 2 * i)).flat(),
    ...Array.from({ length: 25 }, (_, i) => completedTool(`c${i}`, 40 + 2 * i)).flat(),
  ];

  /** After the boundary: late's error result, bg's queue completion, and a re-logged message. */
  const afterBoundary = [
    toolResult("late", 100, true),
    enqueue("bg", 101),
    inputUsageLine("msg_relog", 100, 102),
    ...Array.from({ length: 5 }, (_, i) => completedTool(`d${i}`, 110 + 2 * i)).flat(),
  ];

  test("a scan resumed from the persisted cursor matches one uninterrupted scan", () => {
    const whole = withTranscript([...beforeBoundary, ...afterBoundary]);
    const uninterrupted = scanClaudeTranscriptParts(TRANSCRIPT, withStore({ runtime: whole }));
    // One call read it all, so nothing above was resumed.
    expect(isTranscriptFullyScanned(TRANSCRIPT, whole.readFileSync(TRANSCRIPT).length, whole)).toBe(
      true,
    );

    const resumed = new CountingTranscriptRuntime({ env: ENV });
    const firstPart = beforeBoundary.map((line) => JSON.stringify(line)).join("\n") + "\n";
    resumed.writeFileSync(TRANSCRIPT, firstPart);
    scanClaudeTranscriptParts(TRANSCRIPT, withStore({ runtime: resumed }));
    append(resumed, afterBoundary);

    resumed.resetTranscriptReadCount();
    expect(scanClaudeTranscriptParts(TRANSCRIPT, withStore({ runtime: resumed }))).toEqual(
      uninterrupted,
    );
    // It resumed: a rejected cursor would have reread the first part from byte 0.
    expect(resumed.requestedTranscriptBytes).toBeLessThan(Buffer.byteLength(firstPart));
    // The facts the equivalence rests on, so it cannot hold by both scans being equally wrong.
    expect(uninterrupted.session.mcpErrors).toEqual(["github"]);
    expect(uninterrupted.session.tokens.inputTokens).toBe(100); // msg_relog counted once
    expect(uninterrupted.activity.tools.map((tool) => tool.id)).toEqual([
      ...Array.from({ length: 15 }, (_, i) => `c${10 + i}`),
      ...Array.from({ length: 5 }, (_, i) => `d${i}`),
    ]);
    expect(uninterrupted.activity.agents.map((agent) => [agent.id, agent.status])).toEqual(
      Array.from({ length: AGENTS_DISPLAY_MAX }, (_, i) => [`fg${2 + i}`, "completed"]),
    );
  });

  test("an outcome queued before its background agent's call survives a resumed scan", () => {
    // Scan 1 sees the enqueue but no agent to join it to, so the completion lives only in the
    // persisted queueCompletions until the Agent call lands. Without it the resumed scan leaves
    // the agent running, a timer ticking forever, while a full scan shows it failed.
    // The finished tools only pad the first part past both fingerprint windows, so the byte count
    // below can tell a resumed scan from a rescan.
    const enqueued = [
      ...Array.from({ length: 10 }, (_, i) => completedTool(`p${i}`, 2 * i)).flat(),
      enqueue("bg", 30, "failed"),
    ];
    const launched = [
      toolUse("bg", "Agent", { subagent_type: "Explore", run_in_background: true }, 31),
      toolResult("bg", 32),
    ];
    const whole = withTranscript([...enqueued, ...launched]);
    const uninterrupted = scanClaudeTranscriptParts(TRANSCRIPT, withStore({ runtime: whole }));

    const resumed = new CountingTranscriptRuntime({ env: ENV });
    const firstPart = enqueued.map((line) => JSON.stringify(line)).join("\n") + "\n";
    resumed.writeFileSync(TRANSCRIPT, firstPart);
    expect(
      scanClaudeTranscriptParts(TRANSCRIPT, withStore({ runtime: resumed })).activity.agents,
    ).toEqual([]);
    expect(scanCache(resumed).state.queueCompletions).toEqual([["bg", at(30), "failed"]]);
    append(resumed, launched);

    resumed.resetTranscriptReadCount();
    const scan = scanClaudeTranscriptParts(TRANSCRIPT, withStore({ runtime: resumed }));
    // It resumed: a rejected cursor would have reread the enqueue from byte 0.
    expect(resumed.requestedTranscriptBytes).toBeLessThan(Buffer.byteLength(firstPart));
    expect(scan.activity.agents).toHaveLength(1);
    expect(scan.activity.agents[0]).toMatchObject({ id: "bg", status: "failed" });
    expect(scan.activity.agents[0]!.endTime?.toISOString()).toBe(at(30));
    expect(scan).toEqual(uninterrupted);
  });

  test("an open tool and agent older than the tail survive the round trip, then close", () => {
    const runtime = withTranscript(beforeBoundary);
    scanClaudeTranscriptParts(TRANSCRIPT, withStore({ runtime }));
    expect(persistedIds(runtime, "tools")).toEqual([
      "late",
      ...Array.from({ length: TOOLS_DISPLAY_MAX }, (_, i) => `c${5 + i}`),
    ]);
    expect(persistedIds(runtime, "agents")).toEqual([
      "bg",
      ...Array.from({ length: AGENTS_DISPLAY_MAX }, (_, i) => `fg${2 + i}`),
    ]);

    append(runtime, afterBoundary);
    const scan = scanClaudeTranscriptParts(TRANSCRIPT, withStore({ runtime }));
    // late's error result found the revived entry: only it names the github server's health.
    expect(scan.session.mcpErrors).toEqual(["github"]);
    // Both are closed now, and older than the tail, so the cursor no longer needs them.
    expect(persistedIds(runtime, "tools")).not.toContain("late");
    expect(persistedIds(runtime, "agents")).not.toContain("bg");
  });

  test("the cursor holds at most the open entries plus the displayed tail of each map", () => {
    // Long enough that the in-memory maps are near their own bounds, so the persisted ones are
    // visibly smaller; completedTool and foregroundAgent each finish what they start.
    const lines = [
      ...Array.from({ length: 100 }, (_, i) => completedTool(`old${i}`, i)).flat(),
      toolUse("open", "Bash", { command: "sleep 600" }, 200),
      ...Array.from({ length: 5 }, (_, i) => foregroundAgent(`fgOld${i}`, 210 + 2 * i)).flat(),
      toolUse("bgOpen", "Agent", { subagent_type: "Explore", run_in_background: true }, 230),
      toolUse("bgDone", "Agent", { subagent_type: "Explore", run_in_background: true }, 231),
      enqueue("bgDone", 232),
      ...Array.from({ length: 40 }, (_, i) => foregroundAgent(`fg${i}`, 300 + 2 * i)).flat(),
      ...Array.from({ length: 120 }, (_, i) => completedTool(`new${i}`, 400 + 2 * i)).flat(),
    ];
    const runtime = withTranscript(lines);
    scanToCompletion(runtime);

    const tools = persistedIds(runtime, "tools");
    const agents = persistedIds(runtime, "agents");
    expect(tools.length).toBeLessThanOrEqual(1 + TOOLS_DISPLAY_MAX);
    expect(agents.length).toBeLessThanOrEqual(1 + AGENTS_DISPLAY_MAX);
    // Naming the survivors, in insertion order: the one open entry of each map, then its tail.
    expect(tools).toEqual([
      "open",
      ...Array.from({ length: TOOLS_DISPLAY_MAX }, (_, i) => `new${100 + i}`),
    ]);
    expect(agents).toEqual([
      "bgOpen",
      ...Array.from({ length: AGENTS_DISPLAY_MAX }, (_, i) => `fg${30 + i}`),
    ]);
  });

  test.each([4, 5])(
    "a cursor written under transcript-scan version %d is rejected and rescanned from byte 0",
    (version) => {
      const runtime = warmCache();
      const cachePath = scanCacheFile(runtime);
      const envelope = JSON.parse(runtime.readFileSync(cachePath)) as { v: number; at: number };
      const forged = JSON.stringify(withGhostState(scanCache(runtime)));

      // Control: the same forgery under the current version is trusted, so the ghost shows.
      runtime.writeFileSync(cachePath, `{"v":${envelope.v},"at":${envelope.at},"value":${forged}}`);
      expect(scanClaudeTranscript(TRANSCRIPT, { runtime }).tools.map((t) => t.name)).toEqual([
        GHOST,
      ]);

      runtime.writeFileSync(cachePath, `{"v":${version},"at":${envelope.at},"value":${forged}}`);
      const rescanned = scanClaudeTranscript(TRANSCRIPT, { runtime });
      expect(rescanned.tools.map((t) => t.name)).toEqual(["Read"]);
      // The fresh entry it published is under the current version and covers the whole file.
      expect(JSON.parse(runtime.readFileSync(cachePath)).v).toBe(envelope.v);
      expect(scanCache(runtime).offset).toBe(runtime.statSync(TRANSCRIPT)!.size);
    },
  );
});
