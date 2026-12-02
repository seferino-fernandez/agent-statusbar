import { tomlSource } from "../helpers/config";
import { describe, expect, test } from "bun:test";
import { visibleLen } from "../../src/text/ansi";
import { ConfigCommand } from "../../src/commands/config";
import { ConfigEngine } from "../../src/config/engine";
import { effectiveDocument, renderConfigToml } from "../../src/config/render";
import { hudLines } from "../helpers/compose";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { makeWidgetCtx } from "../helpers/widgetContext";
import { PROVIDER_DEFAULT_PRESETS } from "../../src/providers/defaults";

interface Captured {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(args: Array<string>, runtime = new MockPlatformRuntime()): Promise<Captured> {
  let stdout = "";
  let stderr = "";
  const code = await new ConfigCommand().execute({
    args,
    runtime,
    stdout: (text: string) => {
      stdout += text;
    },
    stderr: (text: string) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

/**
 * `config show` prints the configuration ConfigEngine resolves, so it tells you what a preset
 * resolved to and what theme is active, even on a machine with no configuration file, whose
 * authored document is `{}`. `--raw` prints the authored document as JSON.
 */
describe("config show", () => {
  test("prints the effective configuration as TOML that round-trips", async () => {
    const runtime = new MockPlatformRuntime();
    const { config } = await new ConfigEngine(runtime, PROVIDER_DEFAULT_PRESETS).resolve(
      "claude",
      tomlSource("", "<defaults>"),
    );

    const document = effectiveDocument(config, "claude");
    const rendered = renderConfigToml(document);

    expect(Bun.TOML.parse(rendered)).toEqual(document);
  });

  test("round-trips an authored configuration too, escapes and all", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.writeFileSync(
      "/mock/home/.config/agent-statusbar/config.toml",
      [
        'separator = " \\u2502 "',
        "color = false",
        "[layout]",
        'lines = [[{ type = "model", fg = "palette.accent", bold = true }, { type = "spacer" }, { type = "context", style = "bar", width = 12 }]]',
      ].join("\n"),
    );
    const { config } = await new ConfigEngine(runtime, PROVIDER_DEFAULT_PRESETS).resolve(
      "antigravity",
    );

    const document = effectiveDocument(config, "antigravity");

    expect(Bun.TOML.parse(renderConfigToml(document))).toEqual(document);
  });

  // Every agent, because a printed scope that only one agent may author (such as
  // `agents.antigravity.agent_panel`) is a document that fails for the others.
  for (const agent of Object.keys(PROVIDER_DEFAULT_PRESETS)) {
    test(`${agent}: what \`--default\` prints is itself a configuration that validates`, async () => {
      const runtime = new MockPlatformRuntime();
      const shown = await run(["show", "--default", `--agent=${agent}`], runtime);
      expect(shown.code).toBe(0);

      const report = await new ConfigEngine(runtime).validate(tomlSource(shown.stdout, "<shown>"));

      expect(report.diagnostics, shown.stdout.slice(0, 400)).toEqual([]);
      expect(report.valid).toBe(true);
    });
  }

  // Whether a widget flexes is the compositor's rule, so `config show` must not copy it onto a
  // descriptor as `flex = false` on `model` and `cwd` or `flex = true` on the spacer: it prints
  // only what the author wrote.
  test("prints no flex on a row whose author wrote none", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.writeFileSync(
      "/mock/home/.config/agent-statusbar/config.toml",
      ["[layout]", 'lines = [["model", "spacer", "cwd"]]'].join("\n"),
    );

    const shown = await run(["show", "--agent=antigravity"], runtime);

    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain(
      'lines = [[{ type = "model" }, { type = "spacer" }, { type = "cwd" }]]',
    );
    expect(shown.stdout).not.toContain("flex");
  });

  // `String(1e16)` is `10000000000000000`, an integer literal past 2^53 - 1 that `Bun.TOML.parse`
  // refuses, so `config show` prints a TOML float that reads back to the same number instead.
  test("prints a priority of 1e16 as a document that validates and resolves to 1e16", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.writeFileSync(
      "/mock/home/.config/agent-statusbar/config.toml",
      ["[layout]", 'lines = [[{ type = "model", priority = 1e16 }, "cwd"]]'].join("\n"),
    );

    const shown = await run(["show", "--agent=claude"], runtime);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain("priority = 1e+16");

    const source = tomlSource(shown.stdout, "<shown>");
    const report = await new ConfigEngine(runtime).validate(source);
    expect(report.diagnostics).toEqual([]);
    expect(report.valid).toBe(true);

    const { config } = await new ConfigEngine(runtime, PROVIDER_DEFAULT_PRESETS).resolve(
      "claude",
      source,
    );
    expect(config.lines[0]?.[0]).toMatchObject({ type: "model", priority: 1e16 });
  });

  test("`--default` ignores whatever happens to be on this disk", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.writeFileSync("/mock/home/.config/agent-statusbar/config.toml", 'separator = " ~~ "\n');

    const authored = await run(["show"], runtime);
    const defaults = await run(["show", "--default"], runtime);

    expect(authored.stdout).toContain('separator = " ~~ "');
    expect(defaults.stdout).not.toContain('separator = " ~~ "');
  });

