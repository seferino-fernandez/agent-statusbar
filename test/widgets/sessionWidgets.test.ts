import { describe, expect, test } from "bun:test";
import { parseColor } from "../../src/text/color";
import { defaultConfig } from "../../src/config/cascade";
import { SUBAGENT_STATUSES } from "../../src/text/format";
import { emptyActivity, emptySessionInfo } from "../../src/session/types";
import type { Activity, SessionInfo } from "../../src/session/types";
import type { HudSnapshot } from "../../src/providers/snapshot";
import { renderWidget, renderWidgetSpans } from "../../src/widgets/catalog";
import type { WidgetRenderContext } from "../../src/widgets/types";
import { spanStyles } from "../helpers/ansi";
import { makeWidgetCtx, withoutIcons } from "../helpers/widgetContext";

const now = new Date("2026-08-07T12:02:00.000Z");

type SessionWidgetFixture = Activity & SessionInfo;

function emptySessionFixture(): SessionWidgetFixture {
  return { ...emptyActivity(), ...emptySessionInfo() };
}

const populatedSessionInfo: SessionWidgetFixture = {
  tools: [
    {
      id: "running-old",
      name: "Glob",
      target: "src/**/*.ts",
      status: "running",
      startTime: new Date("2026-08-07T12:00:00.000Z"),
    },
    {
      id: "running-read",
      name: "Read",
      target: "/workspace/src/widgets/sessionWidgets.ts",
      status: "running",
      startTime: new Date("2026-08-07T12:00:30.000Z"),
    },
    {
      id: "running-bash",
      name: "Bash",
      target: "bun test",
      status: "running",
      startTime: new Date("2026-08-07T12:01:00.000Z"),
    },
    {
      id: "read-1",
      name: "Read",
      status: "completed",
      startTime: new Date("2026-08-07T11:59:00.000Z"),
      endTime: new Date("2026-08-07T11:59:01.000Z"),
    },
    {
      id: "read-2",
      name: "Read",
      status: "completed",
      startTime: new Date("2026-08-07T11:59:02.000Z"),
      endTime: new Date("2026-08-07T11:59:03.000Z"),
    },
    {
      id: "edit-1",
      name: "Edit",
      status: "error",
      startTime: new Date("2026-08-07T11:59:04.000Z"),
      endTime: new Date("2026-08-07T11:59:05.000Z"),
    },
  ],
  agents: [
    {
      id: "background",
      type: "Explore",
      model: "claude-sonnet-4-5-20250929",
      description: "Inspect the session transcript behavior",
      status: "running",
      startTime: new Date("2026-08-07T12:00:00.000Z"),
      background: true,
    },
    {
      id: "completed-old",
      type: "Plan",
      status: "completed",
      startTime: new Date("2026-08-07T11:58:00.000Z"),
      endTime: new Date("2026-08-07T11:58:30.000Z"),
    },
    {
      id: "completed-new",
      type: "general-purpose",
      model: "haiku",
      status: "completed",
      startTime: new Date("2026-08-07T12:00:00.000Z"),
      endTime: new Date("2026-08-07T12:01:15.000Z"),
    },
  ],
  todos: [
    { content: "Understand the reference behavior", status: "completed" },
    { content: "Implement the session activity widgets", status: "in_progress" },
    { content: "Run the full verification gate", status: "pending" },
  ],
  skills: ["research", "testing", "review", "docs", "release", "research"],
  mcpServers: ["github", "linear", "github"],
  mcpErrors: ["linear"],
  compactions: 1,
  tokens: {
    inputTokens: 2_000_000,
    outputTokens: 1_500_000,
    cacheCreationTokens: 500_000,
    cacheReadTokens: 100_000,
  },
  sessionName: "transcript-session",
};

