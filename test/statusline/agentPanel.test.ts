import { describe, expect, test } from "bun:test";
import type { AsymmetricMatcher } from "bun:test";
import { PassThrough } from "node:stream";
import { ConfigEngine } from "../../src/config/engine";
import { defaultConfig } from "../../src/config/cascade";
import type { Config, WidgetDescriptor } from "../../src/config/types";
import type { PresentationDiagnosticCode } from "../../src/config/presentationPrimitives";
import { parseColor, sameColor } from "../../src/text/color";
import { runCli } from "../../src/commands";
import { AgentPanelCommand } from "../../src/commands/agentPanel";
import type { BoundedStdinResult } from "../../src/platform/boundedStdin";
import { validateDocument, tomlSource } from "../helpers/config";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { serialize, withBase } from "../../src/text/styled";
import { renderAgentPanelRows } from "../../src/statusline/agentPanel";
import { TASK_VOCABULARY } from "../../src/widgets/taskWidgets";
import type { TaskRenderContext } from "../../src/widgets/taskWidgets";
import { paint, sgrOf, spanStyles } from "../helpers/ansi";
import { withoutIcons } from "../helpers/widgetContext";

/** One row the agent panel prints, read back from its JSON line. */
type PanelRow = { id: string; content: string };

function panelRow(line: string): PanelRow {
  const row: PanelRow = JSON.parse(line);
  return row;
}

const RED = parseColor("red");

const now = new Date("2026-08-12T12:00:30.000Z");

function payload(columns = 140) {
  return JSON.stringify({
    columns,
    tasks: [
      {
        id: "task-1",
        name: "reviewer",
        type: "code-review",
        status: "running",
        description: "Review the implementation",
        label: "Review",
        startTime: "2026-08-12T12:00:00.000Z",
        model: "anthropic/claude-opus-5",
        effort: "high",
        contextWindowSize: 200_000,
        tokenCount: 50_000,
        cwd: "/work/project",
      },
    ],
  });
}

function plainConfig() {
  const config = withoutIcons(defaultConfig());
  config.color = false;
  return config;
}

function taskContext(config: Config): TaskRenderContext {
  return {
    task: JSON.parse(payload()).tasks[0],
    config,
    now,
  };
}

const render = (model: string, format?: string) => {
  const context = taskContext(plainConfig());
  const task = { ...context.task, model };
  const cell = TASK_VOCABULARY.render({ type: "model", format }, { ...context, task });
  return serialize(cell.text, false);
};