  test("`--agent` selects whose scope is resolved", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.writeFileSync(
      "/mock/home/.config/agent-statusbar/config.toml",
      ["[agents.claude]", 'separator = " CLAUDE "'].join("\n"),
    );

    const claude = await run(["show", "--agent=claude"], runtime);
    const antigravity = await run(["show", "--agent=antigravity"], runtime);

    expect(claude.stdout).toContain('separator = " CLAUDE "');
    expect(antigravity.stdout).not.toContain('separator = " CLAUDE "');
  });

  test("`--agent antigravity` and `--agent=antigravity` print the same bytes", async () => {
    const spaced = await run(["show", "--agent", "antigravity"]);
    const joined = await run(["show", "--agent=antigravity"]);
    const claude = await run(["show"]);

    expect(spaced.code).toBe(0);
    expect(spaced.stderr).toBe("");
    expect(spaced.stdout).toBe(joined.stdout);
    // Antigravity resolves to something other than the Claude default, so the pair would differ
    // if the space form fell back to it.
    expect(spaced.stdout).not.toBe(claude.stdout);
  });

  test("`--agent` is trimmed: a padded name selects that agent", async () => {
    const padded = await run(["show", "--agent= antigravity "]);
    const exact = await run(["show", "--agent=antigravity"]);
    const claude = await run(["show"]);

    expect(padded).toEqual({ code: 0, stdout: exact.stdout, stderr: "" });
    // Antigravity resolves to something other than the Claude default, so a fallback would show.
    expect(padded.stdout).not.toBe(claude.stdout);
  });

  test("`--agent` with only blanks means Claude, as no `--agent` does", async () => {
    const blank = await run(["show", "--agent= "]);
    const claude = await run(["show"]);
    const antigravity = await run(["show", "--agent=antigravity"]);

    expect(blank).toEqual({ code: 0, stdout: claude.stdout, stderr: "" });
    expect(blank.stdout).not.toBe(antigravity.stdout);
  });

  test("a bare `config` is `config show`: the same bytes and exit code", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.writeFileSync("/mock/home/.config/agent-statusbar/config.toml", 'separator = " ~~ "\n');

    const bare = await run([], runtime);
    const shown = await run(["show"], runtime);

    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain('separator = " ~~ "');
    expect(bare).toEqual(shown);
  });

  test("a misspelt flag is rejected with nothing on stdout", async () => {
    const result = await run(["show", "--agnet=x"]);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "error: unknown config show argument '--agnet=x'\n" +
        `usage: agent-statusbar ${new ConfigCommand().usage}\n`,
    );
  });

  test("`--raw` still prints the authored document as JSON, as it parses", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.writeFileSync("/mock/home/.config/agent-statusbar/config.toml", 'separator = " ~~ "\n');

    const raw = await run(["show", "--raw"], runtime);

    expect(raw.code).toBe(0);
    expect(JSON.parse(raw.stdout)).toEqual({ separator: " ~~ " });
  });

  test("`--raw` on a machine with no configuration file prints the empty document", async () => {
    const raw = await run(["show", "--raw"]);

    expect(raw.code).toBe(0);
    expect(JSON.parse(raw.stdout)).toEqual({});
  });

  test("an unknown agent is named, not silently defaulted", async () => {
    const shown = await run(["show", "--agent=emacs"]);

    expect(shown).toEqual({
      code: 1,
      stdout: "",
      stderr: "error: unknown agent 'emacs'; expected 'antigravity' or 'claude'\n",
    });
  });
});

