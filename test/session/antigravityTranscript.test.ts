/**
 * Antigravity's transcript interpreter: which tools a compact `transcript.jsonl`
 * shows, and in what state.
 *
 * `testdata/scenarios/antigravity-background-task/transcript.jsonl` is hand-written to hold, in
 * one file, every shape the header of `src/session/antigravityTranscript.ts` states as observed:
 * `PLANNER_RESPONSE` records carrying `model` and `tool_calls`, each call answered by a
 * `GENERIC` result in call order, an `EPHEMERAL_MESSAGE`, three results of one response sharing
 * one `created_at`, and results with no `exit_code`. Beside them it holds what the header's
 * status rules read: an `INVALID` result, a background task's `RUNNING` result and the
 * `SYSTEM_MESSAGE` that finishes it, and a `sender=system` notice. It carries a `source` key only
 * on the `EPHEMERAL_MESSAGE` and a `status` key only on `GENERIC` records: the interpreter reads
 * no `source`, and `status` only in `applyResult` (`src/session/antigravityTranscript.ts`). The
 * records built inline below cover the pairing rules the header marks as chosen.
 */

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { memoizeReadingStore } from "../../src/readings/store";
import { claudeTranscriptInterpreter } from "../../src/session/claudeTranscript";
import {
  antigravityTranscriptInterpreter,
  scanAntigravityTranscript,
} from "../../src/session/antigravityTranscript";
import { foldTranscriptRecords } from "../../src/session/transcriptInterpreter";
import type { ToolEntry } from "../../src/session/types";
import { testdata } from "../helpers/fixtures";

const FIXTURE = fs
  .readFileSync(testdata("scenarios", "antigravity-background-task", "transcript.jsonl"), "utf8")
  .trimEnd()
  .split("\n");
const NOW = new Date("2026-11-24T22:00:00Z");
const CONVERSATION = "00000000-0000-4000-8000-000000000001";

/** The fixture's records through `step_index` `last`, in file order. */
function through(last: number): Array<string> {
  return FIXTURE.filter((line) => (JSON.parse(line) as { step_index: number }).step_index <= last);
}

function fold(records: Iterable<string>, now: Date = NOW): Array<ToolEntry> {
  return foldTranscriptRecords(antigravityTranscriptInterpreter(), records, now).tools;
}

function tool(tools: Array<ToolEntry>, id: string): ToolEntry {
  const found = tools.find((entry) => entry.id === id);
  if (!found) {
    throw new Error(`no tool ${id} in ${JSON.stringify(tools)}`);
  }
  return found;
}

const at = (second: number) => `2026-11-24T21:04:${String(second).padStart(2, "0")}Z`;

function response(step: number, second: number, calls: Array<unknown> | null): string {
  return JSON.stringify({
    step_index: step,
    type: "PLANNER_RESPONSE",
    created_at: at(second),
    ...(calls ? { tool_calls: calls } : {}),
  });
}

function command(commandLine: string) {
  return {
    name: "run_command",
    args: { CommandLine: JSON.stringify(commandLine), WaitMsBeforeAsync: "5000" },
  };
}

function result(step: number, second: number, status: string, content = "done"): string {
  return JSON.stringify({
    step_index: step,
    type: "GENERIC",
    status,
    created_at: at(second),
    content,
  });
}

function systemMessage(step: number, second: number, content: string): string {
  return JSON.stringify({
    step_index: step,
    type: "SYSTEM_MESSAGE",
    created_at: at(second),
    content,
  });
}

const backgrounded = (taskId: string) =>
  `Tool is running as a background task with task id: ${taskId}\nTask Description: wait`;
const finished = (taskId: string) =>
  `sender=${taskId}\nTask id "${taskId}" finished with result:\nCommand exited with code 0.`;