function createContext(sessionInfo: SessionWidgetFixture | undefined): WidgetRenderContext {
  const config = withoutIcons(defaultConfig());
  config.color = false;
  const snapshot: HudSnapshot = {
    cwd: "/workspace",
  };

  return makeWidgetCtx({
    snapshot,
    config,
    readings: {
      gitBranch: "main",
      activity: sessionInfo,
      session: sessionInfo,
      sessionMeta: sessionInfo,
      workspace: { memoryFile: null, rulesCount: 2, mcpCount: 1, hooksCount: 1 },
    },
    now,
    cwd: "/workspace",
  });
}

const sessionWidgetTypes = ["tools", "agents", "todos", "skills", "mcp", "session_name"] as const;

describe("session activity widget registration", () => {
  test("returns empty from every session widget for empty session data", () => {
    const ctx = createContext(emptySessionFixture());
    for (const type of sessionWidgetTypes) {
      expect(renderWidget({ type }, ctx), type).toBe("");
    }
  });

  test("returns empty from every session widget when sessionInfo is undefined", () => {
    const ctx = createContext(undefined);
    for (const type of sessionWidgetTypes) {
      expect(renderWidget({ type }, ctx), type).toBe("");
    }
  });
});

const running = (count: number) =>
  ["a", "b", "c", "d"].slice(0, count).map((stem, index) => ({
    id: `running-${stem}`,
    name: "Read",
    target: `/x/${stem}.ts`,
    status: "running" as const,
    startTime: new Date(`2026-08-07T12:00:0${index}.000Z`),
  }));

const render = (tools: SessionWidgetFixture["tools"]) =>
  renderWidget({ type: "tools" }, createContext({ ...emptySessionFixture(), tools }));

const agent = (id: string, status: "running" | "completed") => ({
  id,
  type: "Explore",
  description: id,
  status,
  startTime: new Date("2026-08-07T12:00:00.000Z"),
  ...(status === "completed" ? { endTime: new Date("2026-08-07T12:01:00.000Z") } : {}),
});

const descriptions = (rendered: string) =>
  rendered === "" ? [] : rendered.split("\n").map((row) => row.split(": ")[1]?.split(" (")[0]);

function mcpContextWithGlyphs(
  mcpServers: Array<string>,
  mcpErrors: Array<string>,
): WidgetRenderContext {
  const ctx = createContext({ ...emptySessionFixture(), mcpServers, mcpErrors });
  ctx.config.theme.icons.mcps = "MCP ";
  return ctx;
}

const agentsCtx = (...agents: Array<ReturnType<typeof agent>>) =>
  createContext({ ...emptySessionFixture(), agents });

const fiveRunning = () =>
  agentsCtx(
    agent("Alpha", "running"),
    agent("Bravo", "running"),
    agent("Charlie", "running"),
    agent("Delta", "running"),
    agent("Echo", "running"),
  );