describe("Claude agent-panel protocol", () => {
  test("emits one NDJSON override per valid task with the operational default row", () => {
    const output = renderAgentPanelRows(payload(), plainConfig(), now);
    const row = JSON.parse(output);

    expect(row.id).toBe("task-1");
    expect(row.content).toContain("running");
    expect(row.content).toContain("Review");
    expect(row.content).toContain("Opus 5");
    expect(row.content).toContain("high effort");
    expect(row.content).toContain("25%");
    expect(row.content).toEndWith("30s");
  });

  test("selects complete width breakpoints instead of partially patching rows", () => {
    const narrow = JSON.parse(renderAgentPanelRows(payload(60), plainConfig(), now)).content;
    const medium = JSON.parse(renderAgentPanelRows(payload(90), plainConfig(), now)).content;

    expect(narrow).toContain("Review");
    expect(narrow).toContain("25%");
    expect(narrow).not.toContain("Opus 5");
    expect(narrow).not.toContain("30s");
    expect(medium).toContain("Opus 5");
    expect(medium).toContain("30s");
    expect(medium).not.toContain("high effort");
  });

  test("draws each task at its own columns, the batch's standing for a task without them", () => {
    const task = JSON.parse(payload()).tasks[0];
    const input = JSON.stringify({
      columns: 90,
      tasks: [
        { ...task, id: "narrow", columns: 60 },
        { ...task, id: "wide", columns: 140 },
        { ...task, id: "batch" },
        { ...task, id: "invalid", columns: 75.5 },
      ],
    });
    const rows = new Map(
      renderAgentPanelRows(input, plainConfig(), now)
        .split("\n")
        .map((line) => panelRow(line))
        .map(({ id, content }) => [id, content]),
    );
    const at = (columns: number) =>
      panelRow(renderAgentPanelRows(payload(columns), plainConfig(), now)).content;

    // One batch, two widths: the 60-column row drops the model and the elapsed time that the
    // 140-column row draws, beside the effort only the 120-column breakpoint authors.
    expect(rows.get("narrow")).toBe(at(60));
    expect(rows.get("wide")).toBe(at(140));
    expect(rows.get("narrow")).not.toContain("Opus 5");
    expect(rows.get("wide")).toContain("high effort");
    expect(rows.get("batch")).toBe(at(90));
    expect(rows.get("invalid")).toBe(at(90));
  });

  test("handles numeric effort, epoch-second start times, and unknown statuses", () => {
    const input = JSON.stringify({
      columns: 140,
      tasks: [
        {
          id: "task-2",
          name: "worker",
          status: "paused-new-state",
          startTime: now.getTime() / 1000 - 90,
          effort: 12_000,
          tokenCount: 10,
          contextWindowSize: 100,
        },
      ],
    });
    const content = JSON.parse(renderAgentPanelRows(input, plainConfig(), now)).content;

    expect(content).toContain("paused-new-state");
    expect(content).toContain("12k effort");
    expect(content).toContain("1m 30s");
  });

  test("honors per-status icon overrides and sanitizes explicit separator text", () => {
    const config = defaultConfig();
    config.color = false;
    config.agentPanel = {
      line: [
        { type: "status", icon: false },
        { type: "separator", text: `${String.fromCharCode(27)}[31m=>` },
        { type: "identity" },
      ],
    };
    const content = JSON.parse(renderAgentPanelRows(payload(), config, now)).content;

    expect(content).toContain("running");
    expect(content).toContain("=>");
    expect(content).not.toContain(String.fromCharCode(27));
  });

  test("spells the model through Format's short name, and prints the raw id under `full`", () => {
    expect(render("claude-opus-4-6")).toBe("Opus 4.6");
    expect(render("claude-opus-4-6[1m]")).toBe("Opus 4.6");
    expect(render("vendor/claude-opus-5-20261001")).toBe("Opus 5");
    expect(render("vendor/claude-opus-5-20261001", "full")).toBe("vendor/claude-opus-5-20261001");
  });

  test("prints the working directory's last segment, and the whole path under `full`", () => {
    const context = taskContext(plainConfig());
    const render = (format?: string) =>
      serialize(TASK_VOCABULARY.render({ type: "cwd", format }, context).text, false);

    expect(render()).toBe("project");
    expect(render("full")).toBe("/work/project");
  });

  // `path.basename("/")` is empty, so a task started from the root drew an empty
  // cell where the `cwd` widget draws `/`.
  test("names the filesystem root as / in the working directory cell", () => {
    const context = taskContext(plainConfig());
    const render = (cwd: string, format?: string) =>
      serialize(
        TASK_VOCABULARY.render(
          { type: "cwd", format },
          { ...context, task: { ...context.task, cwd } },
        ).text,
        false,
      );

    expect(render("/")).toBe("/");
    expect(render("/", "full")).toBe("/");
    expect(render("/Users/dev/my-project")).toBe("my-project");
  });

  test("prints a task's token count in Format's short spelling, and nothing without one", () => {
    const context = taskContext(plainConfig());
    const render = (task: TaskRenderContext["task"]) =>
      serialize(TASK_VOCABULARY.render({ type: "tokens" }, { ...context, task }).text, false);

    expect(render(context.task)).toBe("50k");
    expect(render({ id: "t" })).toBe("");
  });

  test("draws a context bar's percentage in the progress colour of its tier", () => {
    const config = defaultConfig();
    config.color = true;
    const suffix = (tokenCount: number) => {
      const context = taskContext(config);
      const cell = TASK_VOCABULARY.render(
        { type: "context", style: "bar" },
        { ...context, task: { ...context.task, tokenCount } },
      );
      const last = cell.text.slice(-1);
      return { text: serialize(last, false), fg: spanStyles(last)[0]?.fg };
    };

    expect(suffix(100_000)).toEqual({ text: " 50%", fg: config.theme.progress_medium });
    expect(suffix(180_000)).toEqual({ text: " 90%", fg: config.theme.progress_high });
  });

  // The tier is the printed percentage's, so 89.5 colours as the 90 it prints.
  test.each([
    [179_000, " 90%", "progress_high"],
    [149_200, " 75%", "progress_medium_high"],
  ] as const)(
    "colours a context of %p tokens, printed as %p, in %p for both bar and percentage",
    (tokenCount, printed, slot) => {
      const config = defaultConfig();
      config.color = true;
      const context = taskContext(config);
      const cell = TASK_VOCABULARY.render(
        { type: "context", style: "bar" },
        { ...context, task: { ...context.task, tokenCount } },
      );
      const bar = cell.text.slice(0, 1);
      const suffix = cell.text.slice(-1);

      expect(context.task.contextWindowSize).toBe(200_000);
      expect(serialize(suffix, false)).toBe(printed);
      expect(spanStyles(suffix)[0]?.fg).toEqual(config.theme[slot]);
      expect(spanStyles(bar)[0]?.fg).toEqual(config.theme[slot]);
    },
  );

  test("draws a killed task in its own glyph and the muted tone, apart from a failed one", () => {
    const config = defaultConfig();
    config.color = true;
    const render = (status: string, icon?: boolean) => {
      const context = taskContext(config);
      const cell = TASK_VOCABULARY.render(
        { type: "status", icon },
        { ...context, task: { ...context.task, status } },
      );
      return { text: serialize(cell.text, false), fg: spanStyles(cell.text)[0]?.fg };
    };

    const killed = render("killed");
    const failed = render("failed");
    expect(killed).toEqual({ text: "■", fg: config.theme.muted });
    expect(failed).toEqual({ text: "⚠", fg: config.palette.danger });
    expect(killed.text).not.toBe(failed.text);
    expect(render("killed", false).text).toBe("killed");
  });

  test("honors bold on a task widget through the vocabulary's styled cell", () => {
    const config = defaultConfig();
    config.color = true;
    const cell = TASK_VOCABULARY.render({ type: "identity", bold: true }, taskContext(config));

    const cells = paint(serialize(withBase(cell.text, cell.base), true));

    expect(cells).not.toHaveLength(0);
    expect(cells.every((entry) => entry.bold)).toBe(true);
  });

  test("task descriptors override every task widget default foreground in spans", () => {
    const config = defaultConfig();
    const types = [
      "status",
      "identity",
      "description",
      "model",
      "effort",
      "context",
      "tokens",
      "elapsed",
      "cwd",
      "separator",
    ];

    for (const type of types) {
      const cell = TASK_VOCABULARY.render({ type, fg: "red" }, taskContext(config));
      const styles = spanStyles(withBase(cell.text, cell.base));
      expect(styles.some((style) => style?.fg !== undefined && sameColor(style.fg, RED))).toBe(
        true,
      );
    }
  });

  test("sanitizes bounded display fields and rejects unsafe task IDs", () => {
    const input = JSON.stringify({
      columns: 80,
      tasks: [
        { id: "safe", label: `${String.fromCharCode(27)}[31mEVIL\u202e`, status: "running" },
        { id: "bad\nrow", label: "must not emit", status: "running" },
      ],
    });
    const output = renderAgentPanelRows(input, plainConfig(), now);

    expect(output).not.toContain(String.fromCharCode(27));
    expect(output).not.toContain("must not emit");
    expect(output.split("\n")).toHaveLength(1);
    expect(JSON.parse(output).content).toContain("EVIL");
  });

  test("emits at most one override for each task ID", () => {
    const input = JSON.stringify({
      columns: 80,
      tasks: [
        { id: "same", label: "first", status: "running" },
        { id: "same", label: "second", status: "running" },
      ],
    });
    const output = renderAgentPanelRows(input, plainConfig(), now);

    expect(output.split("\n")).toHaveLength(1);
    expect(JSON.parse(output).content).toContain("first");
    expect(output).not.toContain("second");
  });

  test("emits one NDJSON line per task, in batch order", () => {
    const input = JSON.stringify({
      columns: 80,
      tasks: [
        { id: "v", label: "first", status: "running" },
        { id: "w", label: "second", status: "running" },
      ],
    });
    const lines = renderAgentPanelRows(input, plainConfig(), now).split("\n");

    expect(lines).toHaveLength(2);
    expect(lines.map((line) => panelRow(line).id)).toEqual(["v", "w"]);
  });

  test.each([
    ["null", null],
    ["a number", 5],
    ["an object with no id", { label: "x" }],
  ])("a malformed entry (%s) costs only itself", (_label, malformed) => {
    const valid = { id: "v", label: "kept", status: "running" };
    const alone = renderAgentPanelRows(
      JSON.stringify({ columns: 80, tasks: [valid] }),
      plainConfig(),
      now,
    );
    const mixed = renderAgentPanelRows(
      JSON.stringify({ columns: 80, tasks: [malformed, valid] }),
      plainConfig(),
      now,
    );

    expect(alone).not.toBe("");
    expect(mixed).toBe(alone);
  });

  test("fails open for malformed payloads and never emits implicit empty content", () => {
    expect(renderAgentPanelRows("not json", plainConfig(), now)).toBe("");
    expect(renderAgentPanelRows(JSON.stringify({ columns: 80 }), plainConfig(), now)).toBe("");
    expect(
      renderAgentPanelRows(
        JSON.stringify({ columns: 80, tasks: [{ id: "task", status: "running" }] }),
        { ...plainConfig(), agentPanel: { line: [{ type: "description" }] } },
        now,
      ),
    ).toBe("");
  });

  test("draws the drop marker in the theme's muted colour, as a HUD row does", () => {
    // The marker is the compositor's, resolved once per render into its frame, so a task row
    // draws it in `theme.muted` behind the same `color` gate as a HUD row, never bare as
    // `${candidate} …`.
    const config = withoutIcons(defaultConfig());
    const content = JSON.parse(renderAgentPanelRows(payload(12), config, now)).content;

    expect(paint(content).at(-1)).toMatchObject({ ch: "…", fg: sgrOf(config.theme.muted) });
    expect(content).not.toEndWith(" …");
  });

  test("omits the whole record rather than emitting a marker-only row", () => {
    // An empty `content` would hide the task, so a row with nothing left to say is not
    // emitted at all and Claude's own rendering stands.
    const config: Config = {
      ...withoutIcons(defaultConfig()),
      agentPanel: { line: [{ type: "identity" }, { type: "spacer" }] },
    };
    const input = JSON.stringify({ columns: 1, tasks: [{ id: "t", name: "Review" }] });

    expect(renderAgentPanelRows(input, config, now)).toBe("");
  });

  describe("a field the task does not carry draws no cell", () => {
    // The default row at 140 columns names `identity`, `description`, `model`, `effort`, `context`
    // and `elapsed` beside `status`. Each is absent from these tasks, so each must leave the row
    // rather than draw a placeholder, `NaN%` or an empty bar.
    const config = defaultConfig();
    config.color = false;
    const content = (task: Record<string, unknown>, rowConfig: Config = config) =>
      panelRow(
        renderAgentPanelRows(
          JSON.stringify({ columns: 140, tasks: [{ id: "t", status: "running", ...task }] }),
          rowConfig,
          now,
        ),
      ).content;

    test("a task with only an id and a status draws only its status glyph", () => {
      expect(content({})).toBe("◐");
    });

    test("a task with only a label beside them draws its glyph and its label", () => {
      expect(content({ label: "x" })).toBe("◐ │ x");
    });

    test.each([
      ["a token count without a window size", { tokenCount: 10 }],
      ["a window size without a token count", { contextWindowSize: 100 }],
      ["a token count against a zero window size", { tokenCount: 5, contextWindowSize: 0 }],
    ])("%s draws no context cell, as if the task had no token data", (_case, tokenData) => {
      expect(content({ label: "x", ...tokenData })).toBe(content({ label: "x" }));
      expect(content({ label: "x", ...tokenData })).toBe("◐ │ x");
    });

    test.each([0, -1])("a start time of %p draws no elapsed cell", (startTime) => {
      expect(content({ label: "x", startTime })).toBe("◐ │ x");
    });

    test("a row naming every text widget draws only the status glyph for a bare task", () => {
      const everyWidget: Config = {
        ...config,
        agentPanel: {
          line: [
            "status",
            "identity",
            "description",
            "model",
            "effort",
            "context",
            "tokens",
            "elapsed",
            "cwd",
          ].map((type) => ({ type })),
        },
      };

      expect(content({}, everyWidget)).toBe("◐");
    });
  });

  test("renders a widget named in any case, exactly as the validator accepts it", () => {
    // The task renderer once did not fold case, so `["STATUS"]` passed `config validate` clean
    // and then rendered nothing: a green check and a blank panel. The shared grammar folds a
    // descriptor's `type` when it reads one, in `normalizeWidget` (`src/config/widgetGrammar.ts`),
    // and the lookup folds again for a descriptor built by hand, as this one is.
    const shouted: Config = {
      ...plainConfig(),
      agentPanel: { line: [{ type: "STATUS" }, { type: "Identity" }] },
    };
    const lowered: Config = {
      ...plainConfig(),
      agentPanel: { line: [{ type: "status" }, { type: "identity" }] },
    };
    const input = JSON.stringify({
      columns: 80,
      tasks: [{ id: "t", name: "Review", status: "running" }],
    });

    const rendered = renderAgentPanelRows(input, shouted, now);
    expect(rendered).not.toBe("");
    expect(rendered).toBe(renderAgentPanelRows(input, lowered, now));
    expect(JSON.parse(rendered).content).toContain("Review");
  });

  test("treats an inherited property name as an unknown widget rather than throwing", () => {
    // A record lookup inherits `Object.prototype`, so `type = "constructor"` resolved to a function
    // with no `render` and threw on the call. `Object.hasOwn` keeps the lookup to the record's
    // own entries.
    const config: Config = {
      ...plainConfig(),
      agentPanel: { line: [{ type: "constructor" }, { type: "identity" }] },
    };
    const input = JSON.stringify({ columns: 80, tasks: [{ id: "t", name: "Review" }] });

    expect(JSON.parse(renderAgentPanelRows(input, config, now)).content).toBe("Review");
  });

  test("draws no powerline caps on an agent panel the user configured for their HUD", () => {
    // `powerline.enabled` is a statement about the main status line. Sharing one compositor must
    // not turn it into a statement about Claude's agent panel: a task row's separator stays the
    // separator, and no cap glyph appears. The one thing powerline lends the row is the
    // space an emptied separator stood for, since the row draws no caps to stand in for it.
    const base: Config = {
      ...withoutIcons(defaultConfig()),
      color: false,
      agentPanel: { line: [{ type: "status" }, { type: "identity" }] },
    };
    const input = JSON.stringify({
      columns: 80,
      tasks: [{ id: "t", name: "Review", status: "running" }],
    });
    const plain = JSON.parse(renderAgentPanelRows(input, base, now)).content;

    for (const powerline of [
      { enabled: true, fallback: "never" as const },
      { enabled: true, fallback: "never" as const, style: "slant" as const },
    ]) {
      const withCaps: Config = { ...base, color: true, powerline };
      const content = JSON.parse(renderAgentPanelRows(input, withCaps, now)).content;

      expect(content).not.toMatch(/[\u{E0B0}-\u{E0BF}]/u);
      expect(content).toContain(base.separator ?? " │ ");
    }
    expect(plain).toBe("running │ Review");
    // The separator a powerline config empties comes back as one space on a task
    // row, as it does when the HUD's powerline falls back, so the cells do not fuse.
    const emptied: Config = {
      ...base,
      color: true,
      separator: "",
      powerline: { enabled: true, fallback: "never" },
    };
    const spaced = JSON.parse(renderAgentPanelRows(input, emptied, now)).content;
    expect(spaced).not.toMatch(/[\u{E0B0}-\u{E0BF}]/u);
    expect(Bun.stripANSI(spaced)).toBe("running Review");
  });

  test("keeps an empty separator authored with powerline off empty on a task row", () => {
    // Only a powerline config empties the separator on the caps' behalf. With powerline off, `""`
    // is what the user asked for, on the task row as on the HUD.
    const config: Config = {
      ...withoutIcons(defaultConfig()),
      color: false,
      separator: "",
      powerline: { enabled: false },
      agentPanel: { line: [{ type: "status" }, { type: "identity" }] },
    };
    const input = JSON.stringify({
      columns: 80,
      tasks: [{ id: "t", name: "Review", status: "running" }],
    });

    expect(JSON.parse(renderAgentPanelRows(input, config, now)).content).toBe("runningReview");
  });

  test("keeps one failing task from taking the batch down", () => {
    // A negative bar width throws in the context widget, but only for a task that reports its
    // context use. The first task does; the second does not, so only the first row throws.
    const config: Config = {
      ...withoutIcons(defaultConfig()),
      agentPanel: { line: [{ type: "identity" }, { type: "context", style: "bar", width: -1 }] },
    };
    const twoTasks = JSON.stringify({
      columns: 140,
      tasks: [
        { id: "task-1", name: "reviewer", contextWindowSize: 200_000, tokenCount: 50_000 },
        { id: "task-2", name: "planner" },
      ],
    });

    const rows = renderAgentPanelRows(twoTasks, config, now)
      .split("\n")
      .map((line) => panelRow(line).id);
    expect(rows).toEqual(["task-2"]);
  });

  test("CLI reads stdin and emits no extra row on malformed input", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.setNow(now);
    runtime.setStdin(payload(80));
    let stdout = "";
    expect(await runCli(["agent-panel", "claude"], { runtime, stdout: (s) => (stdout += s) })).toBe(
      0,
    );
    expect(JSON.parse(stdout.trim()).id).toBe("task-1");

    runtime.setStdin("bad");
    stdout = "";
    expect(await runCli(["agent-panel", "claude"], { runtime, stdout: (s) => (stdout += s) })).toBe(
      0,
    );
    expect(stdout).toBe("");
  });

  test.each([
    [["--bogus"], "--bogus"],
    [["antigravity"], "antigravity"],
    [["claude", "extra"], "extra"],
  ])("CLI rejects %p, naming %p, then prints the usage line", async (args, rejected) => {
    const runtime = new MockPlatformRuntime();
    runtime.setStdin(payload(80));
    let stdout = "";
    let stderr = "";
    const code = await runCli(["agent-panel", ...args], {
      runtime,
      stdout: (s) => (stdout += s),
      stderr: (s) => (stderr += s),
    });

    expect({ code, stdout, stderr }).toEqual({
      code: 1,
      stdout: "",
      stderr:
        `error: unknown agent-panel argument '${rejected}'\n` +
        "usage: agent-statusbar agent-panel [claude]\n",
    });
  });
});

