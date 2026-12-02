/**
 * A custom theme file is a `[theme]` table without `name`, judged by the theme rule an inline
 * `[theme]` goes through.
 *
 * Every case here enters through the document: `ConfigEngine.validate` and `resolve`, or the
 * `config validate` command. Nothing reaches into the loader, because the loader has no opinion
 * about a theme file's content.
 */
import { tomlSource } from "../helpers/config";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseColor } from "../../src/text/color";
import { runCli } from "../../src/commands";
import { ConfigEngine } from "../../src/config/engine";
import { ICON_PACKS, resolveTheme } from "../../src/themes";
import { sgrOf } from "../helpers/ansi";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";

const defaults = { antigravity: "default", claude: "default" } as const;
const agents = ["claude", "antigravity"] as const;
const THEMES_DIR = "/themes";
const THEME_FILE = `${THEMES_DIR}/mine.toml`;
const CONFIG = "/config.toml";

function document(content: string) {
  return tomlSource(content, CONFIG);
}

/** A runtime whose theme search path holds `mine.toml` with `content`. */
function withThemeFile(content: string): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_THEMES_DIR: THEMES_DIR } });
  runtime.writeFileSync(THEME_FILE, content);
  return runtime;
}

const NAMES_MINE = document('[theme]\nname = "mine"\n');

/** The finding a diagnostic is, without the source, scope and message that place it. */
function verdicts(diagnostics: ReadonlyArray<{ code: string; severity: string }>) {
  return diagnostics.map(({ code, severity }) => ({ code, severity }));
}

async function validate(): Promise<{ code: number; output: string }> {
  let output = "";
  const code = await runCli(["config", "validate"], {
    stdout: (chunk) => (output += chunk),
    stderr: (chunk) => (output += chunk),
  });
  return { code, output };
}

/** Each `[code] path` a printed report lists, with the file it names when it names one. */
function findings(output: string): Array<string> {
  return output
    .split("\n")
    .filter((line) => line.startsWith("  - "))
    .map((line) => line.slice(0, line.indexOf(":", line.indexOf("$"))));
}

describe("a theme file's authoring mistakes", () => {
  let directory = "";
  let configPath = "";
  let themesDirectory = "";

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-theme-file-"));
    configPath = path.join(directory, "config.toml");
    themesDirectory = path.join(directory, "themes");
    fs.mkdirSync(themesDirectory);
    process.env.AGENT_STATUSBAR_CONFIG = configPath;
    process.env.AGENT_STATUSBAR_THEMES_DIR = themesDirectory;
  });

  afterEach(() => {
    delete process.env.AGENT_STATUSBAR_CONFIG;
    delete process.env.AGENT_STATUSBAR_THEMES_DIR;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("a theme file draws the findings the same table draws inline, and fails", async () => {
    fs.writeFileSync(
      configPath,
      '[theme]\nacent = "red"\naccent = "notacolour"\nicons = "nope"\n[theme.slots]\nbogus_slot = "accent"\n',
    );
    const inline = await validate();

    const themePath = path.join(themesDirectory, "mine.toml");
    fs.writeFileSync(
      themePath,
      'acent = "red"\naccent = "notacolour"\nicons = "nope"\n[slots]\nbogus_slot = "accent"\n',
    );
    fs.writeFileSync(configPath, '[theme]\nname = "mine"\n');
    const file = await validate();

    expect(inline.code).toBe(1);
    expect(file.code).toBe(1);
    expect(findings(inline.output)).toEqual([
      "  - [presentation.theme.key.unknown] $.theme.acent",
      "  - [presentation.color.unknown] $.theme.accent",
      "  - [presentation.theme.icons.unknown] $.theme.icons",
      "  - [presentation.theme.key.unknown] $.theme.slots.bogus_slot",
    ]);
    expect(findings(file.output)).toEqual([
      `  - [presentation.theme.key.unknown] ${themePath} $.acent`,
      `  - [presentation.color.unknown] ${themePath} $.accent`,
      `  - [presentation.theme.icons.unknown] ${themePath} $.icons`,
      `  - [presentation.theme.key.unknown] ${themePath} $.slots.bogus_slot`,
    ]);
  });
});