describe("session activity widget rendering", () => {
  test("applies the skills fixed colour through the widget base", () => {
    const ctx = createContext(populatedSessionInfo);
    ctx.config.color = true;

    expect(spanStyles(renderWidgetSpans({ type: "skills" }, ctx))[0]?.fg).toEqual(
      ctx.config.theme.counter_rules,
    );
    expect(spanStyles(renderWidgetSpans({ type: "skills", fg: "red" }, ctx))[0]?.fg).toEqual(
      parseColor("red"),
    );
  });

  test("shows the last two running tools and summarizes completed tools by count", () => {
    const rendered = renderWidget({ type: "tools" }, createContext(populatedSessionInfo));

    expect(rendered).toContain("Read: …/sessionWidgets.ts");
    expect(rendered).toContain("Bash: bun test");
    expect(rendered).not.toContain("Glob");
    expect(rendered).toContain("Read ×2");
    expect(rendered).toContain("Edit ×1");
  });

  test("caps a long activity name at 64 columns without splitting an emoji sequence", () => {
    const rendered = renderWidget(
      { type: "skills" },
      createContext({ ...emptySessionFixture(), skills: ["界".repeat(40), "🇯🇵".repeat(40)] }),
    );

    expect(rendered).toContain(`${"界".repeat(31)}…`);
    expect(rendered).not.toContain("界".repeat(32));
    expect(rendered).toContain(`${"🇯🇵".repeat(31)}…`);
    expect(rendered).not.toContain("🇯🇵".repeat(32));
  });

  test("uses the safe tool label for entries whose names sanitize to empty", () => {
    const rendered = renderWidget(
      { type: "tools" },
      createContext({
        ...emptySessionFixture(),
        tools: [
          {
            id: "legacy-unsafe",
            name: "\u0007\u202e",
            status: "completed",
            startTime: new Date("2026-08-07T12:00:00.000Z"),
            endTime: new Date("2026-08-07T12:00:01.000Z"),
          },
        ],
      }),
    );

    expect(rendered).toBe("tool ×1");
  });

  test("renders running, error, and completed tools as distinct ordered summaries", () => {
    const sessionInfo = {
      ...emptySessionFixture(),
      tools: [
        {
          id: "running",
          name: "Grep",
          status: "running" as const,
          startTime: new Date("2026-08-07T12:00:00.000Z"),
        },
        ...["Bash", "Bash", "Edit"].map((name, index) => ({
          id: `error-${index}`,
          name,
          status: "error" as const,
          startTime: new Date("2026-08-07T12:00:00.000Z"),
          endTime: new Date("2026-08-07T12:00:01.000Z"),
        })),
        ...["Read", "Write"].map((name, index) => ({
          id: `completed-${index}`,
          name,
          status: "completed" as const,
          startTime: new Date("2026-08-07T12:00:00.000Z"),
          endTime: new Date("2026-08-07T12:00:01.000Z"),
        })),
      ],
    };
    const noGlyphs = createContext(sessionInfo);
    const withIcons = createContext(sessionInfo);
    withIcons.config.theme.icons.tasks = "TASK ";

    expect(renderWidget({ type: "tools" }, noGlyphs)).toBe(
      "Grep │ Bash ×2 (error) │ Edit ×1 (error) │ Read ×1 │ Write ×1",
    );
    expect(renderWidget({ type: "tools" }, withIcons)).toBe(
      "TASK ◐ Grep │ ⚠ Bash ×2 │ ⚠ Edit ×1 │ ✓ Read ×1 │ ✓ Write ×1",
    );
    expect(renderWidget({ type: "tools", marker: "never" }, withIcons)).toBe(
      "TASK ◐ Grep │ ⚠ Bash ×2 │ ⚠ Edit ×1 │ Read ×1 │ Write ×1",
    );
    expect(renderWidget({ type: "tools", limit: 2 }, noGlyphs)).toBe(
      "Grep │ Bash ×2 (error) │ Edit ×1 (error) │ +2 more",
    );
  });

  test("coerces a fractional tool-summary limit before rendering and counting overflow", () => {
    const ctx = createContext({
      ...emptySessionFixture(),
      tools: [
        {
          id: "error",
          name: "Bash",
          status: "error",
          startTime: new Date("2026-08-07T12:00:00.000Z"),
          endTime: new Date("2026-08-07T12:00:01.000Z"),
        },
        ...["Read", "Write"].map((name, index) => ({
          id: `completed-${index}`,
          name,
          status: "completed" as const,
          startTime: new Date("2026-08-07T12:00:00.000Z"),
          endTime: new Date("2026-08-07T12:00:01.000Z"),
        })),
      ],
    });

    expect(renderWidget({ type: "tools", limit: 1.5 }, ctx)).toBe("Bash ×1 (error) │ +2 more");
  });

  test("marks completed entries only when something is still running to contrast them with", () => {
    const completedOnly = {
      ...emptySessionFixture(),
      tools: [
        {
          id: "done-1",
          name: "Bash",
          status: "completed" as const,
          startTime: new Date("2026-08-07T12:00:00.000Z"),
          endTime: new Date("2026-08-07T12:00:01.000Z"),
        },
      ],
      agents: [
        {
          id: "agent-done",
          type: "code-reviewer",
          status: "completed" as const,
          startTime: new Date("2026-08-07T12:00:00.000Z"),
          endTime: new Date("2026-08-07T12:00:01.000Z"),
        },
      ],
    };

    const settled = createContext(completedOnly);
    settled.config.theme.icons.tasks = "TASK ";
    settled.config.theme.icons.subagents = "AGENT ";
    expect(renderWidget({ type: "tools" }, settled)).toBe("TASK Bash ×1");
    expect(renderWidget({ type: "agents" }, settled)).toBe("AGENT code-reviewer (1s)");

    // Add one in-flight item and the tick becomes meaningful again on both lines.
    const mixed = createContext({
      ...completedOnly,
      tools: [
        ...completedOnly.tools,
        {
          id: "running-1",
          name: "Grep",
          status: "running" as const,
          startTime: new Date("2026-08-07T12:01:30.000Z"),
        },
      ],
      agents: [
        ...completedOnly.agents,
        {
          id: "agent-running",
          type: "Explore",
          status: "running" as const,
          startTime: new Date("2026-08-07T12:01:30.000Z"),
        },
      ],
    });
    mixed.config.theme.icons.tasks = "TASK ";
    mixed.config.theme.icons.subagents = "AGENT ";
    expect(renderWidget({ type: "tools" }, mixed)).toBe("TASK ◐ Grep │ ✓ Bash ×1");
    const { running, done } = SUBAGENT_STATUSES;
    expect(renderWidget({ type: "agents" }, mixed)).toBe(
      `AGENT ${running.glyph} Explore (30s)\nAGENT ${done.glyph} code-reviewer (1s)`,
    );

    // `marker` overrides the auto rule in both directions.
    expect(renderWidget({ type: "tools", marker: "always" }, settled)).toBe("TASK ✓ Bash ×1");
    expect(renderWidget({ type: "tools", marker: "never" }, mixed)).toBe("TASK ◐ Grep │ Bash ×1");
  });

  test("counts running tools hidden past the two shown in the overflow entry", () => {
    const finished = ["Edit", "Write", "Glob", "Grep", "Bash"].map((name, index) => ({
      id: `completed-${index}`,
      name,
      status: "completed" as const,
      startTime: new Date("2026-08-07T12:00:00.000Z"),
      endTime: new Date("2026-08-07T12:00:01.000Z"),
    }));

    expect(render(running(4))).toBe("Read: /x/c.ts │ Read: /x/d.ts │ +2 more");
    // One hidden running tool plus one summary past the default limit of four.
    expect(render([...running(3), ...finished])).toBe(
      "Read: /x/b.ts │ Read: /x/c.ts │ Edit ×1 │ Write ×1 │ Glob ×1 │ Grep ×1 │ +2 more",
    );
    expect(render(running(2))).toBe("Read: /x/a.ts │ Read: /x/b.ts");
    expect(render([...running(2), ...finished.slice(0, 4)])).toBe(
      "Read: /x/a.ts │ Read: /x/b.ts │ Edit ×1 │ Write ×1 │ Glob ×1 │ Grep ×1",
    );
  });

  test("limits completed tool summaries to four names and reports overflow", () => {
    const ctx = createContext({
      ...emptySessionFixture(),
      tools: ["Read", "Edit", "Write", "Glob", "Grep"].map((name, index) => ({
        id: `completed-${index}`,
        name,
        status: "completed",
        startTime: new Date("2026-08-07T12:00:00.000Z"),
        endTime: new Date("2026-08-07T12:00:01.000Z"),
      })),
    });
    const rendered = renderWidget({ type: "tools" }, ctx);

    expect(rendered).toContain("Read ×1");
    expect(rendered).toContain("Glob ×1");
    expect(rendered).not.toContain("Grep ×1");
    expect(rendered).toContain("+1 more");
  });

  test("shows running background agents with compact model and live duration", () => {
    const ctx = createContext(populatedSessionInfo);
    ctx.config.theme.icons.subagents = "AGENT ";
    const rendered = renderWidget({ type: "agents" }, ctx);

    expect(rendered).toContain("Explore [Sonnet 4.5]");
    expect(rendered).toContain("Inspect the session transcript behavior");
    expect(rendered).toContain("(2m)");
    expect(rendered).toContain("general-purpose [haiku] (1m 15s)");

    // One row per agent, each carrying the category icon so a row stands alone when the
    // layout wraps or degrades it.
    const rows = rendered.split("\n");
    expect(rows).toHaveLength(3);
    expect(rendered.match(/AGENT /g)).toHaveLength(3);

    // `style: "inline"` restores the single-row join for anyone who prefers the columns.
    const inline = renderWidget({ type: "agents", style: "inline" }, ctx);
    expect(inline).not.toContain("\n");
    expect(inline).toContain(" │ ");
    expect(inline.match(/AGENT /g)).toHaveLength(1);
  });

  describe("agents limit", () => {
    test("fills the default limit with running agents before finished ones", () => {
      const ctx = agentsCtx(
        agent("Alpha", "running"),
        agent("Bravo", "running"),
        agent("Charlie", "running"),
        agent("Delta", "completed"),
        agent("Echo", "completed"),
      );
      const rows = renderWidget({ type: "agents" }, ctx).split("\n");

      expect(descriptions(rows.slice(0, -1).join("\n"))).toEqual(["Alpha", "Bravo", "Charlie"]);
      expect(rows.at(-1)).toBe("+2 more");
    });

    test("gives the spare default slots to the most recent finished agents", () => {
      const ctx = agentsCtx(
        agent("Alpha", "completed"),
        agent("Bravo", "running"),
        agent("Charlie", "completed"),
        agent("Delta", "completed"),
      );

      expect(descriptions(renderWidget({ type: "agents" }, ctx))).toEqual([
        "Bravo",
        "Charlie",
        "Delta",
      ]);
    });

    test("shows a running agent, not a finished one, at limit 1", () => {
      const ctx = agentsCtx(
        agent("Alpha", "running"),
        agent("Bravo", "running"),
        agent("Charlie", "completed"),
      );

      const rows = renderWidget({ type: "agents", limit: 1 }, ctx).split("\n");

      expect(descriptions(rows.slice(0, -1).join("\n"))).toEqual(["Alpha"]);
      expect(rows.at(-1)).toBe("+2 more");
    });

    test("ends the stacked list with a row counting the agents the limit cuts", () => {
      const rows = renderWidget({ type: "agents" }, fiveRunning()).split("\n");

      expect(rows).toHaveLength(4);
      expect(descriptions(rows.slice(0, 3).join("\n"))).toEqual(["Alpha", "Bravo", "Charlie"]);
      expect(rows[3]).toBe("+2 more");
      expect(rows.some((row) => row.includes("Delta") || row.includes("Echo"))).toBe(false);

      // The entry row carries the category glyph like every agent row, so it stands alone too.
      const iconCtx = fiveRunning();
      iconCtx.config.theme.icons.subagents = "AGENT ";
      expect(renderWidget({ type: "agents" }, iconCtx).split("\n")[3]).toBe("AGENT +2 more");
    });

    test("ends the inline list with the count after the last agent", () => {
      const rendered = renderWidget({ type: "agents", style: "inline" }, fiveRunning());

      expect(rendered).not.toContain("\n");
      expect(rendered).toMatch(/Alpha.* │ .*Bravo.* │ .*Charlie.* │ \+2 more$/);
      expect(rendered).not.toContain("Delta");
      expect(rendered).not.toContain("Echo");
    });

    test("adds no count when every candidate fits the limit", () => {
      const exact = agentsCtx(
        agent("Alpha", "running"),
        agent("Bravo", "running"),
        agent("Charlie", "completed"),
      );

      expect(renderWidget({ type: "agents" }, exact)).not.toContain("more");
      expect(renderWidget({ type: "agents", style: "inline" }, exact)).not.toContain("more");
    });

    test("does not count a finished agent the recent-finished cap drops", () => {
      const ctx = agentsCtx(
        agent("Alpha", "running"),
        agent("Bravo", "completed"),
        agent("Charlie", "completed"),
        agent("Delta", "completed"),
      );
      const rendered = renderWidget({ type: "agents" }, ctx);

      expect(descriptions(rendered)).toEqual(["Alpha", "Charlie", "Delta"]);
      expect(rendered).not.toContain("more");
    });

    test("renders nothing at limit 0 even when the limit cuts every agent", () => {
      expect(renderWidget({ type: "agents", limit: 0 }, fiveRunning())).toBe("");
    });
  });

  test("shows todo progress and the current item", () => {
    const rendered = renderWidget({ type: "todos" }, createContext(populatedSessionInfo));

    expect(rendered).toBe("Implement the session activity widgets (1/3)");
  });

  test("shows all-complete todo progress and hides pending-only lists", () => {
    const completed = createContext({
      ...emptySessionFixture(),
      todos: [
        { content: "one", status: "completed" },
        { content: "two", status: "completed" },
      ],
    });
    const pending = createContext({
      ...emptySessionFixture(),
      todos: [{ content: "one", status: "pending" }],
    });

    expect(renderWidget({ type: "todos" }, completed)).toBe("All todos complete (2/2)");
    expect(renderWidget({ type: "todos" }, pending)).toBe("");
  });

  test("lists distinct skills with the reference overflow summary", () => {
    const rendered = renderWidget({ type: "skills" }, createContext(populatedSessionInfo));

    expect(rendered).toBe("Skills (5): research, testing, review, docs, +1 more");
  });

  test("lists distinct MCP servers and marks the errored server", () => {
    const rendered = renderWidget({ type: "mcp" }, createContext(populatedSessionInfo));

    expect(rendered).toBe("MCPs (2): linear (error), github");
  });

  test("drops the success mark and names the errored server first when one fails", () => {
    const ctx = mcpContextWithGlyphs(["github", "linear"], ["linear"]);

    expect(renderWidget({ type: "mcp" }, ctx)).toBe("MCP MCPs (2): ⚠ linear, github");
  });

  test("keeps an errored server past the name cap in the printed names", () => {
    const ctx = mcpContextWithGlyphs(["asrv", "bsrv", "csrv", "dsrv", "esrv"], ["esrv"]);

    expect(renderWidget({ type: "mcp" }, ctx)).toBe(
      "MCP MCPs (5): ⚠ esrv, asrv, bsrv, csrv, +1 more",
    );
  });

  test("keeps the success mark and the original order when no server fails", () => {
    const ctx = mcpContextWithGlyphs(["github", "linear"], []);

    expect(renderWidget({ type: "mcp" }, ctx)).toBe("MCP ✓ MCPs (2): github, linear");
  });

  test("uses snapshot sessionName before the transcript fallback", () => {
    const ctx = createContext(populatedSessionInfo);
    (ctx.snapshot as { sessionName?: string }).sessionName = "stdin-session";

    expect(renderWidget({ type: "session_name" }, ctx)).toBe("stdin-session");
    delete (ctx.snapshot as { sessionName?: string }).sessionName;
    expect(renderWidget({ type: "session_name" }, ctx)).toBe("transcript-session");
  });

  test("keeps a session name after a lone ESC that a removed sequence leaves before a bracket", () => {
    const ctx = createContext(populatedSessionInfo);
    (ctx.snapshot as { sessionName?: string }).sessionName = "\x1b\x1b[1m[draft] plan";

    expect(renderWidget({ type: "session_name" }, ctx)).toBe("[draft] plan");
  });
});