describe("the hand-written transcript", () => {
  test("a call before its result is running, and DONE makes it completed at the result's time", () => {
    expect(fold(through(2))).toEqual([
      {
        id: "2:1",
        name: "run_command",
        target: "echo hi",
        status: "running",
        startTime: new Date("2026-11-24T21:03:01Z"),
      },
    ]);
    expect(tool(fold(through(3)), "2:1")).toEqual({
      id: "2:1",
      name: "run_command",
      target: "echo hi",
      status: "completed",
      startTime: new Date("2026-11-24T21:03:01Z"),
      endTime: new Date("2026-11-24T21:03:02Z"),
    });
  });

  test("INVALID makes the call an error", () => {
    expect(tool(fold(through(13)), "12:1")).toMatchObject({
      name: "invoke_subagent",
      status: "error",
      endTime: new Date("2026-11-24T21:03:22Z"),
    });
    expect(tool(fold(through(13)), "12:1").target).toBeUndefined();
  });

  test("a RUNNING call stays running through a sender=system notice and a later response, until the SYSTEM_MESSAGE naming its task id", () => {
    // Its task id is followed by "\nTask Description: ...", and still matches.
    expect(tool(fold(through(7)), "6:1").status).toBe("running");
    expect(tool(fold(through(8)), "6:1").status).toBe("running");
    expect(tool(fold(through(9)), "6:1").status).toBe("running");
    expect(tool(fold(through(10)), "6:1")).toMatchObject({
      status: "completed",
      endTime: new Date("2026-11-24T21:03:16Z"),
    });
  });

  test("three calls answered DONE, INVALID, DONE pair by order, with or without an EPHEMERAL_MESSAGE between results", () => {
    const withEphemeral = FIXTURE;
    const withoutEphemeral = FIXTURE.filter((line) => !line.includes('"EPHEMERAL_MESSAGE"'));
    expect(withoutEphemeral).toHaveLength(FIXTURE.length - 1);
    for (const records of [withEphemeral, withoutEphemeral]) {
      const tools = fold(records);
      expect(["15:1", "15:2", "15:3"].map((id) => tool(tools, id).status)).toEqual([
        "completed",
        "error",
        "completed",
      ]);
      expect(["15:1", "15:2", "15:3"].map((id) => tool(tools, id).target)).toEqual([
        "echo one",
        "echo two",
        "echo three",
      ]);
    }
  });

  test("the whole transcript ends with every call finished", () => {
    expect(fold(FIXTURE).map((entry) => [entry.id, entry.status])).toEqual([
      ["2:1", "completed"],
      ["6:1", "completed"],
      ["12:1", "error"],
      ["15:1", "completed"],
      ["15:2", "error"],
      ["15:3", "completed"],
    ]);
  });
});