describe("one theme rule for both sources", () => {
  // Each mistake as an inline `[theme]` writes it and as a theme file writes it.
  const MISTAKES = [
    { mistake: "a misspelt token", inline: '[theme]\nacent = "red"\n', file: 'acent = "red"\n' },
    {
      mistake: "an unrecognised colour",
      inline: '[theme]\naccent = "notacolour"\n',
      file: 'accent = "notacolour"\n',
    },
    {
      mistake: "an unknown icon pack",
      inline: '[theme]\nicons = "nope"\n',
      file: 'icons = "nope"\n',
    },
    {
      mistake: "an unknown slot",
      inline: '[theme.slots]\nbogus_slot = "red"\n',
      file: '[slots]\nbogus_slot = "red"\n',
    },
    {
      mistake: "an unknown glyph name",
      inline: '[theme.glyphs]\nbogus = "x"\n',
      file: '[glyphs]\nbogus = "x"\n',
    },
    { mistake: "a non-string token", inline: "[theme]\naccent = 3\n", file: "accent = 3\n" },
    {
      mistake: "a non-string slot",
      inline: "[theme.slots]\ncwd = true\n",
      file: "[slots]\ncwd = true\n",
    },
    {
      mistake: "a non-string glyph",
      inline: "[theme.glyphs]\ncwd = 1\n",
      file: "[glyphs]\ncwd = 1\n",
    },
    {
      mistake: "a glyph holding a control code point",
      inline: '[theme.glyphs]\nmodel = "T\\u001b]0;THEME\\u0007"\n',
      file: '[glyphs]\nmodel = "T\\u001b]0;THEME\\u0007"\n',
    },
  ] as const;

  test.each(MISTAKES)(
    "$mistake has the same code and severity inline and in a file, and the file is its source",
    async ({ inline, file }) => {
      const inlineReport = await new ConfigEngine(withThemeFile(""), defaults).validate(
        document(inline),
      );
      const fileReport = await new ConfigEngine(withThemeFile(file), defaults).validate(NAMES_MINE);

      expect(inlineReport.diagnostics).toHaveLength(1);
      expect(verdicts(fileReport.diagnostics)).toEqual(verdicts(inlineReport.diagnostics));
      expect(fileReport.valid).toBe(inlineReport.valid);
      const [inlineFinding] = inlineReport.diagnostics;
      const [fileFinding] = fileReport.diagnostics;
      expect(inlineFinding!.source).toBe(CONFIG);
      expect(fileFinding!.source).toBe(THEME_FILE);
      // The same key, at its path in each document.
      expect(fileFinding!.path).toBe(inlineFinding!.path.replace("$.theme", "$"));
    },
  );

  test("an error in a theme file rejects the configuration for the scope that names it", async () => {
    const engine = new ConfigEngine(withThemeFile('acent = "red"\n'), defaults);
    const source = document('[agents.claude.theme]\nname = "mine"\n');

    const report = await engine.validate(source);
    expect(report.valid).toBe(false);
    expect(report.diagnostics).toEqual([
      {
        code: "presentation.theme.key.unknown",
        severity: "error",
        source: THEME_FILE,
        scope: "agent:claude",
        path: "$.acent",
        message: "Unknown theme key 'acent'.",
      },
    ]);
    const claude = await engine.resolve("claude", source);
    expect(claude.usedFallback).toBe(true);
    expect(claude.config).toBe((await engine.resolve("claude")).config);
    const antigravity = await engine.resolve("antigravity", source);
    expect(antigravity.usedFallback).toBe(false);
    expect(antigravity.diagnostics).toEqual([]);
  });

  test("a theme file's glyph holding a control code point is ignored at render", async () => {
    const engine = new ConfigEngine(
      withThemeFile('[glyphs]\nmodel = "T\\u001b]0;THEME\\u0007"\n'),
      defaults,
    );

    for (const agent of agents) {
      const result = await engine.resolve(agent, NAMES_MINE);
      expect(result.usedFallback).toBe(true);
      expect(result.diagnostics).toEqual([
        expect.objectContaining({
          code: "presentation.value.control",
          source: THEME_FILE,
          path: "$.glyphs.model",
        }),
      ]);
      expect(result.config).toBe((await engine.resolve(agent)).config);
    }
  });

  test("a warning in a theme file is reported, and the theme still applies", async () => {
    const engine = new ConfigEngine(
      withThemeFile('accent = "notacolour"\nmuted = "red"\n'),
      defaults,
    );

    for (const agent of agents) {
      const result = await engine.resolve(agent, NAMES_MINE);
      expect(result.usedFallback).toBe(false);
      expect(verdicts(result.diagnostics)).toEqual([
        { code: "presentation.color.unknown", severity: "warning" },
      ]);
      expect(result.diagnostics[0]!.source).toBe(THEME_FILE);
      expect(result.config.palette.name).toBe("mine");
      expect(result.config.palette.muted).toEqual(parseColor("red"));
    }
  });

  test("a custom preset naming a theme file reports its findings against the theme file", async () => {
    const runtime = withThemeFile("[glyphs]\nbogus = 'x'\n");
    runtime.writeFileSync(
      "/presets/mine.toml",
      '[theme]\nname = "mine"\n\n[layout]\nlines = [["model"]]\n',
    );
    const report = await new ConfigEngine(runtime, defaults).validate(
      document('[layout]\npreset = "/presets/mine.toml"\n'),
    );

    expect(report.diagnostics).toEqual([
      expect.objectContaining({
        code: "presentation.theme.key.unknown",
        source: THEME_FILE,
        scope: "global",
        path: "$.glyphs.bogus",
      }),
    ]);
  });
});