function runtimeAtNow(): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime();
  runtime.setNow(now);
  return runtime;
}

async function execute(
  runtime: MockPlatformRuntime,
  stdin?: NodeJS.ReadableStream | null,
  feed?: () => void,
): Promise<{ code: number; stdout: string }> {
  let stdout = "";
  const execution = new AgentPanelCommand().execute({
    args: ["claude"],
    runtime,
    stdin: stdin as NodeJS.ReadableStream | undefined,
    stdout: (value) => (stdout += value),
    stderr: () => {},
  });
  feed?.();
  return { code: await execution, stdout };
}

/** `payload()` grown to exactly `bytes` with JSON whitespace before its closing brace. */
function paddedPayload(bytes: number): string {
  const base = payload(80);
  const padded = `${base.slice(0, -1)}${" ".repeat(bytes - Buffer.byteLength(base))}}`;
  expect(Buffer.byteLength(padded)).toBe(bytes);
  return padded;
}

/** What the EOF path prints for `input`: the mock's configured stdin, read to completion. */
async function rowsAtEof(input: string): Promise<string> {
  const runtime = runtimeAtNow();
  runtime.setStdin(input);
  const { code, stdout } = await execute(runtime);
  expect(code).toBe(0);
  return stdout;
}

describe("agent-panel stdin bound", () => {
  const AGENT_PANEL_STDIN_MAX_BYTES = 1_048_576;

  test(
    "a stdin that never writes or ends prints nothing within the deadline",
    async () => {
      const stdin = new PassThrough();
      try {
        const started = performance.now();
        const { code, stdout } = await execute(runtimeAtNow(), stdin);

        expect(performance.now() - started).toBeLessThan(1500);
        expect(code).toBe(0);
        expect(stdout).toBe("");
      } finally {
        stdin.destroy();
      }
    },
    { timeout: 3000 },
  );

  test(
    "a complete batch on a stdin that never ends renders without waiting for EOF",
    async () => {
      const expected = await rowsAtEof(payload(80));
      expect(JSON.parse(expected.trim()).id).toBe("task-1");

      const stdin = new PassThrough();
      try {
        const { code, stdout } = await execute(runtimeAtNow(), stdin, () =>
          stdin.write(payload(80)),
        );

        expect(code).toBe(0);
        expect(stdout).toBe(expected);
      } finally {
        stdin.destroy();
      }
    },
    { timeout: 3000 },
  );

  test("a batch followed by EOF renders as the configured stdin does", async () => {
    const expected = await rowsAtEof(payload(80));
    const stdin = new PassThrough();
    try {
      const { code, stdout } = await execute(runtimeAtNow(), stdin, () => stdin.end(payload(80)));

      expect(code).toBe(0);
      expect(stdout).toBe(expected);
    } finally {
      stdin.destroy();
    }
  });

  test("accepts exactly 1 MiB and prints nothing for one byte more", async () => {
    const atCap = paddedPayload(AGENT_PANEL_STDIN_MAX_BYTES);
    const expected = await rowsAtEof(payload(80));
    const accepted = new PassThrough();
    try {
      const { code, stdout } = await execute(runtimeAtNow(), accepted, () => accepted.write(atCap));
      expect(code).toBe(0);
      expect(stdout).toBe(expected);
    } finally {
      accepted.destroy();
    }

    const overCap = paddedPayload(AGENT_PANEL_STDIN_MAX_BYTES + 1);
    const rejected = new PassThrough();
    try {
      const { code, stdout } = await execute(runtimeAtNow(), rejected, () =>
        rejected.write(overCap),
      );
      expect(code).toBe(0);
      expect(stdout).toBe("");
    } finally {
      rejected.destroy();
    }
  });

  test("renders a batch carrying fields and string lengths the parser drops", async () => {
    // The cap is a wire bound: Claude sends `tokenSamples`, which agent-statusbar never reads, and strings
    // longer than `safeText` keeps.
    const batch = JSON.parse(payload(80));
    Object.assign(batch.tasks[0], {
      tokenSamples: Array.from({ length: 500 }, (_, i) => ({ at: i * 1000, tokens: i * 100 })),
      name: "n".repeat(4000),
      description: "d".repeat(20_000),
      cwd: `/${"c".repeat(10_000)}`,
    });
    const input = JSON.stringify(batch);
    expect(Buffer.byteLength(input)).toBeLessThan(AGENT_PANEL_STDIN_MAX_BYTES);

    const stdin = new PassThrough();
    try {
      const { code, stdout } = await execute(runtimeAtNow(), stdin, () => stdin.end(input));

      expect(code).toBe(0);
      expect(JSON.parse(stdout.trim()).id).toBe("task-1");
      expect(stdout).toBe(await rowsAtEof(input));
    } finally {
      stdin.destroy();
    }
  });

  test("a thrown read prints nothing", async () => {
    class ThrowingReadRuntime extends MockPlatformRuntime {
      override readBoundedStdin(): Promise<BoundedStdinResult> {
        return Promise.reject(new Error("hostile stdin"));
      }
    }
    const runtime = new ThrowingReadRuntime();
    runtime.setNow(now);
    runtime.setStdin(payload(80));

    const { code, stdout } = await execute(runtime);
    expect(code).toBe(0);
    expect(stdout).toBe("");
  });

  test("a failing source or no source at all prints nothing", async () => {
    const failing = new PassThrough();
    try {
      const { code, stdout } = await execute(runtimeAtNow(), failing, () =>
        failing.destroy(new Error("hostile stdin")),
      );
      expect(code).toBe(0);
      expect(stdout).toBe("");
    } finally {
      failing.destroy();
    }

    const { code, stdout } = await execute(runtimeAtNow(), null);
    expect(code).toBe(0);
    expect(stdout).toBe("");
  });
});

