import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { defaultConfig } from "../../src/config/cascade";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { antigravityProvider } from "../../src/providers/antigravity";
import { COLLECTORS } from "../../src/providers/collectors";
import type { CollectorContext } from "../../src/providers/collectors";
import { memoizeReadingStore } from "../../src/readings/store";
import { memoizeChosenRepository } from "../../src/workspace/repository";
import type { HudSnapshot } from "../../src/providers/snapshot";
import { renderWidget } from "../../src/widgets/catalog";
import { WorkspaceContextEngine } from "../../src/workspace/workspaceContext";
import { makeWidgetCtx, withoutIcons } from "../helpers/widgetContext";
import { documentedPayload, testdata } from "../helpers/fixtures";

/** The documented payload with its one subagent in `status`. */
function withSubagentStatus(status: string) {
  const payload = documentedPayload("antigravity");
  const [subagent] = payload.subagents as Array<Record<string, unknown>>;
  return { ...payload, subagents: [{ ...subagent, status }] };
}

function collectorContext(
  provider: "antigravity" | "claude",
  snapshot: HudSnapshot,
  runtime: MockPlatformRuntime,
): CollectorContext {
  const workspaceEngine = new WorkspaceContextEngine(runtime);
  return {
    provider,
    snapshot,
    cwd: snapshot.workspace?.currentDir || snapshot.cwd || "",
    now: runtime.now(),
    runtime,
    repository: memoizeChosenRepository(snapshot, runtime),
    readingStore: memoizeReadingStore(runtime, runtime.now()),
    workspaceEngine: async () => workspaceEngine,
  };
}

async function antigravityActivity(record: Record<string, unknown>) {
  const runtime = new MockPlatformRuntime();
  const snapshot = antigravityProvider.createSnapshot(record, runtime.now());
  if (!snapshot) {
    throw new Error("payload did not normalize to an Antigravity snapshot");
  }
  const activity = await COLLECTORS.activity.collect(
    collectorContext("antigravity", snapshot, runtime),
  );
  if (!activity) {
    throw new Error("Antigravity activity collector returned no reading");
  }
  return { activity, snapshot };
}

describe("provider-neutral activity collection", () => {
  test("maps the documented running Antigravity subagent name and role without inventing a timestamp", async () => {
    const { activity, snapshot } = await antigravityActivity(documentedPayload("antigravity"));
    const source = snapshot.subagents![0]!;
    if (!source.name || !source.role) {
      throw new Error("the documented subagent is missing name or role");
    }

    expect(activity.agents).toEqual([
      {
        id: "subagent:0",
        type: source.name,
        description: source.role,
        status: "running",
      },
    ]);
    expect(activity.agents[0]!.startTime).toBeUndefined();
    expect(activity.tools).toEqual([]);
    expect(activity.todos).toEqual([]);
  });

  test("maps a completed Antigravity subagent status", async () => {
    const { activity } = await antigravityActivity(withSubagentStatus("completed"));
    expect(activity.agents).toHaveLength(1);
    expect(activity.agents[0]!.status).toBe("completed");
  });

  test("returns empty activity arrays when an Antigravity payload has no subagents", async () => {
    const { subagents: _subagents, ...withoutSubagents } = documentedPayload("antigravity");
    const { activity } = await antigravityActivity(withoutSubagents);
    expect(activity).toEqual({ tools: [], agents: [], todos: [] });
  });

  test("drops unverified Antigravity subagents and sanitizes verified display text", async () => {
    const { activity } = await antigravityActivity({
      product: "antigravity",
      subagents: [
        { name: "", role: "missing name", status: "running" },
        { name: "Future", role: "unknown state", status: "paused" },
        { name: "\u001b[31mExplore", role: "safe\u0007 role", status: "running" },
      ],
    });

    expect(activity.agents).toEqual([
      {
        id: "subagent:2",
        type: "Explore",
        description: "safe role",
        status: "running",
      },
    ]);
  });

  test("renders the documented Antigravity agent with a truncated role and no elapsed parenthetical", async () => {
    const { activity, snapshot } = await antigravityActivity(documentedPayload("antigravity"));
    const config = withoutIcons(defaultConfig());
    config.color = false;

    const rendered = renderWidget(
      { type: "agents" },
      makeWidgetCtx({ snapshot, config, readings: { activity } }),
    );

    expect(rendered).toContain("research");
    expect(rendered).toContain("Summarize the factorial function's call…");
    expect(rendered).not.toContain("(<1s)");
    expect(rendered).not.toMatch(/\(\d+(?:s|m|h)/);
  });
});

const APP_DATA_PATH = (home: string, id: string) =>
  path.join(home, ".gemini/antigravity-cli/brain", id, ".system_generated/logs/transcript.jsonl");

function runtimeWithHome(home = "/mock/home"): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: "/mock/cache" } });
  runtime.homedir = () => home;
  return runtime;
}