describe("an icons table in a theme", () => {
  test("an icons table, inline or in a file, is an error that says where glyphs go", async () => {
    const inline = await new ConfigEngine(withThemeFile(""), defaults).validate(
      document('[theme.icons]\ncwd = "D "\n'),
    );
    const file = await new ConfigEngine(withThemeFile('[icons]\ncwd = "D "\n'), defaults).validate(
      NAMES_MINE,
    );

    expect(inline.diagnostics).toEqual([
      {
        code: "presentation.theme.key.unknown",
        severity: "error",
        source: CONFIG,
        scope: "global",
        path: "$.theme.icons",
        message:
          "Unknown theme table 'theme.icons': 'icons' names an icon pack, and individual glyphs go under [theme.glyphs].",
      },
    ]);
    expect(file.diagnostics).toEqual([
      {
        code: "presentation.theme.key.unknown",
        severity: "error",
        source: THEME_FILE,
        scope: "global",
        path: "$.icons",
        message:
          "Unknown theme table 'icons': 'icons' names an icon pack, and individual glyphs go under [glyphs].",
      },
    ]);
  });
});

describe("a pack and individual glyphs together", () => {
  const expected = { ...ICON_PACKS.ascii, cwd: "D ", git: "" };

  test("inline", async () => {
    const engine = new ConfigEngine(withThemeFile(""), defaults);
    const source = document('[theme]\nicons = "ascii"\n\n[theme.glyphs]\ncwd = "D "\ngit = ""\n');

    expect((await engine.validate(source)).diagnostics).toEqual([]);
    for (const agent of agents) {
      const result = await engine.resolve(agent, source);
      expect(result.usedFallback).toBe(false);
      expect(result.config.theme.icons).toEqual(expected);
    }
  });

  test("in a theme file", async () => {
    const engine = new ConfigEngine(
      withThemeFile('icons = "ascii"\n\n[glyphs]\ncwd = "D "\ngit = ""\n'),
      defaults,
    );

    expect((await engine.validate(NAMES_MINE)).diagnostics).toEqual([]);
    for (const agent of agents) {
      const result = await engine.resolve(agent, NAMES_MINE);
      expect(result.usedFallback).toBe(false);
      expect(result.config.theme.icons).toEqual(expected);
    }
  });
});

describe("a theme file's slots are its own, so a layer's token override repaints them", () => {
  // A file's `[slots]` are the base theme's slots, as a built-in's
  // hand-tuned slots are, so `overrideTheme` (`src/themes/synthesis.ts`) redraws one whose token a
  // layer overrides. Only a layer's own `[theme.slots]` goes on after synthesis.
  const RED = "\x1b[38;2;255;0;0m";
  const GREEN = "\x1b[38;2;0;255;0m";
  const FILE = 'accent = "#123456"\n\n[slots]\nmodel_badge = "#ff0000"\n';

  async function modelBadge(source: ReturnType<typeof document>): Promise<Array<string>> {
    const engine = new ConfigEngine(withThemeFile(FILE), defaults);
    const painted: Array<string> = [];
    for (const agent of agents) {
      const result = await engine.resolve(agent, source);
      expect(result.usedFallback).toBe(false);
      expect(result.diagnostics).toEqual([]);
      painted.push(sgrOf(result.config.theme.model_badge));
    }
    return painted;
  }

  test("named alone, the file's slot paints the model badge", async () => {
    expect(await modelBadge(NAMES_MINE)).toEqual([RED, RED]);
  });

  test("a layer's accent repaints the file slot drawn from it", async () => {
    const source = document('[theme]\nname = "mine"\naccent = "#00ff00"\n');
    expect(await modelBadge(source)).toEqual([GREEN, GREEN]);
  });

  test("a layer's [theme.slots] survives the same token override", async () => {
    const source = document(
      '[theme]\nname = "nord"\naccent = "#00ff00"\n\n[theme.slots]\nmodel_badge = "#ff0000"\n',
    );
    expect(await modelBadge(source)).toEqual([RED, RED]);
  });
});