const content = (line: Array<WidgetDescriptor>, task: Record<string, unknown>) => {
  const config = plainConfig();
  config.agentPanel = { line };
  const input = JSON.stringify({ columns: 400, tasks: [{ id: "t", ...task }] });
  return panelRow(renderAgentPanelRows(input, config, now)).content;
};

describe("each text field is cut to its own cap, then trimmed", () => {
  test("a label is cut to 80 columns and a status to 32", () => {
    expect(content([{ type: "description" }], { label: "l".repeat(200) })).toBe("l".repeat(80));
    expect(content([{ type: "status", icon: false }], { status: "s".repeat(100) })).toBe(
      "s".repeat(32),
    );
  });

  test("separator text is cut to 16 columns and loses the space the cut leaves", () => {
    const cell = TASK_VOCABULARY.render(
      { type: "separator", text: "abcdefghijklmno pq" },
      taskContext(plainConfig()),
    );
    expect(serialize(cell.text, false)).toBe("abcdefghijklmno");
  });

  test("a value cut in front of a space leaves no trailing or doubled space", () => {
    const row = content([{ type: "description" }, { type: "effort" }], {
      label: `${"a".repeat(79)} b`,
      effort: `${"e".repeat(31)} z`,
    });
    expect(row).toBe(`${"a".repeat(79)} │ ${"e".repeat(31)} effort`);
  });
});

