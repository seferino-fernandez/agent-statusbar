/**
 * The mod's hooks under `claude plugin test`. The test's own hooks sit beneath the mod and stand in
 * for the engine: `agent.list` answers the agents, `process.run` is the agent-statusbar binary and keeps
 * every run it was asked for, and the test's `AgentRow` drawing keeps every `body` that reached it.
 */
import type { AgentInfo, Args, On, RenderPropsOf } from "claude-code";
import { describe, expect, mock, test } from "claude-code/testing";
import type { Engine } from "claude-code/testing";

const NOW = Date.parse("2026-11-22T12:00:00.000Z");

/**
 * One agent as `$.agent.list()` gives it; the `AgentRow` props carry the same fields. It has
 * finished unless a test says otherwise, so the poll a running agent starts stays out of the way.
 */
function agent(id: string, overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    id,
    description: "Review the change",
    type: "Explore",
    status: "completed",
    name: `agent-${id}`,
    kind: "local_agent",
    taskStatus: "completed",
    label: "Reading files",
    startTime: NOW - 30_000,
    cwd: "/work/project",
    model: "claude-opus-5-5",
    effort: "high",
    contextWindowSize: 200_000,
    tokenCount: 50_000,
    tokenSamples: [50_000],
    hasRow: true,
    ...overrides,
  };
}

function rowProps(info: AgentInfo, columns: number | undefined): RenderPropsOf["AgentRow"] {
  return { ...info, rowIds: [info.id], columns, isHidden: false };
}

/** A running agent, whose token counts and elapsed time keep moving. */
function running(id: string, overrides: Partial<AgentInfo> = {}): AgentInfo {
  return agent(id, { status: "running", taskStatus: "running", ...overrides });
}

/** One task of a batch as the binary reads it: the fields these tests look at. */
type BatchTask = { id: string; columns: number; tokenCount: number };

/** The batch a run of the binary was sent on its standard input; a run always has a task. */
type Batch = { columns: number; tasks: [BatchTask, ...Array<BatchTask>] };

function batchOf(run: Args<"process.run"> | undefined): Batch {
  return JSON.parse(run?.init?.stdin ?? "");
}

interface WorldState {
  agents: [AgentInfo, ...Array<AgentInfo>];
  exitCode: number;
  answer: (() => Promise<void>) | null;
  silent: Set<string>;
}

/**
 * The engine beneath the mod. Its binary prints one row per task, naming the task's id and width,
 * except for the ids in `state.silent`, which it prints nothing for. With `draws`, the test also
 * draws `AgentRow` itself, keeping each `body` the mod passed down.
 */