function tomlEscape(codePoint: number): string {
  return `\\u${codePoint.toString(16).padStart(4, "0")}`;
}

function shownTemplate(stdout: string): unknown {
  const parsed = Bun.TOML.parse(stdout) as {
    layout: { lines: Array<Array<{ template?: unknown }>> };
  };
  return parsed.layout.lines[0]?.[0]?.template;
}

/**
 * Every code point in `visibleControlEscapes`'s set (C0, DEL, C1 and the bidi controls) prints as a
 * `\uXXXX` escape of itself, in the TOML and in `--raw`'s JSON, and both still read back to what was
 * authored. A terminal that honours 8-bit C1 reads a raw U+009B as CSI, and a raw U+202E
 * reorders the line.
 */
describe("config show's control and bidi characters", () => {
  const CONFIG_PATH = "/mock/home/.config/agent-statusbar/config.toml";
  const TEMPLATE = "a\u001b]0;T\u0007b\u009b31m\u202ec";
  const ESCAPED_TEMPLATE = String.raw`"a\u001b]0;T\u0007b\u009b31m\u202ec"`;

  /** `visibleControlEscapes`'s set, one code point each. */
  const CONTROL_AND_BIDI: ReadonlyArray<number> = [
    [0x00, 0x1f],
    [0x7f, 0x9f],
    [0x06_1c, 0x06_1c],
    [0x20_0e, 0x20_0f],
    [0x20_2a, 0x20_2e],
    [0x20_66, 0x20_6f],
  ].flatMap(([first = 0, last = 0]) =>
    Array.from({ length: last - first + 1 }, (_, offset) => first + offset),
  );

  /** A document whose text widget's template is `escapedTemplate`, already a TOML basic string. */
  function runtimeWithTemplate(escapedTemplate: string): MockPlatformRuntime {
    const runtime = new MockPlatformRuntime();
    runtime.writeFileSync(
      CONFIG_PATH,
      [
        "[widgets.text]",
        `template = ${escapedTemplate}`,
        "[layout]",
        'lines = [["text"]]',
        "",
      ].join("\n"),
    );
    return runtime;
  }

  /** The control and bidi set, restated as the oracle stdout is held to. */
  const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/u;

  function expectNoRawControl(stdout: string): void {
    // A raw newline only ends a line; no line holds a control or bidi character raw.
    for (const line of stdout.split("\n")) {
      expect(line).not.toMatch(UNSAFE);
    }
  }

  test("TOML prints U+009B and U+202E as escapes and reads back to the authored template", async () => {
    const shown = await run(["show"], runtimeWithTemplate(ESCAPED_TEMPLATE));

    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain(`template = ${ESCAPED_TEMPLATE}`);
    expectNoRawControl(shown.stdout);
    expect(shownTemplate(shown.stdout)).toBe(TEMPLATE);
  });

  test("`--raw` prints U+009B and U+202E as escapes and reads back to the authored document", async () => {
    const raw = await run(["show", "--raw"], runtimeWithTemplate(ESCAPED_TEMPLATE));

    expect(raw.code).toBe(0);
    expect(raw.stdout).toContain(`"template": ${ESCAPED_TEMPLATE}`);
    expectNoRawControl(raw.stdout);
    expect(JSON.parse(raw.stdout)).toEqual({
      widgets: { text: { template: TEMPLATE } },
      layout: { lines: [["text"]] },
    });
  });

  test("every code point in the set reaches stdout escaped, in both forms, and reads back", async () => {
    const everyOne = String.fromCharCode(...CONTROL_AND_BIDI);
    const runtime = runtimeWithTemplate(`"${CONTROL_AND_BIDI.map(tomlEscape).join("")}"`);

    const shown = await run(["show"], runtime);
    expect(shown.code).toBe(0);
    expectNoRawControl(shown.stdout);
    expect(shownTemplate(shown.stdout)).toBe(everyOne);

    const raw = await run(["show", "--raw"], runtime);
    expect(raw.code).toBe(0);
    expectNoRawControl(raw.stdout);
    expect(JSON.parse(raw.stdout).widgets.text.template).toBe(everyOne);
  });

  test("every code point in the set renders as its own escape, in a key as in a value", () => {
    for (const codePoint of CONTROL_AND_BIDI) {
      const character = String.fromCharCode(codePoint);
      const document = { [`k${character}`]: `v${character}` };
      const toml = renderConfigToml(document);

      expectNoRawControl(toml);
      expect(Bun.TOML.parse(toml)).toEqual(document);
    }
    expect(renderConfigToml({ x: "\u009b\u202e" })).toBe(String.raw`x = "\u009b\u202e"` + "\n");
  });

  test("a backslash before a C1 or bidi control escapes as a backslash, then the control", () => {
    const toml = renderConfigToml({ x: "\\\u009b\\\u202e" });

    expect(toml).toBe(String.raw`x = "\\\u009b\\\u202e"` + "\n");
    expect(Bun.TOML.parse(toml)).toEqual({ x: "\\\u009b\\\u202e" });
  });

  test("text with none of them prints as before: quoted as written, and as `JSON.stringify` writes it", async () => {
    // Each sits just outside the set, or nowhere near it.
    const OUTSIDE = "~\u00a0\u200d\u2029\u202f\u2065\u2070\u2502é😀";
    const runtime = new MockPlatformRuntime();
    runtime.writeFileSync(CONFIG_PATH, `separator = "${OUTSIDE}"\n`);

    const shown = await run(["show"], runtime);
    const raw = await run(["show", "--raw"], runtime);

    expect(renderConfigToml({ separator: OUTSIDE })).toBe(`separator = "${OUTSIDE}"\n`);
    expect(shown.stdout).toContain(`\nseparator = "${OUTSIDE}"\n`);
    expect(raw.stdout).toBe(`${JSON.stringify({ separator: OUTSIDE }, null, 2)}\n`);
  });
});