describe("which task field a row's identity and description draw", () => {
  const label = "Reading files";
  const description = "Review the diff";
  const name = "reviewer";
  const agentType = "Explore";
  const type = "local_agent";

  test.each([
    ["a name over the spawn type, the kind and the label", { label, name, agentType, type }, name],
    ["the spawn type over the kind and the label", { label, agentType, type }, agentType],
    ["the kind over the label", { label, type }, type],
    ["the spawn type alone", { agentType }, agentType],
    ["the kind alone", { type }, type],
  ])("identity draws %s", (_case, task, expected) => {
    expect(content([{ type: "identity" }], task)).toBe(expected);
  });

  test("a spawn type is cut to 80 columns, like a name", () => {
    expect(content([{ type: "identity" }], { agentType: "x".repeat(200) })).toBe("x".repeat(80));
  });

  test("a spawn type that is not a string leaves identity to the kind", () => {
    expect(content([{ type: "identity" }], { agentType: 42, type })).toBe(type);
  });

  test.each([
    ["the label over the description", { label, description }, label],
    ["the description alone", { description }, description],
    ["the label alone", { label }, label],
  ])("description draws %s", (_case, task, expected) => {
    expect(content([{ type: "description" }], task)).toBe(expected);
  });

  test("the default row shows the spawn type, then the label", () => {
    const config = plainConfig();
    const input = JSON.stringify({ columns: 60, tasks: [{ id: "t", agentType, type, label }] });
    expect(JSON.parse(renderAgentPanelRows(input, config, now)).content).toBe(
      "unknown │ Explore │ Reading files",
    );
  });
});