describe("the chosen pairing rules, on records built inline", () => {
  const taskId = `${CONVERSATION}/task-3`;

  test("a later PLANNER_RESPONSE closes an unanswered call as completed at its time and leaves a backgrounded one running", () => {
    const tools = fold([
      response(1, 0, [command("sleep 9"), command("echo unanswered")]),
      result(2, 1, "RUNNING", backgrounded(taskId)),
      response(3, 5, null),
    ]);
    expect(tool(tools, "1:1")).toMatchObject({ status: "running" });
    expect(tool(tools, "1:1").endTime).toBeUndefined();
    expect(tool(tools, "1:2")).toMatchObject({
      status: "completed",
      endTime: new Date(at(5)),
    });
  });

  test("a null record closes an unanswered call at now and leaves a backgrounded one running", () => {
    const tools = fold([
      response(1, 0, [command("sleep 9"), command("echo unanswered")]),
      result(2, 1, "RUNNING", backgrounded(taskId)),
      "",
    ]);
    expect(tool(tools, "1:1").status).toBe("running");
    expect(tool(tools, "1:2")).toMatchObject({ status: "completed", endTime: NOW });
  });

  test("the backgrounded call a null left running still completes on its SYSTEM_MESSAGE", () => {
    const tools = fold([
      response(1, 0, [command("sleep 9")]),
      result(2, 1, "RUNNING", backgrounded(taskId)),
      "",
      systemMessage(3, 7, finished(taskId)),
    ]);
    expect(tool(tools, "1:1")).toMatchObject({ status: "completed", endTime: new Date(at(7)) });
  });

  test("a GENERIC after a null changes no call, including one the null closed", () => {
    const tools = fold([
      response(1, 0, [command("echo a"), command("echo b")]),
      result(2, 1, "DONE"),
      "",
      result(3, 2, "INVALID"),
      result(4, 3, "INVALID"),
    ]);
    expect(tool(tools, "1:1")).toMatchObject({ status: "completed", endTime: new Date(at(1)) });
    expect(tool(tools, "1:2")).toMatchObject({ status: "completed", endTime: NOW });
  });

  test("results pair again after the next PLANNER_RESPONSE that follows a null", () => {
    const tools = fold([
      response(1, 0, [command("echo a")]),
      "",
      response(2, 1, [command("echo b")]),
      result(3, 2, "INVALID"),
    ]);
    expect(tool(tools, "2:1").status).toBe("error");
  });

  test("a RUNNING result with no task id is closed like an unanswered call, and the result after it answers the next call", () => {
    const answered = fold([
      response(1, 0, [command("echo a"), command("echo b")]),
      result(2, 1, "RUNNING", "Tool is running."),
      result(3, 2, "INVALID"),
    ]);
    expect(tool(answered, "1:1").status).toBe("running");
    expect(tool(answered, "1:2").status).toBe("error");

    const closed = fold([
      response(1, 0, [command("echo a"), command("echo b")]),
      result(2, 1, "RUNNING", "Tool is running."),
      result(3, 2, "INVALID"),
      response(4, 6, null),
    ]);
    expect(tool(closed, "1:1")).toMatchObject({ status: "completed", endTime: new Date(at(6)) });
  });

  test("a task id ends at the first whitespace character", () => {
    const tools = fold([
      response(1, 0, [command("sleep 9")]),
      result(
        2,
        1,
        "RUNNING",
        `Tool is running as a background task with task id: ${taskId} (sleep 9)`,
      ),
      systemMessage(3, 5, finished(taskId)),
    ]);
    expect(tool(tools, "1:1")).toMatchObject({ status: "completed", endTime: new Date(at(5)) });
  });

  test("an empty task id is no task id", () => {
    const tools = fold([
      response(1, 0, [command("sleep 9")]),
      result(
        2,
        1,
        "RUNNING",
        "Tool is running as a background task with task id: \nTask Description: x",
      ),
      response(3, 4, null),
    ]);
    expect(tool(tools, "1:1")).toMatchObject({ status: "completed", endTime: new Date(at(4)) });
  });

  test("a SYSTEM_MESSAGE naming another task leaves a backgrounded call running", () => {
    const tools = fold([
      response(1, 0, [command("sleep 9")]),
      result(2, 1, "RUNNING", backgrounded(taskId)),
      systemMessage(3, 2, finished(`${CONVERSATION}/task-30`)),
      systemMessage(4, 3, "A reminder with no sender."),
    ]);
    expect(tool(tools, "1:1").status).toBe("running");
  });

  test("a GENERIC past the response's last call changes nothing", () => {
    const tools = fold([
      response(1, 0, [command("echo a")]),
      result(2, 1, "DONE"),
      result(3, 2, "INVALID"),
    ]);
    expect(tools).toHaveLength(1);
    expect(tool(tools, "1:1").status).toBe("completed");
  });

  test("any other GENERIC status completes the call, and content is never read for an exit code", () => {
    const tools = fold([
      response(1, 0, [command("false"), command("echo b")]),
      result(2, 1, "DONE", "Command exited with code 1."),
      result(3, 2, "CANCELED"),
    ]);
    expect(tools.map((entry) => entry.status)).toEqual(["completed", "completed"]);
  });

  test("a call entry with no string name holds its position but makes no tool", () => {
    const tools = fold([
      response(1, 0, [{ args: {} }, command("echo b")]),
      result(2, 1, "DONE"),
      result(3, 2, "INVALID"),
    ]);
    expect(tools.map((entry) => [entry.id, entry.status])).toEqual([["1:2", "error"]]);
  });

  test("a record that is not a JSON object, or a GENERIC without a status, is skipped and not counted", () => {
    const tools = fold([
      response(1, 0, [command("echo a"), command("echo b")]),
      "not json",
      "[1, 2]",
      JSON.stringify({ step_index: 2, type: "GENERIC", created_at: at(1), content: "x" }),
      result(3, 2, "INVALID"),
    ]);
    expect(tools.map((entry) => entry.status)).toEqual(["error", "running"]);
  });

  test("a PLANNER_RESPONSE with calls but no step index is skipped", () => {
    const tools = fold([
      response(1, 0, [command("echo a")]),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: at(1),
        tool_calls: [command("echo b")],
      }),
      result(2, 2, "INVALID"),
    ]);
    expect(tools.map((entry) => [entry.id, entry.status])).toEqual([["1:1", "error"]]);
  });

  test("a record whose created_at is missing, not a string, or unparseable is applied at now", () => {
    // A number would parse as a year if it were stringified first.
    const numbered = fold([
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: 2026,
        tool_calls: [command("echo a")],
      }),
    ]);
    expect(numbered[0]!.startTime).toEqual(NOW);
    const tools = fold([
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "yesterday",
        tool_calls: [command("echo a")],
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: "done" }),
    ]);
    expect(tools).toEqual([
      {
        id: "1:1",
        name: "run_command",
        target: "echo a",
        status: "completed",
        startTime: NOW,
        endTime: NOW,
      },
    ]);
  });
});