/**
 * Every finite number reads back through `Bun.TOML.parse` as the number that was rendered. An
 * integer past 2^53 - 1 prints as a float in exponent form, since Bun refuses an integer literal that
 * large; every other number prints as `String` writes it.
 */
describe("config show's numbers", () => {
  for (const value of [2 ** 53, -1e16, 5e-7]) {
    test(`${value} reads back as itself`, () => {
      const parsed = Bun.TOML.parse(renderConfigToml({ x: value })) as Record<string, unknown>;
      expect(parsed.x).toBe(value);
    });
  }

  test("safe integers and ordinary decimals print as they always have", () => {
    expect(renderConfigToml({ x: 42 })).toBe("x = 42\n");
    expect(renderConfigToml({ x: -7 })).toBe("x = -7\n");
    expect(renderConfigToml({ x: 9_007_199_254_740_991 })).toBe("x = 9007199254740991\n");
    expect(renderConfigToml({ x: 1.5 })).toBe("x = 1.5\n");
    expect(renderConfigToml({ x: -0.25 })).toBe("x = -0.25\n");
  });
});

async function resolve(runtime: MockPlatformRuntime, agent: string, content: string) {
  const resolution = await new ConfigEngine(runtime, PROVIDER_DEFAULT_PRESETS).resolve(
    agent,
    tomlSource(content, "/config.toml"),
  );
  expect(resolution.diagnostics).toEqual([]);
  return resolution.config;
}

/**
 * `config show` prints the authored theme, not the resolved one.
 *
 * `name` only if some layer set it (a preset's included), never `auto`; every overridden token at
 * the top of `[theme]`; every overridden slot under its own `[theme.slots]` heading; and the authored
 * icon pack and glyphs. Resolving what it printed reproduces the theme and palette it was printed from.
 */