const source = (value: Record<string, unknown>) => tomlSource(value, "/config.toml");

const taskRowFindings = async (line: Array<unknown>) =>
  (
    await new ConfigEngine(new MockPlatformRuntime(), { claude: "default" }).validate(
      source({ agents: { claude: { agent_panel: { line } } } }),
    )
  ).diagnostics.map(({ code, path, severity, message }) => ({ code, path, severity, message }));

// The message names the widget and the key it does not read.
const unread = (index: number, type: string, key: string) => ({
  code: "presentation.widget.key.unread",
  path: `$.agents.claude.agent_panel.line[${index}].${key}`,
  severity: "error" as const,
  message: expect.stringMatching(new RegExp(`^(?=.*${type})(?=.*${key})`)),
});

describe("agent-panel row configuration", () => {
  test("resolves Claude-only declarative task widgets and breakpoints", async () => {
    const result = await new ConfigEngine(new MockPlatformRuntime(), {
      claude: "default",
    }).resolve(
      "claude",
      source({
        agents: {
          claude: {
            agent_panel: {
              line: ["status", "identity", "spacer", { type: "tokens", priority: 2 }],
              breakpoints: [{ min_width: 100, line: ["identity", "description"] }],
            },
          },
        },
      }),
    );

    expect(result.usedFallback).toBe(false);
    expect(result.config.agentPanel?.line.map((widget) => widget.type)).toEqual([
      "status",
      "identity",
      "spacer",
      "tokens",
    ]);
    expect(result.config.agentPanel?.breakpoints?.[0]?.min_width).toBe(100);
  });

  // The built-in `powerline` preset empties `separator` because the HUD's caps are the
  // boundary. The task row draws no caps, so its cells take back the space the separator stood for.
  test("separates task-row cells with single spaces under the powerline preset", async () => {
    const result = await new ConfigEngine(new MockPlatformRuntime(), {
      claude: "default",
    }).resolve("claude", source({ layout: { preset: "powerline" } }));
    const config: Config = { ...result.config, color: false };

    expect(result.usedFallback).toBe(false);
    expect(config.separator).toBe("");
    expect(JSON.parse(renderAgentPanelRows(payload(), config, now)).content).toMatch(
      /^◐ reviewer Review Opus 5 high effort +█░░░░ 25% 30s$/u,
    );
  });

  test("rejects unknown task widgets, subprocess keys, and non-Claude scope", async () => {
    const engine = new ConfigEngine(new MockPlatformRuntime(), {
      antigravity: "default",
      claude: "default",
    });
    const report = await engine.validate(
      source({
        agents: {
          claude: { agent_panel: { line: [{ type: "command", command: "evil" }] } },
          antigravity: { agent_panel: { line: ["identity"] } },
        },
      }),
    );

    expect(report.valid).toBe(false);
    expect(report.diagnostics.map((entry) => entry.code)).toContain("presentation.widget.unknown");
    expect(report.diagnostics.map((entry) => entry.code)).toContain(
      "presentation.widget.key.unknown",
    );
    expect(report.diagnostics.map((entry) => entry.code)).toContain("config.subagent.scope");
  });

  test("reports a root-level row with the scope finding alone", async () => {
    const report = await new ConfigEngine(new MockPlatformRuntime(), {
      antigravity: "default",
      claude: "default",
    }).validate(source({ agent_panel: { line: ["status"] } }));

    expect(
      report.diagnostics.map(({ code, path, severity }) => ({ code, path, severity })),
    ).toEqual([{ code: "config.subagent.scope", path: "$.agent_panel", severity: "error" }]);
    expect(report.diagnostics[0]?.message).toContain("agent_panel");
    expect(report.diagnostics[0]?.message).toContain("agents.claude");
  });

  test("rejects fractional context-bar widths", async () => {
    const result = await new ConfigEngine(new MockPlatformRuntime(), {
      claude: "default",
    }).validate(
      source({
        agents: {
          claude: { agent_panel: { line: [{ type: "context", width: 2.5 }] } },
        },
      }),
    );

    expect(result.valid).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "presentation.widget.value.range",
        path: "$.agents.claude.agent_panel.line[0].width",
      }),
    );
  });

  // A task-row priority is a non-negative number, not an integer, and both it and
  // width are inclusive at zero.
  test.each([
    ["a fractional priority", { type: "status", priority: 1.5 }],
    ["width and priority at zero", { type: "context", width: 0, priority: 0 }],
  ] as const)("accepts %s", async (_label, widget) => {
    const result = await new ConfigEngine(new MockPlatformRuntime(), {
      claude: "default",
    }).validate(source({ agents: { claude: { agent_panel: { line: [widget] } } } }));

    expect(result.diagnostics).toEqual([]);
  });

  // A task-row key some task widget reads is unread on one that does not, as the
  // HUD's widgets' own options are.
  describe("per-widget key narrowing", () => {
    test("reports each key status does not read, at that key's path", async () => {
      expect(
        await taskRowFindings([
          { type: "status", width: 5, format: "x", text: "y", style: "zz" },
          { type: "identity" },
        ]),
      ).toEqual(["width", "format", "text", "style"].map((key) => unread(0, "status", key)));
    });

    test("accepts each key on the task widget that reads it", async () => {
      expect(
        await taskRowFindings([
          { type: "model", format: "full" },
          { type: "cwd", format: "full" },
          { type: "context", style: "bar", width: 5 },
          { type: "separator", text: " | " },
          { type: "status", icon: false },
        ]),
      ).toEqual([]);
    });

    test("reports icon on a task widget that draws no glyph", async () => {
      expect(await taskRowFindings([{ type: "tokens", icon: false }])).toEqual([
        unread(0, "tokens", "icon"),
      ]);
    });
  });

  test("validates task-row emphasis as booleans", async () => {
    const engine = new ConfigEngine(new MockPlatformRuntime(), { claude: "default" });
    const valid = await engine.validate(
      source({
        agents: {
          claude: {
            agent_panel: {
              line: [
                { type: "identity", bold: true },
                { type: "description", italic: true },
              ],
            },
          },
        },
      }),
    );

    expect(valid.valid).toBe(true);
    expect(valid.diagnostics).toEqual([]);

    const invalid = await engine.validate(
      source({
        agents: {
          claude: {
            agent_panel: { line: [{ type: "identity", bold: "yes" }] },
          },
        },
      }),
    );

    expect(invalid.valid).toBe(false);
    expect(invalid.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "presentation.widget.value.type",
        path: "$.agents.claude.agent_panel.line[0].bold",
        severity: "error",
        message: expect.stringContaining("bold"),
      }),
    );
  });
});

