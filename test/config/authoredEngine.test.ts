import { describe, expect, test } from "bun:test";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { resolveAuthoredConfig, validateAuthoredConfig } from "../../src/config/authoredEngine";
import type { ConfigDiagnostic } from "../../src/config/types";
import { PROVIDER_DEFAULT_PRESETS } from "../../src/providers/defaults";
import { validateDocument, toToml, tomlSource } from "../helpers/config";

/** The empty-separator findings `config validate` reports for `document`, and whether it is valid. */
function emptySeparatorFindings(
  document: Record<string, unknown>,
  presets: Record<string, Record<string, unknown>> = {},
) {
  const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets" } });
  for (const [name, preset] of Object.entries(presets)) {
    runtime.writeFileSync(`/presets/${name}.toml`, toToml(preset));
  }
  const report = validateAuthoredConfig(runtime, tomlSource(document, "/config.toml"));
  return {
    valid: report.valid,
    findings: report.diagnostics.filter((entry) => entry.code === "presentation.separator.empty"),
  };
}

describe("separator validation", () => {
  const EMPTY_SEPARATOR =
    "'separator' is empty and powerline is off, so adjacent widgets will render with nothing between them.";

  function warning(
    path: string,
    source = "/config.toml",
    scope: "global" | `agent:${string}` = "global",
  ): ConfigDiagnostic {
    const code = "presentation.separator.empty";
    return { code, severity: "warning", source, scope, path, message: EMPTY_SEPARATOR };
  }

  test("warns when an empty separator has no powerline caps to stand in", () => {
    expect(
      emptySeparatorFindings({ separator: "", layout: { lines: [[{ type: "model" }]] } }),
    ).toEqual({ valid: true, findings: [warning("$.separator")] });
  });

  test("warns once at the separator when one scope writes it empty and powerline off", () => {
    expect(
      emptySeparatorFindings({ separator: "", powerline: { enabled: false } }).findings,
    ).toEqual([warning("$.separator")]);
  });

  // The built-in powerline preset empties the separator and turns powerline on; a
  // scope that turns powerline off wrote no separator, so only the merged configuration fuses.
  test("warns at the key that turned powerline off beneath the powerline preset's empty separator", () => {
    expect(
      emptySeparatorFindings({ layout: { preset: "powerline" }, powerline: { enabled: false } }),
    ).toEqual({ valid: true, findings: [warning("$.powerline.enabled")] });
  });

  test("names the [powerline] table when it replaces the preset's without saying enabled", () => {
    expect(
      emptySeparatorFindings({ layout: { preset: "powerline" }, powerline: { style: "round" } })
        .findings,
    ).toEqual([warning("$.powerline")]);
  });

  test("names the agent scope that turned powerline off, under that agent", () => {
    expect(
      emptySeparatorFindings({
        layout: { preset: "powerline" },
        agents: { claude: { powerline: { enabled: false } } },
      }).findings,
    ).toEqual([warning("$.agents.claude.powerline.enabled", "/config.toml", "agent:claude")]);
  });

  test("names the preset file whose empty separator decided it", () => {
    expect(
      emptySeparatorFindings({ layout: { preset: "mine" } }, { mine: { separator: "" } }).findings,
    ).toEqual([warning("$.separator", "/presets/mine.toml")]);
  });

  // Both agents render the same preset scope, which claude's order records under
  // `agent:claude`, so the two findings differ only in the scope `config validate` never prints.
  test("reports a preset's empty separator once when global and an agent both select the preset", () => {
    const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets" } });
    runtime.writeFileSync("/presets/mine.toml", toToml({ separator: "" }));
    const report = validateAuthoredConfig(
      runtime,
      tomlSource(
        {
          layout: { preset: "mine" },
          agents: { claude: { layout: { preset: "mine" } } },
        },
        "/config.toml",
      ),
    );
    expect(report.diagnostics).toEqual([warning("$.separator", "/presets/mine.toml")]);
  });

  test("names the separator, once, when an agent's [powerline] leaves powerline off as it was", () => {
    expect(
      emptySeparatorFindings({
        separator: "",
        agents: { claude: { powerline: { enabled: false } } },
      }).findings,
    ).toEqual([warning("$.separator")]);
  });

  test("names the preset file's separator when the [powerline] above it leaves powerline off", () => {
    expect(
      emptySeparatorFindings(
        { layout: { preset: "mine" }, powerline: { enabled: false } },
        { mine: { separator: "" } },
      ).findings,
    ).toEqual([warning("$.separator", "/presets/mine.toml")]);
  });

  test("names the [powerline] that turned powerline off, not a later one that leaves it off", () => {
    expect(
      emptySeparatorFindings({
        layout: { preset: "powerline" },
        powerline: { enabled: false },
        agents: { claude: { powerline: { enabled: false } } },
      }).findings,
    ).toEqual([warning("$.powerline.enabled")]);
  });

  // The [powerline] that turned powerline off decided, whether it sits above or below the scope
  // that wrote the empty separator.
  test("names the [powerline] that turned powerline off when an agent's empty separator sits above it", () => {
    expect(
      emptySeparatorFindings({
        layout: { preset: "powerline" },
        powerline: { enabled: false },
        agents: { claude: { separator: "" } },
      }).findings,
    ).toEqual([warning("$.powerline.enabled")]);
  });

  test("names the [powerline] that turned off the preset's powerline beneath an agent's empty separator", () => {
    const preset = { separator: " - ", powerline: { enabled: true } };
    const config = {
      layout: { preset: "mine" },
      powerline: { enabled: false },
      agents: { claude: { separator: "" } },
    };
    expect(emptySeparatorFindings(config, { mine: preset }).findings).toEqual([
      warning("$.powerline.enabled"),
    ]);

    // Only Claude's render fuses: antigravity keeps the preset's " - ".
    const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets" } });
    runtime.writeFileSync("/presets/mine.toml", toToml(preset));
    const resolve = (agent: string) =>
      resolveAuthoredConfig(
        runtime,
        PROVIDER_DEFAULT_PRESETS,
        agent,
        tomlSource(config, "/config.toml"),
      ).diagnostics;
    expect(resolve("claude")).toEqual([warning("$.powerline.enabled")]);
    expect(resolve("antigravity")).toEqual([]);
  });

  // An errored configuration falls back to defaults, so what it authored never renders.
  test("reports a global scope's error and no warning about the separator it cannot render", () => {
    const runtime = new MockPlatformRuntime();
    const report = validateAuthoredConfig(
      runtime,
      tomlSource({ separator: "", bogus_key: 1 }, "/config.toml"),
    );
    expect(report.valid).toBe(false);
    expect(report.diagnostics.map((entry) => [entry.code, entry.severity])).toEqual([
      ["config.key.unknown", "error"],
    ]);
  });

  test("reports an agent scope's error and no warning while resolving for that agent", () => {
    const runtime = new MockPlatformRuntime();
    const { diagnostics, usedFallback } = resolveAuthoredConfig(
      runtime,
      PROVIDER_DEFAULT_PRESETS,
      "claude",
      tomlSource({ separator: "", agents: { claude: { bogus_key: 1 } } }, "/config.toml"),
    );
    expect(usedFallback).toBe(true);
    expect(diagnostics.map((entry) => [entry.code, entry.severity])).toEqual([
      ["config.key.unknown", "error"],
    ]);
  });

  test("stays quiet when powerline is on, since the cap glyph is the boundary", () => {
    expect(
      emptySeparatorFindings({
        separator: "",
        powerline: { enabled: true },
        layout: { lines: [[{ type: "model" }]] },
      }).findings,
    ).toEqual([]);
    expect(emptySeparatorFindings({ layout: { preset: "powerline" } }).findings).toEqual([]);
    expect(
      emptySeparatorFindings(
        { layout: { preset: "mine" }, powerline: { enabled: true } },
        { mine: { separator: "" } },
      ).findings,
    ).toEqual([]);
  });

  test("stays quiet for a non-empty separator", () => {
    expect(
      emptySeparatorFindings({ separator: " | ", layout: { lines: [[{ type: "model" }]] } })
        .findings,
    ).toEqual([]);
    expect(
      emptySeparatorFindings({
        layout: { preset: "powerline" },
        separator: " | ",
        powerline: { enabled: false },
      }).findings,
    ).toEqual([]);
  });

  test("reports it while resolving only for the agent whose render fuses", () => {
    const source = tomlSource(
      {
        layout: { preset: "powerline" },
        agents: { claude: { powerline: { enabled: false } } },
      },
      "/config.toml",
    );
    const runtime = new MockPlatformRuntime();
    const resolve = (agent: string) =>
      resolveAuthoredConfig(runtime, PROVIDER_DEFAULT_PRESETS, agent, source).diagnostics;

    expect(resolve("claude")).toEqual([
      warning("$.agents.claude.powerline.enabled", "/config.toml", "agent:claude"),
    ]);
    expect(resolve("antigravity")).toEqual([]);
  });

  // A control or bidi code point in authored presentation text is refused; nothing else changes.
  test.each([
    ["an empty separator", { separator: "", powerline: { enabled: true } }],
    ["a box-drawing separator", { separator: " │ " }],
    ["an empty glyph", { theme: { glyphs: { model: "" } } }],
    ["a Nerd Font private-use glyph", { theme: { glyphs: { git: "\ue0a0 " } } }],
    [
      "an emoji glyph holding ZWJ and VS16",
      { theme: { glyphs: { model: "\u{1f441}\ufe0f\u200d\u{1f5e8}\ufe0f" } } },
    ],
  ])("accepts %s as it is", (_label, document) => {
    const result = validateDocument(document);
    expect(result.diagnostics).toEqual([]);
    expect(result.value).toEqual(expect.objectContaining(document));
  });
});

// `validatePreset` runs once per scope that selects the preset, and
// `formatConfigFinding` prints no scope, so each copy would print as the same line.
describe("a preset two scopes select", () => {
  test("reports each of its findings once, under the first scope that selects it", () => {
    const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets" } });
    runtime.writeFileSync("/presets/mine.toml", toToml({ bogus: 1 }));
    const report = validateAuthoredConfig(
      runtime,
      tomlSource(
        {
          layout: { preset: "mine" },
          agents: { claude: { layout: { preset: "mine" } } },
        },
        "/config.toml",
      ),
    );
    expect({ valid: report.valid, diagnostics: report.diagnostics }).toEqual({
      valid: false,
      diagnostics: [
        {
          code: "config.key.unknown",
          severity: "error",
          source: "/presets/mine.toml",
          scope: "global",
          path: "$.bogus",
          message: "Unknown configuration key 'bogus'.",
        },
      ],
    });
  });
});
