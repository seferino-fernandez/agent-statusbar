import { tomlSource } from "../helpers/config";
import { describe, expect, test } from "bun:test";
import { strip } from "../../src/text/ansi";
import { runCli } from "../../src/commands";
import { ConfigEngine } from "../../src/config/engine";
import type { ConfigDiagnostic, ConfigSource } from "../../src/config/types";
import { PROVIDER_DEFAULT_PRESETS } from "../../src/providers/defaults";
import { ProviderRegistry } from "../../src/providers/registry";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { documentedPayload } from "../helpers/fixtures";

// `Bun.TOML.parse` returns a TOML date or time as a `Temporal` object, which the grammar's
// "is a table" test must not read as an empty table and a copy must not fail to clone. No setting
// takes a date: wherever one is written, it is refused exactly as an integer written in the same
// place is.

/** One position a value can be authored at, as a document with `VALUE` standing in for it. */
interface Position {
  readonly position: string;
  readonly document: string;
  /** A TOML date or time, as written. */
  readonly date: string;
  /** Whether the position's finding quotes the offending value back to the author. */
  readonly quotesValue?: true;
}

const PLAIN_DATE = "1979-05-27";
const PLAIN_TIME = "07:32:00";
const LOCAL_DATE_TIME = "1979-05-27T07:32:00";
const OFFSET_DATE_TIME = "1979-05-27T00:32:00-07:00";

const POSITIONS: ReadonlyArray<Position> = [
  {
    position: "a [powerline] known key",
    document: "[powerline]\nenabled = VALUE\n",
    date: PLAIN_DATE,
  },
  {
    position: "a [powerline] unknown key",
    document: "[powerline]\nbogus = VALUE\n",
    date: PLAIN_TIME,
  },
  {
    position: "a widget descriptor key in layout.lines",
    document: '[layout]\nlines = [[{ type = "model" }, { type = "time", format = VALUE }]]\n',
    date: PLAIN_DATE,
  },
  {
    position: "a widget descriptor key in a breakpoint",
    document:
      '[layout]\nlines = [["model"]]\n\n[[layout.breakpoints]]\nmin_width = 80\nlines = [[{ type = "model", bold = VALUE }]]\n',
    date: LOCAL_DATE_TIME,
  },
  {
    position: "a widget descriptor key in [agents.claude.layout]",
    document: '[agents.claude.layout]\nlines = [[{ type = "cwd", bold = VALUE }]]\n',
    date: OFFSET_DATE_TIME,
  },
  {
    position: "an include array entry",
    document: '[layout]\nlines = [[{ type = "counters", include = [VALUE] }]]\n',
    date: PLAIN_DATE,
    quotesValue: true,
  },
  {
    position: "a [widgets.<type>] key",
    document: "[widgets.model]\nbold = VALUE\n",
    date: PLAIN_TIME,
  },
  {
    position: "a task-row descriptor key",
    document: '[agents.claude.agent_panel]\nline = [{ type = "status", bold = VALUE }]\n',
    date: LOCAL_DATE_TIME,
  },
  { position: "the theme table", document: "theme = VALUE\n", date: PLAIN_DATE },
  { position: "the layout table", document: "layout = VALUE\n", date: PLAIN_TIME },
  { position: "the agents table", document: "agents = VALUE\n", date: LOCAL_DATE_TIME },
  {
    position: "the agents.claude table",
    document: "[agents]\nclaude = VALUE\n",
    date: OFFSET_DATE_TIME,
  },
  { position: "the widgets table", document: "widgets = VALUE\n", date: PLAIN_DATE },
  { position: "the theme.slots table", document: "[theme]\nslots = VALUE\n", date: PLAIN_TIME },
  {
    position: "a row entry",
    document: '[layout]\nlines = [["model", VALUE]]\n',
    date: LOCAL_DATE_TIME,
  },
];

const CONFIG_PATH = "/config.toml";
const PRESET_PATH = "/presets/dated.toml";

function authored(position: Position, value: string): string {
  return position.document.replace("VALUE", value);
}

function documentSource(content: string): ConfigSource {
  return tomlSource(content, CONFIG_PATH);
}

/**
 * The findings a date at `position` must produce: the integer's, word for word, except that a
 * finding which quotes the offending value quotes the date as written.
 */