// Code, path and severity are what a finding promises. The message is copy, so it is only held to
// naming what the user wrote.
const naming = (names: ReadonlyArray<string>): AsymmetricMatcher =>
  expect.stringMatching(
    new RegExp(
      names.map((name) => `(?=.*${name.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")})`).join(""),
      "i",
    ),
  );

// The HUD side of each row is a scope's `layout` table, validated as the document it sits in.
const hudCodes = (layout: unknown) =>
  validateDocument({ layout }).diagnostics.map((entry) => entry.code);

const breakpoint = (entry: Record<string, unknown>) => ({
  hud: { lines: [["model"]], breakpoints: [{ min_width: 10, lines: [["model"]], ...entry }] },
  task: { line: ["status"], breakpoints: [{ min_width: 10, line: ["status"], ...entry }] },
});

// The HUD layout and the task row are one grammar, so one mistake has one code on
// both. The surface is named in the message; the code never says which surface it came from.
describe("one diagnostic vocabulary for the HUD layout and the task row", () => {
  const engine = new ConfigEngine(new MockPlatformRuntime(), { claude: "default" });
  const taskRow = "$.agents.claude.agent_panel";
  const taskDiagnostics = async (value: unknown) =>
    (
      await engine.validate(
        tomlSource({ agents: { claude: { agent_panel: value } } }, "/config.toml"),
      )
    ).diagnostics.map(({ code, path, severity, message }) => ({ code, path, severity, message }));

  // The task row is the grammar's one fragment: its rows sit at its own root, so only it has a
  // root of its own to check. The HUD's rows sit in a scope's `layout`, whose table and keys are
  // the document grammar's, with `config.*` codes.
  const taskRootFindings: Array<{
    finding: string;
    task: unknown;
    code: PresentationDiagnosticCode;
    path: string;
    names: Array<string>;
  }> = [
    {
      finding: "a root that is not a table",
      task: 5,
      code: "presentation.root.type",
      path: "",
      names: ["agent_panel"],
    },
    {
      finding: "an unknown root key",
      task: { line: ["status"], bogus: 1 },
      code: "presentation.key.unknown",
      path: ".bogus",
      names: ["bogus"],
    },
  ];

  test.each(taskRootFindings)("$finding is a finding on the task row's own root", async (row) => {
    expect(await taskDiagnostics(row.task)).toEqual([
      {
        code: row.code,
        path: `${taskRow}${row.path}`,
        severity: "error",
        message: naming(row.names),
      },
    ]);
  });

  // Every other finding the task row can emit, with the task row's own path and what its message
  // names.
  const findings: Array<{
    finding: string;
    hud: unknown;
    task: unknown;
    code: PresentationDiagnosticCode;
    path: string;
    names: Array<string>;
  }> = [
    {
      finding: "rows that are not an array",
      hud: { lines: "status" },
      task: { line: "status" },
      code: "presentation.value.type",
      path: ".line",
      names: ["line"],
    },
    {
      finding: "no rows",
      hud: { lines: [] },
      task: { line: [] },
      code: "presentation.lines.empty",
      path: ".line",
      names: ["line"],
    },
    {
      finding: "an entry that is neither a name nor a table",
      hud: { lines: [[42]] },
      task: { line: [42] },
      code: "presentation.widget.type",
      path: ".line[0]",
      names: ["task widget"],
    },
    {
      finding: "an empty name",
      hud: { lines: [["  "]] },
      task: { line: ["  "] },
      code: "presentation.widget.type",
      path: ".line[0]",
      names: ["task widget", "type"],
    },
    {
      finding: "a table with no type",
      hud: { lines: [[{}]] },
      task: { line: [{}] },
      code: "presentation.widget.type",
      path: ".line[0]",
      names: ["type"],
    },
    {
      finding: "a table whose type is blank",
      hud: { lines: [[{ type: " " }]] },
      task: { line: [{ type: " " }] },
      code: "presentation.widget.type",
      path: ".line[0]",
      names: ["type"],
    },
    {
      finding: "a table whose type is not a string",
      hud: { lines: [[{ type: 3 }]] },
      task: { line: [{ type: 3 }] },
      code: "presentation.widget.value.type",
      path: ".line[0]",
      names: ["type"],
    },
    {
      finding: "an unknown widget",
      hud: { lines: [["nope"]] },
      task: { line: ["nope"] },
      code: "presentation.widget.unknown",
      path: ".line[0].type",
      names: ["nope"],
    },
    {
      finding: "an unknown widget, as a descriptor table",
      hud: { lines: [[{ type: "nope" }]] },
      task: { line: [{ type: "nope" }] },
      code: "presentation.widget.unknown",
      path: ".line[0].type",
      names: ["nope"],
    },
    {
      finding: "an unknown descriptor key",
      hud: { lines: [[{ type: "model", bogus: 1 }]] },
      task: { line: [{ type: "status", bogus: 1 }] },
      code: "presentation.widget.key.unknown",
      path: ".line[0].bogus",
      names: ["bogus"],
    },
    {
      finding: "a descriptor value of the wrong type",
      hud: { lines: [[{ type: "model", bold: "yes" }]] },
      task: { line: [{ type: "status", bold: "yes" }] },
      code: "presentation.widget.value.type",
      path: ".line[0].bold",
      names: ["bold"],
    },
    {
      finding: "a descriptor value out of range",
      hud: { lines: [[{ type: "context", width: -1 }]] },
      task: { line: [{ type: "context", width: -1 }] },
      code: "presentation.widget.value.range",
      path: ".line[0].width",
      names: ["width"],
    },
    // One task widget's key, on a task widget that never reads it.
    {
      finding: "a key this widget does not read",
      hud: { lines: [[{ type: "model", width: 5 }]] },
      task: { line: [{ type: "status", width: 5 }] },
      code: "presentation.widget.key.unread",
      path: ".line[0].width",
      names: ["status", "width"],
    },
    {
      finding: "breakpoints that are not an array",
      hud: { lines: [["model"]], breakpoints: 5 },
      task: { line: ["status"], breakpoints: 5 },
      code: "presentation.value.type",
      path: ".breakpoints",
      names: ["breakpoints"],
    },
    {
      finding: "a breakpoint that is not a table",
      hud: { lines: [["model"]], breakpoints: [5] },
      task: { line: ["status"], breakpoints: [5] },
      code: "presentation.breakpoints.entry.type",
      path: ".breakpoints[0]",
      names: ["breakpoint"],
    },
    {
      finding: "an unknown breakpoint key",
      ...breakpoint({ bogus: 1 }),
      code: "presentation.breakpoints.key.unknown",
      path: ".breakpoints[0].bogus",
      names: ["bogus"],
    },
    {
      finding: "a breakpoint width that is not a positive integer",
      ...breakpoint({ min_width: 0 }),
      code: "presentation.breakpoints.width.range",
      path: ".breakpoints[0].min_width",
      names: ["min_width"],
    },
    // A fractional width is refused, not silently dropped.
    {
      finding: "a fractional breakpoint width",
      ...breakpoint({ min_width: 80.5 }),
      code: "presentation.breakpoints.width.range",
      path: ".breakpoints[0].min_width",
      names: ["min_width"],
    },
    {
      finding: "a duplicate breakpoint width",
      hud: {
        lines: [["model"]],
        breakpoints: [
          { min_width: 10, lines: [["model"]] },
          { min_width: 10, lines: [["model"]] },
        ],
      },
      task: {
        line: ["status"],
        breakpoints: [
          { min_width: 10, line: ["status"] },
          { min_width: 10, line: ["status"] },
        ],
      },
      code: "presentation.breakpoints.width.duplicate",
      path: ".breakpoints[1].min_width",
      names: ["10"],
    },
  ];

  test.each(findings)("$finding has one code on both surfaces", async (row) => {
    // One assertion over both surfaces, so a wrong code is reported on each surface it reaches.
    expect({ hud: hudCodes(row.hud), task: await taskDiagnostics(row.task) }).toEqual({
      hud: [row.code],
      task: [
        {
          code: row.code,
          path: `${taskRow}${row.path}`,
          severity: "error",
          message: naming(row.names),
        },
      ],
    });
  });

  test("the task row reports a missing line once, without the HUD's base-required finding", async () => {
    expect(hudCodes({ breakpoints: [{ min_width: 10, lines: [["model"]] }] })).toEqual([
      "presentation.breakpoints.base_required",
    ]);
    expect(await taskDiagnostics({ breakpoints: [{ min_width: 10, line: ["status"] }] })).toEqual([
      {
        code: "presentation.value.type",
        path: `${taskRow}.line`,
        severity: "error",
        message: naming(["line"]),
      },
    ]);
  });

  // Checks the HUD makes and the task row declines. Each input is a finding on the HUD and nothing
  // at all on the task row.
  const declined: Array<{
    check: string;
    hud: unknown;
    task: unknown;
    code: PresentationDiagnosticCode;
  }> = [
    {
      check: "an empty breakpoints array",
      hud: { lines: [["model"]], breakpoints: [] },
      task: { line: ["status"], breakpoints: [] },
      code: "presentation.breakpoints.empty",
    },
    {
      check: "a colour that will not resolve",
      hud: { lines: [[{ type: "model", fg: "notacolor" }]] },
      task: { line: [{ type: "status", fg: "notacolor" }] },
      code: "presentation.color.unknown",
    },
  ];

  test.each(declined)("the task row still declines $check", async (row) => {
    expect(hudCodes(row.hud)).toEqual([row.code]);
    expect(await taskDiagnostics(row.task)).toEqual([]);
  });

  test("the task row's line is one row, so a nested row is a widget finding, not a row finding", async () => {
    expect(hudCodes({ lines: ["status"] })).toEqual(["presentation.lines.row.type"]);
    expect(hudCodes({ lines: [[]] })).toEqual(["presentation.lines.row.empty"]);
    expect(await taskDiagnostics({ line: [["status"]] })).toEqual([
      {
        code: "presentation.widget.type",
        path: `${taskRow}.line[0]`,
        severity: "error",
        message: naming(["task widget"]),
      },
    ]);
  });
});