describe("config show's theme", () => {
  const THEMES_DIR = "/themes";

  function themedRuntime(): MockPlatformRuntime {
    const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_THEMES_DIR: THEMES_DIR } });
    runtime.writeFileSync(
      `${THEMES_DIR}/mine.toml`,
      'accent = "#ff8800"\n\n[slots]\ncwd = "#123456"\n',
    );
    return runtime;
  }

  async function shown(content: string, agent = "claude"): Promise<string> {
    const config = await resolve(themedRuntime(), agent, content);
    return renderConfigToml(effectiveDocument(config, agent));
  }

  test("prints no [theme] for the provider default", async () => {
    for (const agent of ["claude", "antigravity"]) {
      const defaults = await run(["show", "--default", `--agent=${agent}`]);
      expect(defaults.code).toBe(0);
      expect(defaults.stdout).not.toContain("[theme");
      expect((Bun.TOML.parse(defaults.stdout) as Record<string, unknown>).theme).toBeUndefined();
    }
  });

  test("prints only the name for a document that authors just a name", async () => {
    const printed = Bun.TOML.parse(await shown('[theme]\nname = "nord"\n')) as Record<string, any>;
    expect(printed.theme).toEqual({ name: "nord" });
  });

  test("never prints name = auto", async () => {
    expect(await shown('[theme]\nname = "auto"\n')).not.toContain("[theme");
    const printed = Bun.TOML.parse(
      await shown('[theme]\nname = "AUTO"\naccent = "#ff0000"\n'),
    ) as Record<string, any>;
    expect(printed.theme).toEqual({ accent: "#ff0000" });
  });

  test("prints tokens under [theme] and slots under a [theme.slots] heading", async () => {
    const text = await shown(
      [
        "[theme]",
        'accent = "#ff0000"',
        'icons = "ascii"',
        "[theme.slots]",
        'model_badge = "#00ff00"',
        "",
        "[agents.claude.theme]",
        'name = "nord"',
        "",
      ].join("\n"),
    );

    expect(text).toContain(
      '[theme]\nname = "nord"\naccent = "#ff0000"\nicons = "ascii"\n\n[theme.slots]\nmodel_badge = "#00ff00"\n',
    );
    expect(text).not.toContain("slots = {");
  });

  test("prints the pack as icons and each glyph under a [theme.glyphs] heading, as authored", async () => {
    const text = await shown(
      [
        "[theme]",
        'icons = "ascii"',
        "[theme.glyphs]",
        'cwd = "D "',
        "",
        "[agents.claude.theme.glyphs]",
        'git = ""',
        "",
      ].join("\n"),
    );

    expect(text).toContain('[theme]\nicons = "ascii"\n\n[theme.glyphs]\ncwd = "D "\ngit = ""\n');
  });

  /**
   * The round trip, for every way a theme can arrive: a named theme, a custom theme file, a token
   * override, a slot override, a built-in preset's theme, and no theme at all.
   */
  const CASES = {
    "a named theme": '[theme]\nname = "nord"\n',
    "a custom theme file": '[theme]\nname = "mine"\n',
    "a token override": '[theme]\naccent = "#ff0000"\n',
    "a slot override": '[theme.slots]\nmodel_badge = "#ff0000"\n',
    "a pack and glyphs": '[theme]\nicons = "unicode"\n\n[theme.glyphs]\ncwd = "D "\n',
    "the cyberpunk preset": '[layout]\npreset = "cyberpunk"\n',
    "no theme at all": "",
  };

  for (const [label, content] of Object.entries(CASES)) {
    for (const agent of ["claude", "antigravity"]) {
      test(`${agent}: resolving what is printed for ${label} reproduces it`, async () => {
        const runtime = themedRuntime();
        const source = await resolve(runtime, agent, content);
        const printed = renderConfigToml(effectiveDocument(source, agent));
        const again = await resolve(runtime, agent, printed);

        expect(again.theme).toEqual(source.theme);
        expect(again.palette).toEqual(source.palette);
        if (agent === "claude") {
          expect(again).toEqual(source);
        }
      });
    }
  }
});

async function resolveFolded(content: string, runtime = new MockPlatformRuntime()) {
  const resolution = await new ConfigEngine(runtime, PROVIDER_DEFAULT_PRESETS).resolve(
    "claude",
    tomlSource(content, "<fold>"),
  );
  expect(resolution.diagnostics).toEqual([]);
  expect(resolution.usedFallback).toBe(false);
  return resolution.config;
}

function authored(content: string): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime();
  runtime.writeFileSync("/mock/home/.config/agent-statusbar/config.toml", content);
  return runtime;
}

const render = async (content: string): Promise<string> => {
  const config = await resolveFolded(content);
  return hudLines(config.lines, makeWidgetCtx({ config }), 40);
};

