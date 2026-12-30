/**
 * A cold transcript cursor renders nothing until it has caught up.
 *
 * After any cursor miss the scan restarts from byte zero and reads one budget per call. Each of
 * those bounded results describes the session as it was near its start, so the Claude `activity`
 * and `session` collectors must yield their empty readings (the same fail-soft outcome as a
 * missing transcript) until the scan reaches the end of the file.
 *
 * Everything here runs the real scanner and the real collectors over real bytes on disk, each
 * cache under its own temp `AGENT_STATUSBAR_CACHE_DIR`. "At EOF" is judged by the persisted cursor
 * (`test/helpers/readings.ts`), not by the scanner's own `caughtUp` fact under test.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BunRuntimeAdapter, withRuntime } from "../../src/platform/platformRuntime";
import type { PlatformRuntime } from "../../src/platform/platformRuntime";
import { COLLECTORS } from "../../src/providers/collectors";
import type { CollectorContext } from "../../src/providers/collectors";
import { memoizeReadingStore } from "../../src/readings/store";
import { memoizeChosenRepository } from "../../src/workspace/repository";
import { scanClaudeTranscript } from "../../src/session/claudeTranscript";
import { TRANSCRIPT_SCAN_BUDGET_BYTES } from "../../src/session/transcriptCursor";
import { emptyActivity, emptySessionInfo } from "../../src/session/types";
import { WorkspaceContextEngine } from "../../src/workspace/workspaceContext";
import { isTranscriptFullyScanned } from "../helpers/readings";

const NOW = new Date(Date.UTC(2026, 0, 1, 6, 0, 0));
const at = (sec: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, sec)).toISOString();

let tempRoot = "";

beforeAll(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-cold-cursor-"));
});

afterAll(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

/** The production runtime, with its own empty cache root and a pinned clock. */
function runtimeWithCache(name: string): PlatformRuntime {
  const cacheDir = path.join(tempRoot, name);
  fs.mkdirSync(cacheDir, { recursive: true });
  return withRuntime(new BunRuntimeAdapter(), {
    env: (key: string) => (key === "AGENT_STATUSBAR_CACHE_DIR" ? cacheDir : undefined),
    now: () => new Date(NOW),
  });
}

/** One render's clock, read once, and its store on that clock: what the registry hands a scan. */
function renderClock(runtime: PlatformRuntime) {
  const now = runtime.now();
  return { now, readingStore: memoizeReadingStore(runtime, now) };
}

/** One render's collector pass: a fresh context, so the two collectors share exactly one scan. */
async function collectClaude(transcriptPath: string, runtime: PlatformRuntime) {
  const workspaceEngine = new WorkspaceContextEngine(runtime);
  const context: CollectorContext = {
    provider: "claude",
    snapshot: { transcriptPath },
    cwd: tempRoot,
    runtime,
    repository: memoizeChosenRepository({ cwd: tempRoot }, runtime),
    ...renderClock(runtime),
    workspaceEngine: async () => workspaceEngine,
  };
  const activity = await COLLECTORS.activity.collect(context);
  const session = await COLLECTORS.session.collect(context);
  return { activity, session };
}

const jsonl = (records: Array<unknown>) => records.map((r) => `${JSON.stringify(r)}\n`).join("");

function toolUse(id: string, name: string, input: Record<string, unknown>, sec: number) {
  return {
    type: "assistant",
    timestamp: at(sec),
    message: { content: [{ type: "tool_use", id, name, input }] },
  };
}

function toolResult(id: string, sec: number) {
  return {
    type: "user",
    timestamp: at(sec),
    message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false }] },
  };
}

/** About 4 KiB of transcript that carries no activity and no session metadata. */
function padding(sec: number) {
  return {
    type: "user",
    timestamp: at(sec),
    message: { role: "user", content: `padding ${sec} ${"x".repeat(4000)}` },
  };
}

const HEAD_TOOL_IDS = ["head-1", "head-2", "head-3"];

/**
 * The transcript as a list of appends, each well under one budget.
 *
 * The head opens three Bash calls and sets one permission mode; the tail closes those calls, then
 * opens a tool, a subagent and a permission mode that the head never mentions. Between them sits
 * enough padding that the whole file spans more than three budgets.
 */
