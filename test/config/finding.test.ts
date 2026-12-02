import { describe, expect, test } from "bun:test";
import { createFinding } from "../../src/config/finding";
import type { PresentationDiagnostic } from "../../src/config/presentationPrimitives";
import type { ConfigDiagnostic } from "../../src/config/types";
import type { PresetDiagnostic } from "../../src/presets/types";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { ConfigEngine } from "../../src/config/engine";
import { PROVIDER_DEFAULT_PRESETS } from "../../src/providers/defaults";
import type { DocumentFinding } from "../helpers/config";
import { toToml, tomlSource } from "../helpers/config";

/** The display sanitizer's unsafe set, restated here as the oracle the constructor is held to. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/u;

describe("createFinding", () => {
  test("makes an unsafe path and message visible and leaves code and severity alone", () => {
    const made = createFinding<PresentationDiagnostic>({
      code: "presentation.widget.unknown",
      severity: "warning",
      path: "$.theme.k\u001b[5mey",
      message: "Unknown widget 'mo\u001b]0;pwned\u0007del\u202e'.",
    });

    expect(made).toEqual({
      code: "presentation.widget.unknown",
      severity: "warning",
      path: "$.theme.k\\u001b[5mey",
      message: "Unknown widget 'mo\\u001b]0;pwned\\u0007del\\u202e'.",
    });
    expect(made.path).not.toMatch(UNSAFE);
    expect(made.message).not.toMatch(UNSAFE);
  });

  test("passes source and scope through untouched, in the fields' order", () => {
    const fields: ConfigDiagnostic = {
      code: "config.key.unknown",
      severity: "error",
      source: "/config.toml",
      scope: "agent:claude",
      path: "$.agents.claude.k\u0007",
      message: "Unknown configuration key 'k\u0007'.",
    };
    const made = createFinding(fields);

    expect(Object.keys(made)).toEqual(Object.keys(fields));
    expect(made).toEqual({
      ...fields,
      path: "$.agents.claude.k\\u0007",
      message: "Unknown configuration key 'k\\u0007'.",
    });
  });

  test("keeps a safe finding byte for byte, and making it again changes nothing", () => {
    const fields: PresetDiagnostic = {
      code: "preset.not_found",
      severity: "error",
      source: "mine",
      path: "$",
      message: "Unknown preset 'mine'.",
    };
    expect(createFinding(fields)).toEqual(fields);

    const once = createFinding({ ...fields, message: "Unknown preset '\u001b[2J'." });
    expect(createFinding(once)).toEqual(once);
  });
});

describe("a finding shows an authored control character as a visible escape", () => {
  /** The display sanitizer's unsafe set, restated as the oracle every finding is held to. */
  const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/u;

  async function findings(content: string): Promise<Array<DocumentFinding>> {
    const engine = new ConfigEngine(new MockPlatformRuntime(), PROVIDER_DEFAULT_PRESETS);
    const report = await engine.validate(tomlSource(content, "/config.toml"));
    for (const entry of report.diagnostics) {
      expect(entry.path).not.toMatch(UNSAFE);
      expect(entry.message).not.toMatch(UNSAFE);
    }
    return report.diagnostics.map(({ code, severity, path, message }) => ({
      code,
      severity,
      path,
      message,
    }));
  }

  test("quotes a colour, a widget type, a theme name, a table key and a bidi control visibly", async () => {
    // TOML decodes each `\uXXXX` below, so the document holds the raw control characters.
    const content = [
      "[layout]",
      "lines = [[",
      '  { type = "model", fg = "\\u001b]0;pwned\\u0007" },',
      '  { type = "mo\\u001b]0;pwned\\u0007del" },',
      '  { type = "cwd", bg = "red\\u202eevil" },',
      "]]",
      "",
      "[theme]",
      'name = "x\\u001b[31my"',
      '"k\\u001b[5mey" = 1',
      "",
      '[agents."cl\\u001bx"]',
    ].join("\n");

    expect(await findings(content)).toEqual([
      {
        code: "presentation.theme.key.unknown",
        severity: "error",
        path: "$.theme.k\\u001b[5mey",
        message: "Unknown theme key 'k\\u001b[5mey'.",
      },
      {
        code: "presentation.color.unknown",
        severity: "warning",
        path: "$.layout.lines[0][0].fg",
        message: "Unrecognized color '\\u001b]0;pwned\\u0007' in 'fg'; it will render unstyled.",
      },
      {
        code: "presentation.widget.unknown",
        severity: "error",
        path: "$.layout.lines[0][1].type",
        message: "Unknown widget 'mo\\u001b]0;pwned\\u0007del'.",
      },
      {
        code: "presentation.color.unknown",
        severity: "warning",
        path: "$.layout.lines[0][2].bg",
        message: "Unrecognized color 'red\\u202eevil' in 'bg'; it will render unstyled.",
      },
      {
        code: "config.theme.unknown",
        severity: "error",
        path: "$.theme.name",
        message: "Unknown theme 'x\\u001b[31my'.",
      },
      {
        code: "config.agents.unknown",
        severity: "error",
        path: "$.agents.cl\\u001bx",
        message: "Unknown agent 'cl\\u001bx'; expected 'antigravity' or 'claude'.",
      },
    ]);
  });

  // Authored presentation text may not carry a control or bidi code point. Each value is the
  // document's one finding, quoted with every such code point as a visible escape.
  test.each([
    ["an OSC sequence", "|\u001b]0;SEP\u0007|", "|\\u001b]0;SEP\\u0007|"],
    ["a bidi override", " \u202e| ", " \\u202e| "],
    ["a tab", "\t", "\\u0009"],
  ])("refuses a separator holding %s", async (_label, separator, shown) => {
    const content = toToml({ separator });
    expect(await findings(content)).toEqual([
      {
        code: "presentation.value.control",
        severity: "error",
        path: "$.separator",
        message: `'separator' must not hold a control or bidi code point; it is '${shown}'.`,
      },
    ]);
    const engine = new ConfigEngine(new MockPlatformRuntime(), PROVIDER_DEFAULT_PRESETS);
    const report = await engine.validate(tomlSource(content, "/config.toml"));
    expect(report.valid).toBe(false);
    expect(report.diagnostics[0]!.source).toBe("/config.toml");
  });

  test("refuses an agent scope's separator for that agent alone", async () => {
    const source = tomlSource(
      {
        separator: " XX ",
        agents: { claude: { separator: "|\u001b]0;SEP\u0007|" } },
      },
      "/config.toml",
    );
    expect(await findings(source.content)).toEqual([
      {
        code: "presentation.value.control",
        severity: "error",
        path: "$.agents.claude.separator",
        message:
          "'separator' must not hold a control or bidi code point; it is '|\\u001b]0;SEP\\u0007|'.",
      },
    ]);
    const engine = new ConfigEngine(new MockPlatformRuntime(), PROVIDER_DEFAULT_PRESETS);
    const claude = await engine.resolve("claude", source);
    expect(claude.usedFallback).toBe(true);
    expect(claude.config).toBe((await engine.resolve("claude")).config);
    const antigravity = await engine.resolve("antigravity", source);
    expect(antigravity.usedFallback).toBe(false);
    expect(antigravity.config.separator).toBe(" XX ");
  });

  test("refuses an inline glyph holding a control code point", async () => {
    expect(await findings('[theme.glyphs]\nmodel = "T\\u001b]0;THEME\\u0007"\n')).toEqual([
      {
        code: "presentation.value.control",
        severity: "error",
        path: "$.theme.glyphs.model",
        message:
          "'theme.glyphs.model' must not hold a control or bidi code point; it is 'T\\u001b]0;THEME\\u0007'.",
      },
    ]);
  });

  test("quotes an unknown preset's name visibly where it is selected", async () => {
    expect(await findings('[layout]\npreset = "mi\\u001b[2Jne"\n')).toEqual([
      {
        code: "config.preset.unknown",
        severity: "error",
        path: "$.layout.preset",
        message: "Unknown preset 'mi\\u001b[2Jne'.",
      },
    ]);
  });
});