/**
 * A widget's `type` is folded, trimmed and lowercased, once, where the grammar reads it, so every
 * resolved descriptor carries its canonical type and no reader folds it again. Keeping the
 * author's case would leave every reader to fold, and one that forgot would render a blank
 * `STATUS`, an empty task-row `Spacer` or a `Vim` the installer does not count.
 */
describe("a widget's type, folded once where the grammar reads it", () => {
  const MIXED = [
    "[layout]",
    'lines = [["Spacer", { type = " Text ", template = "x" }, "VIM"]]',
    "[widgets.Text]",
    "bold = true",
  ].join("\n");
  const LOWER = [
    "[layout]",
    'lines = [["spacer", { type = "text", template = "x" }, "vim"]]',
    "[widgets.text]",
    "bold = true",
  ].join("\n");
  const TASK_ROW = [
    "[widgets.Model]",
    "bold = true",
    "[agents.claude.agent_panel]",
    'line = ["Spacer", { type = " Status " }, "MODEL"]',
  ].join("\n");

  test("a HUD row resolves to lowercase types, and [widgets.Text] reaches the text widget", async () => {
    const config = await resolveFolded(MIXED);

    expect(config.lines).toEqual([
      [{ type: "spacer" }, { type: "text", template: "x", bold: true }, { type: "vim" }],
    ]);
  });

  test("`config show` prints the folded types, and `--raw` still prints them as written", async () => {
    const runtime = authored(MIXED);

    const shown = await run(["show", "--agent=claude"], runtime);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain(
      'lines = [[{ type = "spacer" }, { type = "text", template = "x", bold = true }, { type = "vim" }]]',
    );

    const raw = await run(["show", "--raw"], runtime);
    expect(JSON.parse(raw.stdout).layout.lines).toEqual([
      ["Spacer", { type: " Text ", template: "x" }, "VIM"],
    ]);
  });

  // `lookupWidget` still folds for descriptors built by hand, so the bytes alone would not tell a
  // folded type from an unfolded one; the resolved types above do. This pins that nothing renders
  // differently: the spacer still flexes and the table's `bold` still paints the text.
  test("renders byte-identical to the same configuration written in lowercase", async () => {
    const mixed = await render(MIXED);
    expect(visibleLen(mixed)).toBe(40);
    expect(mixed).toContain("\u001b[1m");
    expect(mixed).toBe(await render(LOWER));
  });

  test("a task row resolves to lowercase types, and no [widgets.*] table reaches it", async () => {
    const config = await resolveFolded(TASK_ROW);

    expect(config.agentPanel?.line).toEqual([
      { type: "spacer" },
      { type: "status" },
      { type: "model" },
    ]);
    // The table is live: it reaches the HUD's `model`, and only the HUD's.
    expect(config.lines.flat()).toContainEqual(
      expect.objectContaining({ type: "model", bold: true }),
    );

    const shown = await run(["show", "--agent=claude"], authored(TASK_ROW));
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain(
      'line = [{ type = "spacer" }, { type = "status" }, { type = "model" }]',
    );
  });

  test("a custom preset file written in mixed case resolves to lowercase types", async () => {
    const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets" } });
    runtime.writeFileSync(
      "/presets/shouted.toml",
      [
        "[layout]",
        'lines = [["MODEL", "Spacer", { type = " Cwd " }]]',
        "[agents.claude.agent_panel]",
        'line = ["STATUS", "Spacer"]',
      ].join("\n"),
    );

    const config = await resolveFolded('[layout]\npreset = "shouted"\n', runtime);

    expect(config.lines).toEqual([[{ type: "model" }, { type: "spacer" }, { type: "cwd" }]]);
    expect(config.agentPanel?.line).toEqual([{ type: "status" }, { type: "spacer" }]);
  });

  test("`config validate` still quotes an unknown type as the author wrote it", async () => {
    const result = await run(
      ["validate"],
      authored('[layout]\nlines = [[{ type = "Txet" }, " Txet "]]\n'),
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "[presentation.widget.unknown] $.layout.lines[0][0].type: Unknown widget 'Txet'. Did you mean 'text'?",
    );
    expect(result.stderr).toContain(
      "[presentation.widget.unknown] $.layout.lines[0][1]: Unknown widget 'Txet'. Did you mean 'text'?",
    );
  });
});
