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

  test("stays empty while the file ends inside an oversized record, until its newline arrives", async () => {
    const transcriptPath = path.join(tempRoot, "discard.jsonl");
    const runtime = runtimeWithCache("discard-cache");
    const head = jsonl([
      { type: "permission-mode", permissionMode: "acceptEdits" },
      toolUse("head-bash", "Bash", { command: "echo head" }, 1),
    ]);
    // Larger than one budget and not yet terminated: the scanner can only prune it until it ends.
    const oversized = JSON.stringify({
      type: "user",
      timestamp: at(2),
      message: { role: "user", content: "y".repeat(TRANSCRIPT_SCAN_BUDGET_BYTES + 4096) },
    });
    fs.writeFileSync(transcriptPath, head + oversized);
    const unterminatedBytes = fs.statSync(transcriptPath).size;

    // Render until the cursor has pruned through every byte on disk, then twice more: the record
    // is still open, so none of these renders is caught up.
    let rendersAtEof = 0;
    for (let render = 0; render < 64 && rendersAtEof < 3; render++) {
      const readings = await collectClaude(transcriptPath, runtime);
      if (isTranscriptFullyScanned(transcriptPath, unterminatedBytes, runtime)) {
        rendersAtEof++;
      }
      expect(readings.activity, `render ${render} is inside the record`).toEqual(emptyActivity());
      expect(readings.session, `render ${render} is inside the record`).toEqual(emptySessionInfo());
    }
    expect(rendersAtEof).toBe(3);

    fs.appendFileSync(
      transcriptPath,
      `\n${jsonl([
        { type: "permission-mode", permissionMode: "plan" },
        toolResult("head-bash", 3),
        toolUse("tail-tool", "NotebookEdit", { notebook_path: "/work/tail-only.ipynb" }, 4),
      ])}`,
    );
    const terminatedBytes = fs.statSync(transcriptPath).size;
    const readings = await collectClaude(transcriptPath, runtime);
    expect(isTranscriptFullyScanned(transcriptPath, terminatedBytes, runtime)).toBe(true);

    expect(readings.session?.permissionMode).toBe("plan");
    expect(readings.activity?.tools.map((tool) => [tool.id, tool.status])).toEqual([
      ["head-bash", "completed"],
      ["tail-tool", "running"],
    ]);
  });

  test("is caught up when the file ends in a legal unterminated record, and stays current once it ends", async () => {
    const completeAppends = [
      jsonl([
        { type: "permission-mode", permissionMode: "acceptEdits" },
        toolUse("head-bash", "Bash", { command: "echo head" }, 1),
      ]),
    ];
    for (let block = 0; block < 6; block++) {
      completeAppends.push(
        jsonl(Array.from({ length: 4 }, (_, i) => padding(100 + block * 4 + i))),
      );
    }
    completeAppends.push(
      jsonl([
        toolResult("head-bash", 500),
        toolUse("tail-tool", "NotebookEdit", { notebook_path: "/work/tail-only.ipynb" }, 501),
      ]),
    );
    // A legal record, well under one budget, whose newline has not been written yet.
    const unterminated = JSON.stringify({
      ...toolUse("final-agent", "Agent", { subagent_type: "final-reviewer" }, 502),
      note: "z".repeat(4000),
    });
    expect(Buffer.byteLength(unterminated)).toBeLessThan(TRANSCRIPT_SCAN_BUDGET_BYTES / 8);

    // The reference: a cursor that kept pace with the complete records as they were written.
    const referencePath = path.join(tempRoot, "partial-reference.jsonl");
    const referenceRuntime = runtimeWithCache("partial-reference-cache");
    let reference = scanClaudeTranscript(referencePath, {
      runtime: referenceRuntime,
      ...renderClock(referenceRuntime),
    });
    for (const chunk of completeAppends) {
      fs.appendFileSync(referencePath, chunk);
      reference = scanClaudeTranscript(referencePath, {
        runtime: referenceRuntime,
        ...renderClock(referenceRuntime),
      });
      expect(reference.caughtUp).toBe(true);
    }
    const completeBytes = fs.statSync(referencePath).size;
    expect(completeBytes).toBeGreaterThan(TRANSCRIPT_SCAN_BUDGET_BYTES);
    expect(reference.session.permissionMode).toBe("acceptEdits");
    expect(reference.activity.tools.map((tool) => [tool.id, tool.status])).toEqual([
      ["head-bash", "completed"],
      ["tail-tool", "running"],
    ]);

    // The cold cursor over the same complete records plus the unterminated one.
    const transcriptPath = path.join(tempRoot, "partial.jsonl");
    const runtime = runtimeWithCache("partial-cache");
    fs.writeFileSync(transcriptPath, completeAppends.join("") + unterminated);
    const unterminatedBytes = fs.statSync(transcriptPath).size;
    let atEof: Awaited<ReturnType<typeof collectClaude>> | undefined;
    for (let render = 0; render < 64 && !atEof; render++) {
      const readings = await collectClaude(transcriptPath, runtime);
      if (isTranscriptFullyScanned(transcriptPath, unterminatedBytes, runtime)) {
        atEof = readings;
      }
    }
    if (!atEof) {
      throw new Error("the cold cursor never reached EOF");
    }

    expect(atEof.activity, "an unterminated legal record is still caught up").not.toEqual(
      emptyActivity(),
    );
    expect(atEof.activity).toEqual(reference.activity);
    expect(atEof.session).toEqual(reference.session);

    // The record's newline arrives: the readings now include it, and match a reference that has it.
    fs.appendFileSync(transcriptPath, "\n");
    fs.appendFileSync(referencePath, `${unterminated}\n`);
    reference = scanClaudeTranscript(referencePath, {
      runtime: referenceRuntime,
      ...renderClock(referenceRuntime),
    });
    expect(reference.caughtUp).toBe(true);
    expect(reference.activity.agents.map((agent) => agent.type)).toEqual(["final-reviewer"]);

    const terminated = await collectClaude(transcriptPath, runtime);
    expect(terminated.activity).toEqual(reference.activity);
    expect(terminated.session).toEqual(reference.session);
  });
});