describe("tool entry fields", () => {
  test("a run_command target is its decoded CommandLine, collapsed and clipped as Claude's Bash target", () => {
    const commandLine = "git   log\n--oneline --graph --decorate --all --color=always";
    const [entry] = fold([response(1, 0, [command(commandLine)])]);
    const claude = foldTranscriptRecords(
      claudeTranscriptInterpreter(),
      [
        JSON.stringify({
          type: "assistant",
          timestamp: at(0),
          message: {
            content: [{ type: "tool_use", id: "b", name: "Bash", input: { command: commandLine } }],
          },
        }),
      ],
      NOW,
    );
    expect(entry!.target).toBe("git log --oneline --graph --de…");
    expect(entry!.target).toBe(claude.activity.tools[0]!.target);
  });

  test("a CommandLine that does not decode to a string, and every other tool, carry no target", () => {
    const tools = fold([
      response(1, 0, [
        { name: "run_command", args: { CommandLine: '"cut off' } },
        { name: "run_command", args: { CommandLine: "42" } },
        { name: "view_file", args: { AbsolutePath: JSON.stringify("/a/b") } },
      ]),
    ]);
    expect(tools.map((entry) => entry.target)).toEqual([undefined, undefined, undefined]);
  });

  test("a tool name is sanitized for the terminal", () => {
    const [entry] = fold([response(1, 0, [{ name: "\u001b[31mview_file", args: {} }])]);
    expect(entry!.name).toBe("view_file");
  });
});

function taskId(step: number): string {
  return `${CONVERSATION}/task-${step}`;
}