/** The same content as an inline `[theme]`: each root key and table moved under `theme`. */
function inlined(file: string): string {
  const tables = file
    .replaceAll(/^\[\[(.+)\]\]$/gm, "[[theme.$1]]")
    .replaceAll(/^\[(?!\[)(.+)\]$/gm, "[theme.$1]");
  return file.startsWith("[") ? tables : `[theme]\n${tables}`;
}

function expectUnpolluted(): void {
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  expect(Object.prototype).not.toHaveProperty("polluted");
}

describe("hostile theme content, inline and in a file", () => {
  // The theme rule is the only thing between these and a render, so each is held to it at the
  // document level: nothing throws, nothing pollutes a prototype, and nothing reaches the fallback
  // without a finding.
  const HOSTILE = [
    { input: "a __proto__ table", file: '[__proto__]\npolluted = "yes"\n' },
    { input: "a quoted __proto__ key", file: '"__proto__" = "red"\n' },
    { input: "a __proto__ slot", file: '[slots]\n"__proto__" = "red"\n' },
    { input: "a __proto__ glyph", file: '[glyphs]\n"__proto__" = "x"\n' },
    { input: "a dotted __proto__ key", file: 'accent.__proto__.polluted = "yes"\n' },
    { input: "a constructor key", file: 'constructor = "red"\n' },
    { input: "a constructor table", file: '[constructor]\nprototype = "yes"\n' },
    { input: "a quoted prototype key", file: '"prototype" = "red"\n' },
    { input: "an array token", file: 'accent = ["red"]\n' },
    { input: "an array of slot tables", file: '[[slots]]\ncwd = "red"\n' },
    { input: "an array of glyphs", file: 'glyphs = ["x"]\n' },
    { input: "a TOML date token", file: "accent = 1979-05-27\n" },
    { input: "a TOML date-time slot", file: "[slots]\ncwd = 1979-05-27T07:32:00Z\n" },
    { input: "a TOML time glyph", file: "[glyphs]\ncwd = 07:32:00\n" },
    { input: "a TOML date icon pack", file: "icons = 1979-05-27\n" },
  ] as const;

  test.each(HOSTILE)("$input in a theme file is a finding against the file", async ({ file }) => {
    const engine = new ConfigEngine(withThemeFile(file), defaults);

    const report = await engine.validate(NAMES_MINE);
    expect(report.valid).toBe(false);
    expect(report.diagnostics.length).toBeGreaterThan(0);
    expect(report.diagnostics.every((entry) => entry.source === THEME_FILE)).toBe(true);
    for (const agent of agents) {
      const result = await engine.resolve(agent, NAMES_MINE);
      expect(result.usedFallback).toBe(true);
      expect(result.diagnostics.some((entry) => entry.severity === "error")).toBe(true);
    }
    // The render path's own lookup falls back to `auto` rather than throwing.
    const runtime = withThemeFile(file);
    expect(resolveTheme("mine", runtime)).toEqual(resolveTheme("auto", runtime));
    expectUnpolluted();
  });

  test.each(HOSTILE)("$input inline is a finding against config.toml", async ({ file }) => {
    const engine = new ConfigEngine(withThemeFile(""), defaults);
    const source = document(inlined(file));

    const report = await engine.validate(source);
    expect(report.valid).toBe(false);
    expect(report.diagnostics.length).toBeGreaterThan(0);
    for (const agent of agents) {
      const result = await engine.resolve(agent, source);
      expect(result.usedFallback).toBe(true);
      expect(result.diagnostics.some((entry) => entry.severity === "error")).toBe(true);
    }
    expectUnpolluted();
  });
});

describe("a theme file with nothing in it", () => {
  test.each([{ file: "an empty file", content: "" }])(
    "$file is a configuration error naming the file",
    async ({ content }) => {
      const engine = new ConfigEngine(withThemeFile(content), defaults);

      const report = await engine.validate(NAMES_MINE);
      expect(report.valid).toBe(false);
      expect(report.diagnostics).toEqual([
        {
          code: "config.theme.unreadable",
          severity: "error",
          source: CONFIG,
          scope: "global",
          path: "$.theme.name",
          message: `Unable to load theme file '${THEME_FILE}': it sets no theme key.`,
        },
      ]);
      for (const agent of agents) {
        expect((await engine.resolve(agent, NAMES_MINE)).usedFallback).toBe(true);
      }
    },
  );
});

function withThemes(...files: Array<string>): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_THEMES_DIR: THEMES_DIR } });
  for (const file of files) {
    runtime.writeFileSync(`${THEMES_DIR}/${file}`, 'accent = "#123456"\n');
  }
  return runtime;
}

/** Validation offers the spellings of a mixed-case theme file that select it. */
describe("a mixed-case theme file name, through the document", () => {
  test("a near miss is told the mixed-case name", async () => {
    const engine = new ConfigEngine(withThemes("MyTheme.toml"), defaults);

    const report = await engine.validate(document('[theme]\nname = "MyThem"\n'));
    expect(report.diagnostics).toEqual([
      expect.objectContaining({
        code: "config.theme.unknown",
        message: "Unknown theme 'MyThem'. Did you mean 'MyTheme'?",
      }),
    ]);
  });
});