function transcriptAppends(): Array<string> {
  const appends: Array<string> = [
    jsonl([
      { type: "permission-mode", permissionMode: "acceptEdits" },
      ...HEAD_TOOL_IDS.map((id, index) =>
        toolUse(id, "Bash", { command: `echo head ${index}` }, index + 1),
      ),
    ]),
  ];
  for (let block = 0; block < 16; block++) {
    appends.push(jsonl(Array.from({ length: 4 }, (_, i) => padding(100 + block * 4 + i))));
  }
  appends.push(
    jsonl([
      ...HEAD_TOOL_IDS.map((id, index) => toolResult(id, 1000 + index)),
      { type: "permission-mode", permissionMode: "plan" },
      toolUse("tail-tool", "NotebookEdit", { notebook_path: "/work/tail-only.ipynb" }, 1010),
      toolUse(
        "tail-agent",
        "Agent",
        { subagent_type: "tail-reviewer", description: "review the tail" },
        1011,
      ),
    ]),
  );
  return appends;
}

describe("a cold Claude transcript cursor", () => {
  test("renders empty readings until the scan reaches EOF, then exactly the warm readings", async () => {
    const appends = transcriptAppends();
    for (const chunk of appends) {
      expect(Buffer.byteLength(chunk)).toBeLessThan(TRANSCRIPT_SCAN_BUDGET_BYTES / 2);
    }

    // The reference: a cursor that kept pace with the file as it grew, so every scan was current.
    const transcriptPath = path.join(tempRoot, "cold.jsonl");
    const warmRuntime = runtimeWithCache("warm-cache");
    let written = 0;
    let warm = scanClaudeTranscript(transcriptPath, {
      runtime: warmRuntime,
      ...renderClock(warmRuntime),
    });
    for (const chunk of appends) {
      fs.appendFileSync(transcriptPath, chunk);
      written += Buffer.byteLength(chunk);
      warm = scanClaudeTranscript(transcriptPath, {
        runtime: warmRuntime,
        ...renderClock(warmRuntime),
      });
      expect(isTranscriptFullyScanned(transcriptPath, written, warmRuntime)).toBe(true);
    }
    const transcriptBytes = fs.statSync(transcriptPath).size;
    expect(transcriptBytes).toBeGreaterThan(3 * TRANSCRIPT_SCAN_BUDGET_BYTES);

    // The warm readings are the ones a caught-up render must show.
    expect(warm.session.permissionMode).toBe("plan");
    expect(warm.activity.tools.find((tool) => tool.id === "tail-tool")?.status).toBe("running");
    expect(warm.activity.agents.map((agent) => agent.type)).toEqual(["tail-reviewer"]);
    for (const id of HEAD_TOOL_IDS) {
      expect(warm.activity.tools.find((tool) => tool.id === id)?.status).toBe("completed");
    }

    // The cold cursor: the same file, an empty cache root, rendered through the collectors.
    const coldRuntime = runtimeWithCache("cold-cache");
    let preEofRenders = 0;
    let caughtUp: Awaited<ReturnType<typeof collectClaude>> | undefined;
    for (let render = 0; render < 64 && !caughtUp; render++) {
      const readings = await collectClaude(transcriptPath, coldRuntime);
      if (isTranscriptFullyScanned(transcriptPath, transcriptBytes, coldRuntime)) {
        caughtUp = readings;
        break;
      }
      preEofRenders++;
      expect(readings.activity, `render ${render} is before EOF`).toEqual(emptyActivity());
      expect(readings.session, `render ${render} is before EOF`).toEqual(emptySessionInfo());
    }
    expect(preEofRenders).toBeGreaterThanOrEqual(3);
    if (!caughtUp) {
      throw new Error("the cold cursor never reached EOF");
    }

    expect(caughtUp.activity).toEqual(warm.activity);
    expect(caughtUp.session).toEqual(warm.session);
    expect(caughtUp.session?.permissionMode).toBe("plan");
    expect(caughtUp.activity?.tools.some((tool) => tool.name === "NotebookEdit")).toBe(true);
    expect(caughtUp.activity?.agents.map((agent) => agent.type)).toEqual(["tail-reviewer"]);
    expect(
      caughtUp.activity?.tools.filter(
        (tool) => HEAD_TOOL_IDS.includes(tool.id) && tool.status === "running",
      ),
    ).toEqual([]);
  });
});