async function collect(runtime: MockPlatformRuntime, payload: Record<string, unknown>) {
  const snapshot = antigravityProvider.createSnapshot(
    { product: "antigravity", ...payload },
    runtime.now(),
  );
  if (!snapshot) {
    throw new Error("payload did not normalize to an Antigravity snapshot");
  }
  const activity = await COLLECTORS.activity.collect(
    collectorContext("antigravity", snapshot, runtime),
  );
  if (!activity) {
    throw new Error("Antigravity activity collector returned no reading");
  }
  return activity;
}

const toolIds = (activity: { tools: Array<{ id: string }> }) =>
  activity.tools.map((tool) => tool.id);

describe("Antigravity tools from the conversation transcript", () => {
  const CONVERSATION = "00000000-0000-4000-8000-000000000001";
  const TRANSCRIPT = fs.readFileSync(
    testdata("scenarios", "antigravity-background-task", "transcript.jsonl"),
    "utf8",
  );
  const TOOL_IDS = ["2:1", "6:1", "12:1", "15:1", "15:2", "15:3"];

  test("transcript_path is used as given when it is a file", async () => {
    const runtime = runtimeWithHome();
    runtime.writeFileSync("/given/transcript.jsonl", TRANSCRIPT);
    runtime.writeFileSync(
      APP_DATA_PATH("/mock/home", CONVERSATION),
      TRANSCRIPT.split("\n").slice(0, 2).join("\n") + "\n",
    );

    const activity = await collect(runtime, {
      transcript_path: "/given/transcript.jsonl",
      conversation_id: CONVERSATION,
    });
    expect(toolIds(activity)).toEqual(TOOL_IDS);
    expect(activity.todos).toEqual([]);
  });

  test("the app-data transcript is resolved from conversation_id when transcript_path is not a file", async () => {
    const runtime = runtimeWithHome();
    runtime.writeFileSync(APP_DATA_PATH("/mock/home", CONVERSATION), TRANSCRIPT);
    for (const transcriptPath of [undefined, "/missing/transcript.jsonl"]) {
      const activity = await collect(runtime, {
        ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
        conversation_id: CONVERSATION,
      });
      expect(toolIds(activity), String(transcriptPath)).toEqual(TOOL_IDS);
    }
  });

  test("nothing is scanned when conversation_id is empty or absent", async () => {
    const runtime = runtimeWithHome();
    // Where an empty id would land: the docs give `conversation_id` empty before the first
    // conversation starts.
    runtime.writeFileSync(APP_DATA_PATH("/mock/home", ""), TRANSCRIPT);
    for (const payload of [{ conversation_id: "" }, {}]) {
      expect(await collect(runtime, payload), JSON.stringify(payload)).toEqual({
        tools: [],
        agents: [],
        todos: [],
      });
    }
  });

  test("nothing is scanned with an empty home directory", async () => {
    const runtime = runtimeWithHome("");
    // Where a relative app-data path would land, resolved against the working directory.
    runtime.writeFileSync(path.resolve(runtime.cwd(), APP_DATA_PATH("", CONVERSATION)), TRANSCRIPT);
    expect((await collect(runtime, { conversation_id: CONVERSATION })).tools).toEqual([]);
  });

  test("nothing is scanned for a conversation_id with a character outside [A-Za-z0-9-]", async () => {
    const runtime = runtimeWithHome();
    for (const id of ["../x", "a/b", "a.b", "a b"]) {
      runtime.writeFileSync(APP_DATA_PATH("/mock/home", id), TRANSCRIPT);
      expect((await collect(runtime, { conversation_id: id })).tools, id).toEqual([]);
    }
  });

  test("payload agents render while the cursor has not caught up; tools wait for it", async () => {
    const runtime = runtimeWithHome();
    // Over one 64 KiB budget, so the first scan stops short of the end.
    // The head opens a call the tail closes, so a head-only reading would show it running.
    const head = JSON.stringify({
      step_index: 99,
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-24T21:02:00Z",
      tool_calls: [{ name: "run_command", args: { CommandLine: '"echo head"' } }],
    });
    const padding = Array.from({ length: 40 }, (_, step) =>
      JSON.stringify({ step_index: 100 + step, type: "USER_INPUT", content: "x".repeat(2000) }),
    ).join("\n");
    runtime.writeFileSync("/given/transcript.jsonl", `${head}\n${padding}\n${TRANSCRIPT}`);
    const payload = {
      transcript_path: "/given/transcript.jsonl",
      subagents: [{ name: "research", role: "Summarize the workspace.", status: "running" }],
    };

    const cold = await collect(runtime, payload);
    expect(cold.agents.map((agent) => agent.type)).toEqual(["research"]);
    expect(cold.tools).toEqual([]);

    const caughtUp = await collect(runtime, payload);
    expect(caughtUp.agents.map((agent) => agent.type)).toEqual(["research"]);
    expect(toolIds(caughtUp)).toEqual(["99:1", ...TOOL_IDS]);
    expect(caughtUp.tools[0]!.status).toBe("completed");
  });

  test("maps Antigravity waiting, failed, and stopped/killed subagent statuses and shares one transcript scan with session", async () => {
    const runtime = runtimeWithHome();
    const transcript = [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T21:03:00Z",
        input_tokens: 1200,
        output_tokens: 300,
        cache_read_tokens: 4800,
        tool_calls: [
          {
            name: "update_steps",
            args: { steps: JSON.stringify([{ title: "Verify parity", status: "in_progress" }]) },
          },
          {
            name: "read_file",
            args: { Path: JSON.stringify("/home/u/.agents/skills/tdd/SKILL.md") },
          },
          { name: "call_mcp_tool", args: { ServerName: '"context7"', ToolName: '"query"' } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-24T21:03:01Z",
        content: "ok",
      }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-24T21:03:01Z",
        content: "ok",
      }),
      JSON.stringify({
        step_index: 4,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-24T21:03:01Z",
        content: "ok",
      }),
      JSON.stringify({
        step_index: 5,
        type: "CHECKPOINT",
        created_at: "2026-11-24T21:03:02Z",
        content: "# compact",
      }),
    ].join("\n");
    runtime.writeFileSync("/given/parity.jsonl", `${transcript}\n`);

    const snapshot = antigravityProvider.createSnapshot(
      {
        ...documentedPayload("antigravity"),
        transcript_path: "/given/parity.jsonl",
        subagents: [
          { name: "a1", role: "Await approval", status: "waiting" },
          { name: "a2", role: "Crashed", status: "failed" },
          { name: "a3", role: "Stopped", status: "stopped" },
          { name: "a4", role: "Canceled", status: "canceled" },
        ],
      },
      runtime.now(),
    );
    if (!snapshot) {
      throw new Error("expected Antigravity snapshot");
    }
    const context = collectorContext("antigravity", snapshot, runtime);

    expect(COLLECTORS.session.available(context)).toBe(true);
    expect(COLLECTORS.sessionMeta.available(context)).toBe(false);
    const [activity, session] = await Promise.all([
      COLLECTORS.activity.collect(context),
      COLLECTORS.session.collect(context),
    ]);
    expect(activity?.agents.map((a) => `${a.type}:${a.status}`)).toEqual([
      "a1:waiting",
      "a2:failed",
      "a3:killed",
      "a4:failed",
    ]);
    expect(activity?.todos).toEqual([{ content: "Verify parity", status: "in_progress" }]);
    expect(session?.skills).toEqual(["tdd"]);
    expect(session?.mcpServers).toEqual(["context7"]);
    expect(session?.compactions).toBe(1);
    expect(session?.tokens.cacheReadTokens).toBe(4800);
  });

  test("execution_mode, session_name, and token_speed never trigger an Antigravity transcript scan", async () => {
    const { ProviderRegistry } = await import("../../src/providers/registry");
    const transcriptPath = "/given/never-read.jsonl";
    const touched: Array<string> = [];
    const base = new MockPlatformRuntime();
    base.writeFileSync(transcriptPath, '{"step_index":1,"type":"CHECKPOINT"}\n');
    const runtime = Object.assign(
      Object.create(Object.getPrototypeOf(base)) as MockPlatformRuntime,
      base,
      {
        statSync: (p: string) => {
          if (p === transcriptPath) {
            touched.push(`stat:${p}`);
          }
          return base.statSync(p);
        },
        readFileRangeBytes: (p: string, start: number, length: number) => {
          if (p === transcriptPath) {
            touched.push(`read:${p}`);
          }
          return base.readFileRangeBytes(p, start, length);
        },
      },
    );
    const configToml = [
      "[agents.antigravity.layout]",
      'lines = [["model", "execution_mode", "session_name", "token_speed"]]',
    ].join("\n");
    base.writeFileSync("/mock/home/.config/agent-statusbar/config.toml", configToml);

    const payload = {
      ...documentedPayload("antigravity"),
      cycle_mode: undefined,
      conversation_title: undefined,
      transcript_path: transcriptPath,
    };
    const registry = new ProviderRegistry({ runtime });
    await registry.render({ agent: "antigravity", input: JSON.stringify(payload) });

    expect(touched).toEqual([]);
  });
});