describe("bounds", () => {
  test("more than 20 calls publish only the newest 20, and a dropped call still takes its result", () => {
    const calls = Array.from({ length: 23 }, (_, index) => command(`echo ${index + 1}`));
    const tools = fold([
      response(1, 0, calls),
      result(2, 1, "DONE"),
      result(3, 1, "DONE"),
      result(4, 1, "DONE"),
      result(5, 2, "INVALID"),
    ]);
    expect(tools.map((entry) => entry.id)).toEqual(
      Array.from({ length: 20 }, (_, index) => `1:${index + 4}`),
    );
    expect(tool(tools, "1:4").status).toBe("error");
  });

  test("a backgrounded call that leaves the newest 20 takes its pending task id with it", () => {
    const records = [
      response(1, 0, [command("sleep 99")]),
      result(2, 1, "RUNNING", backgrounded(taskId(2))),
    ];
    for (let step = 3; step < 3 + 20 * 2; step += 2) {
      records.push(
        response(step, 2, [command("sleep 99")]),
        result(step + 1, 3, "RUNNING", backgrounded(taskId(step + 1))),
      );
    }
    const state = antigravityTranscriptInterpreter().initial();
    const interpreter = antigravityTranscriptInterpreter();
    for (const record of records) {
      interpreter.apply(state, record, NOW);
    }
    const serialized = interpreter.serialize(state) as { calls: Array<{ taskId?: string }> };
    expect(serialized.calls).toHaveLength(20);
    expect(serialized.calls.map((call) => call.taskId)).not.toContain(taskId(2));
  });
});

describe("persistence", () => {
  test("a state survives serialize and revive unchanged, and a mis-shaped one is refused", () => {
    const interpreter = antigravityTranscriptInterpreter();
    const state = interpreter.initial();
    for (const record of through(13)) {
      interpreter.apply(state, record, NOW);
    }
    const persisted = JSON.stringify(interpreter.serialize(state));
    const raw = JSON.parse(persisted) as Record<string, unknown>;
    const revived = interpreter.revive(raw);
    expect(revived).not.toBeNull();
    expect(interpreter.finalize(revived!)).toEqual(interpreter.finalize(state));

    // The background call still completes after the round trip.
    for (const record of FIXTURE.slice(through(13).length)) {
      interpreter.apply(revived!, record, NOW);
    }
    expect(interpreter.finalize(revived!)).toEqual({ tools: fold(FIXTURE) });

    expect(interpreter.revive(null)).toBeNull();
    expect(interpreter.revive({ ...raw, pairing: [1, 2] })).toBeNull();
    expect(interpreter.revive({ ...raw, calls: [{ id: "1:1" }] })).toBeNull();
    expect(
      interpreter.revive({
        ...raw,
        calls: Array.from({ length: 21 }, () => (raw.calls as Array<unknown>)[0]),
      }),
    ).toBeNull();
  });

  test("an empty conversation id is no app-data path, even with a transcript where one would land", () => {
    const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: "/mock/cache" } });
    runtime.writeFileSync(
      "/mock/home/.gemini/antigravity-cli/brain/.system_generated/logs/transcript.jsonl",
      `${FIXTURE.join("\n")}\n`,
    );
    const options = { runtime, now: NOW, readingStore: memoizeReadingStore(runtime, NOW) };
    expect(scanAntigravityTranscript({ conversationId: "" }, options)).toEqual({
      tools: [],
      caughtUp: true,
    });
    expect(scanAntigravityTranscript({ conversationId: CONVERSATION }, options)).toEqual({
      tools: [],
      caughtUp: true,
    });
  });

  test("a cursor scanning the transcript in appends reads what one fold reads", () => {
    const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: "/mock/cache" } });
    runtime.setNow(NOW);
    const transcriptPath = "/mock/transcript.jsonl";
    const scan = () =>
      scanAntigravityTranscript(
        { transcriptPath },
        { runtime, now: NOW, readingStore: memoizeReadingStore(runtime, NOW) },
      );
    const half = through(9).length;
    runtime.writeFileSync(transcriptPath, `${FIXTURE.slice(0, half).join("\n")}\n`);
    expect(scan()).toEqual({ tools: fold(FIXTURE.slice(0, half)), caughtUp: true });
    runtime.writeFileSync(transcriptPath, `${FIXTURE.join("\n")}\n`);
    expect(scan()).toEqual({ tools: fold(FIXTURE), caughtUp: true });
  });
});