function world(
  on: On,
  agents: [AgentInfo, ...Array<AgentInfo>],
  { draws = true }: { draws?: boolean } = {},
) {
  const runs: Array<Args<"process.run">> = [];
  const bodies = new Map<string, string | undefined>();
  const drawsByAgent = new Map<string, number>();
  const state: WorldState = { agents, exitCode: 0, answer: null, silent: new Set() };
  on("session.start", (_$, e) => ({ cwd: e.cwd }));
  on("agent.list", () => ({ value: state.agents }));
  on("process.run", async (_$, e) => {
    runs.push(e);
    if (state.answer) {
      await state.answer();
    }
    const tasks = batchOf(e).tasks;
    const stdout = tasks
      .filter((task) => !state.silent.has(task.id))
      .map((task) => JSON.stringify({ id: task.id, content: `row ${task.id} at ${task.columns}` }))
      .join("\n");
    return {
      value: {
        exitCode: state.exitCode,
        stdout,
        stderr: "",
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    };
  });
  if (draws) {
    on("ui.render", { component: "AgentRow" }, async ($, e) => {
      drawsByAgent.set(e.requestId, (drawsByAgent.get(e.requestId) ?? 0) + 1);
      bodies.set(e.requestId, e.props.body);
      const { Text } = await $.ui.resolve(e);
      return Text({ children: e.props.body ?? "Claude's own row" });
    });
  }
  return { runs, bodies, drawsByAgent, state };
}

async function start($: Engine): Promise<void> {
  await $.session.start({ cwd: "/work/project", surface: "terminal", isInteractive: true });
}

function mountRow($: Engine, info: AgentInfo, columns: number | undefined) {
  return $.ui.mount({
    plugin: "agent-statusbar",
    surface: "terminal",
    component: "AgentRow",
    requestId: info.id,
    props: rowProps(info, columns),
  });
}

describe("agent-statusbar AgentRow mod", () => {
  test("a row with nothing cached is Claude's own, and drawing it runs nothing", async ($, on) => {
    mock.clock(on, { now: NOW });
    const { runs } = world(on, [agent("a1")], { draws: false });
    await start($);

    const ui = await mountRow($, agent("a1"), 100);

    expect(await ui.keepsBeneath()).toBe(true);
    expect(runs).toHaveLength(0);
  });

  test("one change runs the binary once for every row, each at its own width", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const agents: [AgentInfo, AgentInfo, AgentInfo] = [
      agent("a1"),
      agent("a2", { parentId: "a1" }),
      agent("a3"),
    ];
    const { runs, bodies } = world(on, agents);
    await start($);

    const top = await mountRow($, agents[0], 100);
    const nested = await mountRow($, agents[1], 96);
    const other = await mountRow($, agents[2], 100);
    expect(runs).toHaveLength(0);
    expect(bodies.get("a1")).toBeUndefined();

    await clock.advance(150);

    expect(runs).toHaveLength(1);
    expect(runs[0]?.argv).toEqual(["agent-statusbar", "agent-panel", "claude"]);
    const batch = batchOf(runs[0]);
    expect(batch.columns).toBe(100);
    expect(batch.tasks.map((task) => [task.id, task.columns])).toEqual([
      ["a1", 100],
      ["a2", 96],
      ["a3", 100],
    ]);
    expect(bodies.get("a1")).toBe("row a1 at 100");
    expect(bodies.get("a2")).toBe("row a2 at 96");
    expect(bodies.get("a3")).toBe("row a3 at 100");

    // Drawn again with nothing changed, every row answers from the cache.
    await top.redraw();
    await nested.redraw();
    await other.redraw();
    await clock.advance(5000);
    expect(runs).toHaveLength(1);
  });

  test("sends each agent as Claude Code's runner sent a task", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const info = agent("a1");
    const { runs } = world(on, [info]);
    await start($);

    await mountRow($, info, 120);
    await clock.advance(150);

    expect(batchOf(runs[0]).tasks[0]).toEqual({
      id: "a1",
      name: "agent-a1",
      type: "local_agent",
      agentType: "Explore",
      status: "completed",
      description: "Review the change",
      label: "Reading files",
      startTime: NOW - 30_000,
      model: "claude-opus-5-5",
      effort: "high",
      contextWindowSize: 200_000,
      tokenCount: 50_000,
      cwd: "/work/project",
      columns: 120,
    });
  });

  test("changes while a refresh waits fold into it", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const agents: [AgentInfo, AgentInfo] = [agent("a1"), agent("a2")];
    const { runs, bodies, state } = world(on, agents);
    await start($);

    const first = await mountRow($, agents[0], 100);
    await mountRow($, agents[1], 100);
    await first.redraw(rowProps(agent("a1", { label: "Running tests" }), 100));
    await clock.advance(150);
    expect(runs).toHaveLength(1);

    await clock.advance(1000);
    state.agents = [agent("a1", { label: "Writing the fix" }), agents[1]];
    await first.redraw(rowProps(state.agents[0], 100));
    await first.redraw(rowProps(state.agents[0], 90));
    // The stale row stands until the refresh lands.
    expect(bodies.get("a1")).toBe("row a1 at 100");
    await clock.advance(150);

    expect(runs).toHaveLength(2);
    expect(bodies.get("a1")).toBe("row a1 at 90");
  });

  test("changes while the binary runs fold into one run after it", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const agents: [AgentInfo, AgentInfo] = [agent("a1"), agent("a2")];
    const { runs, bodies, state } = world(on, agents);
    await start($);
    state.answer = () => clock.sleep(1000);

    const first = await mountRow($, agents[0], 100);
    const second = await mountRow($, agents[1], 100);
    await clock.advance(150);
    expect(runs).toHaveLength(1);

    await first.redraw(rowProps(agents[0], 80));
    await second.redraw(rowProps(agents[1], 80));
    await clock.advance(1000);
    expect(bodies.get("a1")).toBe("row a1 at 100");
    expect(runs).toHaveLength(1);

    // The queued refresh starts as the first lands, after its own 150 ms.
    await clock.advance(149);
    expect(runs).toHaveLength(1);
    await clock.advance(1);
    expect(runs).toHaveLength(2);
    await clock.advance(1000);
    expect(bodies.get("a1")).toBe("row a1 at 80");
    expect(bodies.get("a2")).toBe("row a2 at 80");
    await clock.advance(5000);
    expect(runs).toHaveLength(2);
  });

  test("an unchanged redraw during the first mount's run adds no run", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const { runs, bodies, state } = world(on, [agent("a1")]);
    await start($);
    state.answer = () => clock.sleep(1000);

    const row = await mountRow($, agent("a1"), 100);
    await clock.advance(150);
    expect(runs).toHaveLength(1);

    // Claude Code draws the row again, unchanged, while the binary runs.
    await clock.advance(10);
    await row.redraw();
    await clock.advance(990);
    expect(bodies.get("a1")).toBe("row a1 at 100");
    await clock.advance(10_000);

    expect(runs).toHaveLength(1);
  });

  test("an unchanged redraw during a change's run adds no run", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const { runs, bodies, state } = world(on, [agent("a1")]);
    await start($);

    const row = await mountRow($, agent("a1"), 100);
    await clock.advance(150);
    expect(runs).toHaveLength(1);

    state.answer = () => clock.sleep(1000);
    state.agents = [agent("a1", { label: "Writing the fix" })];
    await row.redraw(rowProps(state.agents[0], 100));
    await clock.advance(150);
    expect(runs).toHaveLength(2);

    // Drawn again with the same changed props while that change's run is still going.
    await clock.advance(10);
    await row.redraw(rowProps(state.agents[0], 100));
    await clock.advance(990);
    expect(bodies.get("a1")).toBe("row a1 at 100");
    await clock.advance(10_000);

    expect(runs).toHaveLength(2);
  });

  test("10 s with nothing changing and no running agent runs the binary once", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const { runs, bodies } = world(on, [agent("a1")]);
    await start($);

    const row = await mountRow($, agent("a1"), 100);
    for (let elapsed = 0; elapsed < 10_000; elapsed += 500) {
      await clock.advance(500);
      await row.redraw();
    }

    expect(runs).toHaveLength(1);
    expect(bodies.get("a1")).toBe("row a1 at 100");
  });

  test("a running agent's token counts move at the 5 s poll, not on every redraw", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const { runs, bodies, state } = world(on, [running("a1")]);
    await start($);

    // Claude Code re-reads the token fields on `$.ui.invalidate`: while an agent streams, every
    // drawing sees a token count newer than the batch the last run drew.
    let tokens = 50_000;
    const row = await mountRow($, running("a1", { tokenCount: tokens }), 100);
    for (let elapsed = 0; elapsed < 10_000; elapsed += 50) {
      await clock.advance(50);
      tokens += 100;
      state.agents = [running("a1", { tokenCount: tokens })];
      await row.redraw(rowProps(state.agents[0], 100));
    }

    // One run at 150 ms, then the poll's, 5 s after it landed and 150 ms more: 5300.
    expect(runs).toHaveLength(2);
    expect(batchOf(runs[1]).tasks[0].tokenCount).toBeGreaterThan(50_000);
    await clock.advance(450);
    expect(runs).toHaveLength(3);
    expect(bodies.get("a1")).toBe("row a1 at 100");

    // Once the agent finishes, that change runs the binary once more and the poll stops.
    state.agents = [agent("a1", { tokenCount: tokens })];
    await row.redraw(rowProps(state.agents[0], 100));
    await clock.advance(150);
    expect(runs).toHaveLength(4);
    await clock.advance(10_000);
    expect(runs).toHaveLength(4);
  });

  test("a requested agent the binary prints no row for keeps Claude's row and runs nothing more while nothing changes", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const agents: [AgentInfo, AgentInfo] = [agent("a1"), agent("a2")];
    const { runs, bodies, state } = world(on, agents);
    await start($);
    state.silent.add("a1");

    const first = await mountRow($, agents[0], 100);
    const second = await mountRow($, agents[1], 100);
    for (let elapsed = 0; elapsed < 10_000; elapsed += 500) {
      await clock.advance(500);
      await first.redraw();
      await second.redraw();
    }
    expect(runs).toHaveLength(1);
    expect(bodies.get("a1")).toBeUndefined();
    expect(bodies.get("a2")).toBe("row a2 at 100");

    // A change to the row asks again.
    state.silent.clear();
    await first.redraw(rowProps(agent("a1", { label: "Writing the fix" }), 100));
    await clock.advance(150);
    expect(runs).toHaveLength(2);
    expect(bodies.get("a1")).toBe("row a1 at 100");
  });

  test("a row without a width is left to Claude, and runs nothing", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const { runs, bodies } = world(on, [agent("a1")]);
    await start($);

    await mountRow($, agent("a1"), undefined);
    await clock.advance(1000);

    expect(runs).toHaveLength(0);
    expect(bodies.get("a1")).toBeUndefined();
  });

  test("a failed run leaves every row to Claude and backs off", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const { runs, bodies, state } = world(on, [running("a1")]);
    await start($);

    const row = await mountRow($, running("a1"), 100);
    await clock.advance(150);
    expect(bodies.get("a1")).toBe("row a1 at 100");

    await clock.advance(1000);
    state.exitCode = 1;
    state.agents = [running("a1", { label: "Running tests" })];
    await row.redraw(rowProps(state.agents[0], 100));
    await clock.advance(150);
    expect(runs).toHaveLength(2);
    expect(bodies.get("a1")).toBeUndefined();

    // The next try waits 10 s, not the 150 ms a healthy refresh waits, and the running agent's poll
    // does not cut that short.
    state.exitCode = 0;
    await row.redraw();
    await clock.advance(9000);
    expect(runs).toHaveLength(2);
    await clock.advance(1000);
    expect(runs).toHaveLength(3);
    expect(bodies.get("a1")).toBe("row a1 at 100");
  });

  test("before the session starts, no row is drawn and nothing runs", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const { runs, bodies } = world(on, [agent("a1")]);

    await mountRow($, agent("a1"), 100);
    await clock.advance(1000);

    expect(runs).toHaveLength(0);
    expect(bodies.get("a1")).toBeUndefined();
  });

  test("agents absent from agent.list are pruned so later batches do not carry them", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const agents: [AgentInfo, AgentInfo] = [agent("a1"), agent("a2")];
    const { runs, state } = world(on, agents);
    await start($);

    const first = await mountRow($, agents[0], 100);
    const second = await mountRow($, agents[1], 100);
    await clock.advance(150);
    expect(batchOf(runs[0]).tasks.map((task) => task.id)).toEqual(["a1", "a2"]);

    // `a1` unmounts and leaves the engine's list; a refresh triggered by `a2` prunes `a1` from `seen`.
    await first.unmount();
    state.agents = [agent("a2", { label: "Step 2" })];
    await second.redraw(rowProps(state.agents[0], 100));
    await clock.advance(150);
    expect(runs).toHaveLength(2);
    expect(batchOf(runs[1]).tasks.map((task) => task.id)).toEqual(["a2"]);

    // Even if an agent with the same id appears in `agent.list` later without being mounted,
    // the pruned `seen` entry does not resurrect it in a batch for `a2`.
    const step3 = agent("a2", { label: "Step 3" });
    state.agents = [agent("a1"), step3];
    await second.redraw(rowProps(step3, 100));
    await clock.advance(150);
    expect(runs).toHaveLength(3);
    expect(batchOf(runs[2]).tasks.map((task) => task.id)).toEqual(["a2"]);
  });

  test("a new session.start clears cached rows and failure backoff from the previous session", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const { runs, bodies, state } = world(on, [agent("a1")]);
    await start($);

    const row = await mountRow($, agent("a1"), 100);
    await clock.advance(150);
    expect(bodies.get("a1")).toBe("row a1 at 100");

    // Trigger a failure so backoff is active (10 s) before starting a fresh session.
    state.exitCode = 1;
    state.agents = [agent("a1", { label: "Failed" })];
    await row.redraw(rowProps(state.agents[0], 100));
    await clock.advance(150);
    expect(runs).toHaveLength(2);

    // Start a fresh session: healthy binary must run after 150 ms, not wait 10 s backoff.
    await row.unmount();
    state.exitCode = 0;
    await start($);
    await mountRow($, state.agents[0], 100);
    expect(bodies.get("a1")).toBeUndefined();
    await clock.advance(150);
    expect(runs).toHaveLength(3);
    expect(bodies.get("a1")).toBe("row a1 at 100");
  });

  test("a first refresh that fails is tried again after the backoff", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const { runs, bodies, state } = world(on, [agent("a1")]);
    state.exitCode = 1;
    await start($);

    await mountRow($, agent("a1"), 100);
    await clock.advance(150);
    expect(runs).toHaveLength(1);
    expect(bodies.get("a1")).toBeUndefined();

    state.exitCode = 0;
    await clock.advance(9000);
    expect(runs).toHaveLength(1);
    await clock.advance(1000);
    expect(runs).toHaveLength(2);
    expect(bodies.get("a1")).toBe("row a1 at 100");
  });

  test("a mounted row the agent list omits asks for one refresh, not one on every redraw", async ($, on) => {
    const clock = mock.clock(on, { now: NOW });
    const { runs } = world(on, [agent("a1")]);
    await start($);

    await mountRow($, agent("a1"), 100);
    const unlisted = await mountRow($, agent("a2"), 100);
    await clock.advance(150);
    expect(runs).toHaveLength(1);

    for (let redraw = 0; redraw < 3; redraw++) {
      await unlisted.redraw();
      await clock.advance(150);
    }
    expect(runs).toHaveLength(1);
  });
});