function expectedFor(
  position: Position,
  integer: ReadonlyArray<ConfigDiagnostic>,
): Array<ConfigDiagnostic> {
  if (!position.quotesValue) {
    return [...integer];
  }
  return integer.map((entry) => ({
    ...entry,
    message: entry.message.replaceAll("'5'", `'${position.date}'`),
  }));
}

const validatePreset = async (content: string) => {
  const runtime = new MockPlatformRuntime();
  runtime.writeFileSync(PRESET_PATH, content);
  const engine = new ConfigEngine(runtime, PROVIDER_DEFAULT_PRESETS);
  const source = documentSource(`[layout]\npreset = "${PRESET_PATH}"\n`);
  const report = await engine.validate(source);
  const resolution = await engine.resolve("claude", source);
  expect(resolution.usedFallback).toBe(true);
  expect(resolution.diagnostics).toEqual(report.diagnostics);
  return report.diagnostics;
};

const taskRow = (value: string) =>
  `[agents.claude.agent_panel]\nline = [{ type = "status", bold = ${value} }]\n`;

describe("a TOML date or time is refused like an integer in the same place", () => {
  test.each(POSITIONS)("in $position", async (position) => {
    const engine = new ConfigEngine(new MockPlatformRuntime(), PROVIDER_DEFAULT_PRESETS);
    const integer = await engine.validate(documentSource(authored(position, "5")));
    expect(integer.diagnostics.some((entry) => entry.severity === "error")).toBe(true);
    const expected = expectedFor(position, integer.diagnostics);

    const dated = documentSource(authored(position, position.date));
    expect((await engine.validate(dated)).diagnostics).toEqual(expected);

    const resolution = await engine.resolve("claude", dated);
    expect(resolution.usedFallback).toBe(true);
    expect(resolution.diagnostics).toEqual(expected);
  });

  const inPreset = POSITIONS.filter(
    ({ position }) => position === "a widget descriptor key in layout.lines",
  );
  test.each(inPreset)("in $position of a custom preset file", async (position) => {
    const integer = await validatePreset(authored(position, "5"));
    expect(integer.some((entry) => entry.severity === "error")).toBe(true);
    const dated = await validatePreset(authored(position, position.date));

    expect(dated).toEqual(expectedFor(position, integer));
    expect(dated.every((entry) => entry.source === PRESET_PATH)).toBe(true);
  });

  test("statusline renders the provider default under '⚠ config ignored', not the bare fallback", async () => {
    const input = JSON.stringify(documentedPayload("claude"));
    const render = async (content: string) =>
      strip(
        await new ProviderRegistry({ runtime: new MockPlatformRuntime() }).render({
          agent: "claude",
          input,
          configSource: documentSource(content),
        }),
      );

    const providerDefault = await render("");
    const rendered = await render(
      `[layout]\nlines = [[{ type = "model" }, { type = "time", format = ${PLAIN_DATE} }]]\n`,
    );

    expect(rendered).toBe(`⚠ config ignored │ ${providerDefault}`);
    expect(rendered).not.toBe("agent-statusbar");
  });

  test("agent-panel falls back on a date in a task row as on any rejected document", async () => {
    const payload = JSON.stringify({
      columns: 120,
      tasks: [
        {
          id: "task-1",
          name: "reviewer",
          type: "code-review",
          status: "running",
          description: "Review the implementation",
          startTime: "2026-08-12T12:00:00.000Z",
        },
      ],
    });
    const run = async (content: string) => {
      const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_CONFIG: CONFIG_PATH } });
      runtime.setNow(new Date("2026-08-12T12:00:30.000Z"));
      runtime.writeFileSync(CONFIG_PATH, content);
      runtime.setStdin(payload);
      let stdout = "";
      let stderr = "";
      const exit = await runCli(["agent-panel", "claude"], {
        runtime,
        stdout: (chunk) => (stdout += chunk),
        stderr: (chunk) => (stderr += chunk),
      });
      return { exit, stdout, stderr };
    };

    const integer = await run(taskRow("5"));
    const dated = await run(taskRow(PLAIN_DATE));

    expect(dated.exit).toBe(0);
    expect(dated.stderr).toBe("");
    expect(JSON.parse(dated.stdout.trim()).id).toBe("task-1");
    expect(dated).toEqual(integer);
  });
});
