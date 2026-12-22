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
import { emptySessionInfo } from "../../src/session/types";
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

  test("GENERIC ERROR, CANCELED, and non-zero exit_code mark calls as error while content alone does not", () => {
    const tools = fold([
      response(1, 0, [
        command("false"),
        command("echo b"),
        command("echo c"),
        command("exit 2"),
        command("echo ok"),
      ]),
      result(2, 1, "DONE", "Command exited with code 1."),
      result(3, 2, "CANCELED"),
      result(4, 3, "ERROR", "Tool failed"),
      JSON.stringify({
        step_index: 5,
        type: "GENERIC",
        status: "DONE",
        exit_code: 2,
        created_at: at(4),
        content: "failed",
      }),
      JSON.stringify({
        step_index: 6,
        type: "GENERIC",
        status: "DONE",
        exit_code: 0,
        created_at: at(5),
        content: "ok",
      }),
    ]);
    expect(tools.map((entry) => entry.status)).toEqual([
      "completed",
      "error",
      "error",
      "error",
      "completed",
    ]);
  });

  test("background task SYSTEM_MESSAGE detects non-zero exit codes, trailing zero exit after noisy output, and cancellations", () => {
    const failedId = `${CONVERSATION}/task-fail`;
    const noisySuccessId = `${CONVERSATION}/task-noisy-ok`;
    const canceledId = `${CONVERSATION}/task-cancel`;
    const tools = fold([
      response(1, 0, [command("npm test"), command("echo noisy"), command("sleep 60")]),
      result(2, 1, "RUNNING", backgrounded(failedId)),
      result(3, 1, "RUNNING", backgrounded(noisySuccessId)),
      result(4, 1, "RUNNING", backgrounded(canceledId)),
      systemMessage(
        5,
        5,
        `Task id "${failedId}" finished with result:\nCommand exited with code 1.`,
      ),
      systemMessage(
        6,
        6,
        `Task id "${noisySuccessId}" finished with result:\nCommand exited with code 1.\nThe command exited with code 0.`,
      ),
      systemMessage(
        7,
        7,
        `Task id "${canceledId}" was canceled with result:\nTool execution was canceled`,
      ),
    ]);
    expect(tool(tools, "1:1")).toMatchObject({ status: "error", endTime: new Date(at(5)) });
    expect(tool(tools, "1:2")).toMatchObject({ status: "completed", endTime: new Date(at(6)) });
    expect(tool(tools, "1:3")).toMatchObject({ status: "error", endTime: new Date(at(7)) });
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
      claudeTranscriptInterpreter(NOW),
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

  test("extracts targets for file, search, subagent, MCP, and task tools while rejecting malformed args", () => {
    const tools = fold([
      response(1, 0, [
        { name: "run_command", args: { CommandLine: '"cut off' } },
        { name: "run_command", args: { CommandLine: "42" } },
        { name: "read_file", args: { Path: JSON.stringify("/a/b.ts") } },
        { name: "edit_file", args: { Path: JSON.stringify("src/app.ts") } },
        { name: "search_web", args: { query: JSON.stringify("bun 1.5") } },
        {
          name: "invoke_subagent",
          args: { Role: JSON.stringify("Auditor"), TypeName: '"research"' },
        },
        { name: "call_mcp_tool", args: { ServerName: '"hindsight"', ToolName: '"recall"' } },
        { name: "manage_task", args: { Action: '"status"' } },
        { name: "unknown_tool", args: { foo: '"bar"' } },
      ]),
    ]);
    expect(tools.map((entry) => entry.target)).toEqual([
      undefined,
      undefined,
      "/a/b.ts",
      "src/app.ts",
      "bun 1.5",
      "Auditor",
      "hindsight/recall",
      "status",
      undefined,
    ]);
  });

  test("extracts todos, skills, MCP servers/errors, compactions, and session tokens", () => {
    const reading = foldTranscriptRecords(
      antigravityTranscriptInterpreter(),
      [
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: at(0),
          input_tokens: 1000,
          output_tokens: 200,
          cache_read_tokens: 4000,
          tool_calls: [
            {
              name: "update_steps",
              args: {
                steps: JSON.stringify([
                  { title: "Step 1", status: "done" },
                  { title: "Step 2", status: "in_progress" },
                  { title: "Step 3", status: "pending" },
                ]),
              },
            },
            {
              name: "read_file",
              args: { Path: JSON.stringify("/home/u/.agents/skills/tdd/SKILL.md") },
            },
            { name: "call_mcp_tool", args: { ServerName: '"srvA"', ToolName: '"op1"' } },
            { name: "call_mcp_tool", args: { ServerName: '"srvB"', ToolName: '"op2"' } },
            { name: "call_mcp_tool", args: { ServerName: '"srvC"', ToolName: '"op3"' } },
          ],
        }),
        result(2, 1, "DONE"),
        result(3, 1, "DONE"),
        result(4, 1, "ERROR", "boom"),
        result(5, 1, "DONE"),
        result(6, 1, "ERROR", "still broken"),
        JSON.stringify({
          step_index: 7,
          type: "CHECKPOINT",
          created_at: at(2),
          content: "# Resuming from a compaction",
        }),
        JSON.stringify({
          step_index: 8,
          type: "PLANNER_RESPONSE",
          created_at: at(3),
          input_tokens: 500,
          output_tokens: 100,
          cache_read_tokens: 1000,
          tool_calls: [
            { name: "call_mcp_tool", args: { ServerName: '"srvA"', ToolName: '"op1"' } },
          ],
        }),
        result(9, 4, "DONE"),
      ],
      NOW,
    );

    expect(reading.todos).toEqual([
      { content: "Step 1", status: "completed" },
      { content: "Step 2", status: "in_progress" },
      { content: "Step 3", status: "pending" },
    ]);
    expect(reading.session.skills).toEqual(["tdd"]);
    expect(reading.session.mcpServers).toEqual(["srvA", "srvB", "srvC"]);
    // srvA recovered on its second call, while srvC remained failed.
    expect(reading.session.mcpErrors).toEqual(["srvC"]);
    expect(reading.session.compactions).toBe(1);
    expect(reading.session.tokens).toEqual({
      inputTokens: 1500,
      outputTokens: 300,
      cacheCreationTokens: 0,
      cacheReadTokens: 5000,
    });
  });

  test.each([
    ["/home/u/.agents/skills/tdd/1.0.0/SKILL.md", ["tdd"]],
    ["/home/u/.agents/skills/tdd/v2.1.0-rc.1/SKILL.md", ["tdd"]],
    ["/home/u/.agents/skills/tdd/stable/SKILL.md", ["tdd"]],
    // Not a version, so not where Antigravity looks for a skill.
    ["/home/u/.agents/skills/tdd/examples/SKILL.md", []],
  ])("the skill read from %s is %j", (skillPath, skills) => {
    const reading = foldTranscriptRecords(
      antigravityTranscriptInterpreter(),
      [response(1, 0, [{ name: "read_file", args: { Path: JSON.stringify(skillPath) } }])],
      NOW,
    );
    expect(reading.session.skills).toEqual(skills);
  });

  test("an eager MCP call names the longest configured server that fits, and its outcome", () => {
    const calls = ["mcp_git_status", "mcp_git_hub_create_issue", "mcp_acme_db_query"];
    const reading = foldTranscriptRecords(
      antigravityTranscriptInterpreter(() => ["git", "git_hub", "unused"]),
      [
        response(
          1,
          0,
          calls.map((name) => ({ name, args: {} })),
        ),
        result(2, 1, "DONE"),
        result(3, 1, "ERROR", "boom"),
        result(4, 1, "DONE"),
      ],
      NOW,
    );
    // The third is a plugin's server: no config file names it, so only its tool is shown.
    expect(reading.session.mcpServers).toEqual(["git", "git_hub"]);
    expect(reading.session.mcpErrors).toEqual(["git_hub"]);
    expect(reading.tools.map((entry) => entry.name)).toEqual(calls);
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
    expect(interpreter.finalize(revived!)).toEqual(
      foldTranscriptRecords(antigravityTranscriptInterpreter(), FIXTURE, NOW),
    );

    expect(interpreter.revive(null)).toBeNull();
    expect(interpreter.revive({ ...raw, pairing: [1, 2] })).toBeNull();
    expect(interpreter.revive({ ...raw, calls: [{ id: "1:1" }] })).toBeNull();
    expect(interpreter.revive({ ...raw, compactions: -1 })).toBeNull();
    expect(interpreter.revive({ ...raw, todos: [{ content: "x", status: "bogus" }] })).toBeNull();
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
    const options = {
      cwd: "/work",
      runtime,
      now: NOW,
      readingStore: memoizeReadingStore(runtime, NOW),
    };
    expect(scanAntigravityTranscript({ conversationId: "" }, options)).toEqual({
      tools: [],
      todos: [],
      session: emptySessionInfo(),
      caughtUp: true,
    });
    expect(scanAntigravityTranscript({ conversationId: CONVERSATION }, options)).toEqual({
      tools: [],
      todos: [],
      session: emptySessionInfo(),
      caughtUp: true,
    });
  });

  test("the MCP config is read once for a scan's eager calls, and not for any other call", () => {
    const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: "/mock/cache" } });
    runtime.setNow(NOW);
    const configPath = "/work/.agents/mcp_config.json";
    runtime.writeFileSync(configPath, JSON.stringify({ mcpServers: { search: {} } }));
    let configReads = 0;
    const readFileSync = runtime.readFileSync.bind(runtime);
    runtime.readFileSync = (filePath) => {
      configReads += filePath === configPath ? 1 : 0;
      return readFileSync(filePath);
    };
    const transcriptPath = "/mock/transcript.jsonl";
    let transcript = "";
    const scanOf = (...names: ReadonlyArray<string>) => {
      const calls = names.map((name) => ({ name, args: {} }));
      transcript += `${response(1, 0, calls)}\n`;
      runtime.writeFileSync(transcriptPath, transcript);
      return scanAntigravityTranscript(
        { transcriptPath },
        { cwd: "/work", runtime, now: NOW, readingStore: memoizeReadingStore(runtime, NOW) },
      ).session.mcpServers;
    };
    expect(scanOf("list_dir")).toEqual([]);
    expect(configReads).toBe(0);
    expect(scanOf("mcp_search_query", "mcp_search_fetch")).toEqual(["search"]);
    expect(configReads).toBe(1);
  });

  test("a cursor scanning the transcript in appends reads what one fold reads", () => {
    const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: "/mock/cache" } });
    runtime.setNow(NOW);
    const transcriptPath = "/mock/transcript.jsonl";
    const scan = () =>
      scanAntigravityTranscript(
        { transcriptPath },
        { cwd: "/work", runtime, now: NOW, readingStore: memoizeReadingStore(runtime, NOW) },
      );
    const half = through(9).length;
    runtime.writeFileSync(transcriptPath, `${FIXTURE.slice(0, half).join("\n")}\n`);
    expect(scan()).toEqual({
      ...foldTranscriptRecords(antigravityTranscriptInterpreter(), FIXTURE.slice(0, half), NOW),
      caughtUp: true,
    });
    runtime.writeFileSync(transcriptPath, `${FIXTURE.join("\n")}\n`);
    expect(scan()).toEqual({
      ...foldTranscriptRecords(antigravityTranscriptInterpreter(), FIXTURE, NOW),
      caughtUp: true,
    });
  });
});
