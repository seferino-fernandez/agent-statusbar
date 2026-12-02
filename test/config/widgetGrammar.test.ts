import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { NO_COLOR } from "../../src/text/color";
import { ConfigEngine } from "../../src/config/engine";
import { descriptorColor } from "../../src/config/colorTokens";
import { PROVIDER_DEFAULT_PRESETS } from "../../src/providers/defaults";
import { validateWidgetKeys } from "../../src/config/widgetGrammar";
import { validateConfigDocument } from "../../src/config/documentGrammar";
import type { PresentationDiagnostic } from "../../src/config/presentationPrimitives";
import { validateDocument, validateRows, tomlSource } from "../helpers/config";
import type { DocumentFinding } from "../helpers/config";
import { assembleCatalog, getRegisteredWidgetTypes } from "../../src/widgets/catalog";
import { defineWidget } from "../../src/widgets/define";
import { powerlinePreset } from "../../src/presets/data";
import { BUILTIN_THEMES } from "../../src/themes";
import {
  ICON_PACK_NAMES,
  ICON_SLOT_NAMES,
  PALETTE_TOKEN_NAMES,
  THEME_SLOT_NAMES,
} from "../../src/themes/slots";
import { sgrOf } from "../helpers/ansi";

function warningsFor(document: unknown): Array<string> {
  return validateDocument(document)
    .diagnostics.filter((entry) => entry.severity === "warning")
    .map((entry) => entry.message);
}

const source = (value: Record<string, unknown>) => tomlSource(value, "/config.toml");

describe("AuthoredPresentation", () => {
  test("returns normalized descriptors and structured paths through one interface", () => {
    const result = validateRows([["model", "spacer", { type: "cwd", bg: "missing-colour" }]], {
      separator: " | ",
      powerline: { enabled: false },
    });

    expect(result.value?.lines).toEqual([
      [{ type: "model" }, { type: "spacer" }, { type: "cwd", bg: "missing-colour" }],
    ]);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "presentation.color.unknown",
        severity: "warning",
        path: "$.layout.lines[0][2].bg",
      }),
    ]);
  });

  // The descriptor key set is closed: a key the grammar does not have is an error rather than a
  // silent no-op.
  test("rejects a descriptor key outside the closed widget grammar", () => {
    const result = validateRows([[{ type: "model", plugin_option: { nested: true } }]]);

    expect(result.value).toBeNull();
    expect(result.diagnostics).toContainEqual({
      code: "presentation.widget.key.unknown",
      severity: "error",
      path: "$.layout.lines[0][0].plugin_option",
      message: "Unknown widget key 'plugin_option'.",
    });
  });

  test.each(["constructor", "__proto__"])(
    "treats prototype-shaped widget type '%s' as a plain unknown widget",
    (widgetType) => {
      const result = validateRows([[widgetType]]);

      expect(result.value).toBeNull();
      expect(result.diagnostics).toContainEqual({
        code: "presentation.widget.unknown",
        severity: "error",
        path: "$.layout.lines[0][0]",
        message: `Unknown widget '${widgetType}'.`,
      });
    },
  );

  // A table form with any other key reaches the descriptor-key check, which has to look the type up
  // on the catalog as an own property: a prototype-shaped type (`constructor`, `__proto__`) would
  // throw a TypeError instead of reporting the widget. The bare-string form above never reaches
  // that check.
  test.each(["constructor", "__proto__"])(
    "treats prototype-shaped widget type '%s' in a descriptor table as a plain unknown widget",
    async (widgetType) => {
      const result = validateRows([[{ type: widgetType, bold: true }]]);

      expect(result.value).toBeNull();
      expect(result.diagnostics).toContainEqual({
        code: "presentation.widget.unknown",
        severity: "error",
        path: "$.layout.lines[0][0].type",
        message: `Unknown widget '${widgetType}'.`,
      });

      const engine = new ConfigEngine(new MockPlatformRuntime(), PROVIDER_DEFAULT_PRESETS);
      const fallback = await engine.resolve(
        "claude",
        source({ layout: { lines: [[{ type: widgetType, bold: true }]] } }),
      );
      const providerDefault = await engine.resolve("claude", source({}));

      expect(fallback.usedFallback).toBe(true);
      expect(fallback.config.lines).toEqual(providerDefault.config.lines);
    },
  );

  test("reports both the unknown widget and a badly typed key for a typo'd type", () => {
    const result = validateRows([[{ type: "modle", width: "x" }]]);
    const findings = result.diagnostics.filter((entry) =>
      entry.path.startsWith("$.layout.lines[0][0]"),
    );

    expect(findings).toHaveLength(2);
    expect(findings).toContainEqual({
      code: "presentation.widget.unknown",
      severity: "error",
      path: "$.layout.lines[0][0].type",
      message: "Unknown widget 'modle'. Did you mean 'model'?",
    });
  });

  test("rejects negative and fractional widget widths while preserving zero", () => {
    for (const width of [-1, 1.5]) {
      const result = validateRows([[{ type: "context", width }]]);

      expect(result.value).toBeNull();
      expect(result.diagnostics).toContainEqual({
        code: "presentation.widget.value.range",
        severity: "error",
        path: "$.layout.lines[0][0].width",
        message: "Widget key 'width' must be a non-negative integer.",
      });
    }

    const zero = validateRows([[{ type: "context", width: 0 }]]);
    expect(zero.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
  });

  // `format` is real (`cache`, `context`, `cost`, `cwd`, `model`, `pr`, `repo`, and `worktree` all
  // declare it as their own option), but `time` never reads it: `time.ts` always renders `HH:mm`.
  // Accepted silently, the key would validate clean and do nothing.
  test("rejects a key that is another widget's own option as unread rather than unknown", () => {
    const result = validateRows([[{ type: "time", format: "HH:mm" }]]);

    expect(result.value).toBeNull();
    expect(result.diagnostics).toContainEqual({
      code: "presentation.widget.key.unread",
      severity: "error",
      path: "$.layout.lines[0][0].format",
      message: "Widget 'time' does not read 'format'.",
    });
  });

  test("lets usage own reset spelling and validate its members", () => {
    const valid = validateRows([[{ type: "usage", reset: "clock" }]]);
    expect(valid.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);

    const invalid = validateRows([[{ type: "usage", reset: "bogus" }]]);
    expect(invalid.value).toBeNull();
    expect(invalid.diagnostics).toContainEqual({
      code: "presentation.widget.value.enum",
      severity: "error",
      path: "$.layout.lines[0][0].reset",
      message: "usage widget 'reset' must be 'countdown', 'clock', or 'off'.",
    });
  });

  test("still runs the value checks for an option on the widget that declares it", () => {
    const valid = validateRows([[{ type: "context", format: "percent" }]]);
    expect(valid.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);

    const invalid = validateRows([[{ type: "context", format: "nope" }]]);
    expect(invalid.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "presentation.widget.value.enum",
        path: "$.layout.lines[0][0].format",
      }),
    );
  });

  test("leaves a purely global key valid on every widget, declaring or not", () => {
    const result = validateRows([[{ type: "time", bold: true, fg: "cyan", detail: false }]]);

    expect(result.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
  });

  /**
   * Each per-type option diagnostic: the code, path and severity it is consumed by, and the words
   * its message has to carry for the author: the key they wrote, the value refused, and the values
   * they could write instead.
   *
   * An unknown counter is named back as the token the author typed. `nan`, an inline table and a
   * nested array are where `JSON.stringify` would name something that was never in the file.
   */
  const COUNTER_NAMES = [
    "'subagents'",
    "'tasks'",
    "'pending_input'",
    "'artifacts'",
    "'memory'",
    "'rules'",
    "'mcp'",
    "'hooks'",
  ];

  const OPTION_FINDINGS: Array<{
    name: string;
    descriptor: Record<string, unknown>;
    code: PresentationDiagnostic["code"];
    severity: "error" | "warning";
    path: string;
    names: Array<string>;
  }> = [
    {
      name: "git stats",
      descriptor: { type: "git", stats: "nope" },
      code: "presentation.widget.value.enum",
      severity: "error",
      path: "$.layout.lines[0][0].stats",
      names: ["'stats'", "'off'", "'ahead_behind'", "'both'"],
    },
    {
      name: "counters include",
      descriptor: { type: "counters", include: ["nope"] },
      code: "presentation.widget.value.enum",
      severity: "error",
      path: "$.layout.lines[0][0].include[0]",
      names: ["'nope'", ...COUNTER_NAMES],
    },
    {
      name: "cache scope",
      descriptor: { type: "cache", scope: "global" },
      code: "presentation.widget.value.enum",
      severity: "error",
      path: "$.layout.lines[0][0].scope",
      names: ["'scope'", "'request'", "'session'"],
    },
    {
      name: "cache format",
      descriptor: { type: "cache", format: "ratio" },
      code: "presentation.widget.value.enum",
      severity: "error",
      path: "$.layout.lines[0][0].format",
      names: ["'format'", "'summary'", "'hit_rate'", "'read'", "'write'", "'state'"],
    },
    {
      name: "command invocation",
      descriptor: { type: "command" },
      code: "presentation.command.invalid",
      severity: "warning",
      path: "$.layout.lines[0][0]",
      names: ["'command'"],
    },
    {
      name: "script invocation",
      descriptor: { type: "script" },
      code: "presentation.command.invalid",
      severity: "warning",
      path: "$.layout.lines[0][0]",
      names: ["'script'"],
    },
    {
      name: "counters include names a NaN the author wrote as `nan`",
      descriptor: { type: "counters", include: [Number.NaN] },
      code: "presentation.widget.value.enum",
      severity: "error",
      path: "$.layout.lines[0][0].include[0]",
      names: ["'NaN'"],
    },
    {
      name: "counters include names an inline table by its coercion",
      descriptor: { type: "counters", include: [{ a: 1 }] },
      code: "presentation.widget.value.enum",
      severity: "error",
      path: "$.layout.lines[0][0].include[0]",
      names: ["'[object Object]'"],
    },
    {
      name: "counters include names a nested array by its coercion",
      descriptor: { type: "counters", include: [[1, 2]] },
      code: "presentation.widget.value.enum",
      severity: "error",
      path: "$.layout.lines[0][0].include[0]",
      names: ["'1,2'"],
    },
    {
      name: "usage width below zero",
      descriptor: { type: "usage", width: -4 },
      code: "presentation.widget.value.range",
      severity: "error",
      path: "$.layout.lines[0][0].width",
      names: ["'width'"],
    },
    {
      name: "command width fractional",
      descriptor: { type: "command", command: "ls", width: 2.5 },
      code: "presentation.widget.value.range",
      severity: "error",
      path: "$.layout.lines[0][0].width",
      names: ["'width'"],
    },
    {
      name: "cwd depth fractional",
      descriptor: { type: "cwd", depth: 1.5 },
      code: "presentation.widget.value.range",
      severity: "error",
      path: "$.layout.lines[0][0].depth",
      names: ["'depth'"],
    },
    {
      name: "cwd depth zero",
      descriptor: { type: "cwd", depth: 0 },
      code: "presentation.widget.value.range",
      severity: "error",
      path: "$.layout.lines[0][0].depth",
      names: ["'depth'"],
    },
    {
      name: "agents limit below zero",
      descriptor: { type: "agents", limit: -1 },
      code: "presentation.widget.value.range",
      severity: "error",
      path: "$.layout.lines[0][0].limit",
      names: ["'limit'"],
    },
    {
      name: "tools limit fractional",
      descriptor: { type: "tools", limit: 2.5 },
      code: "presentation.widget.value.range",
      severity: "error",
      path: "$.layout.lines[0][0].limit",
      names: ["'limit'"],
    },
    {
      name: "command interval below zero",
      descriptor: { type: "command", command: "ls", interval: -1 },
      code: "presentation.widget.value.range",
      severity: "error",
      path: "$.layout.lines[0][0].interval",
      names: ["'interval'"],
    },
    {
      name: "script timeout_ms below zero",
      descriptor: { type: "script", script: "echo hi", timeout_ms: -50 },
      code: "presentation.widget.value.range",
      severity: "error",
      path: "$.layout.lines[0][0].timeout_ms",
      names: ["'timeout_ms'"],
    },
  ];

  test.each(OPTION_FINDINGS)(
    "reports the $name finding at its path, naming what the author wrote",
    ({ descriptor, code, severity, path, names }) => {
      const found = validateRows([[descriptor]]).diagnostics.filter(
        (entry) => entry.path === path && entry.code === code,
      );

      expect(found.map((entry) => entry.severity)).toEqual([severity]);
      for (const name of names) {
        expect(found[0]?.message).toContain(name);
      }
    },
  );

  /** The exact prose of the command widget's shell-syntax and empty-args findings, and of `inf`. */
  const OPTION_DIAGNOSTICS: Array<{
    name: string;
    descriptor: Record<string, unknown>;
    path: string;
    message: string;
    severity?: "error" | "warning";
  }> = [
    {
      name: "command shell syntax",
      descriptor: { type: "command", command: "gh pr status | head -1" },
      path: "$.layout.lines[0][0]",
      message:
        "command 'gh pr status | head -1' contains shell syntax; use type 'script', or split it into 'command' and 'args'; it will render nothing.",
      severity: "warning",
    },
    {
      name: "command spaced name with an empty args",
      descriptor: { type: "command", command: "echo hello world", args: [] },
      path: "$.layout.lines[0][0].args",
      message:
        "command 'echo hello world' has an empty 'args', so it runs as one executable named 'echo hello world'; remove 'args' to split it on whitespace.",
      severity: "warning",
    },
    {
      name: "counters include names an Infinity the author wrote as `inf`",
      descriptor: { type: "counters", include: [Number.POSITIVE_INFINITY] },
      path: "$.layout.lines[0][0].include[0]",
      message:
        "Unknown counter 'Infinity'. Counters widget 'include' accepts 'subagents', 'tasks', 'pending_input', 'artifacts', 'memory', 'rules', 'mcp', or 'hooks'.",
    },
  ];

  test.each(OPTION_DIAGNOSTICS)(
    "spells the $name diagnostic exactly as the retired hand-written block did",
    ({ descriptor, path, message, severity }) => {
      const diagnostics = validateRows([[descriptor]]).diagnostics;

      expect(diagnostics).toContainEqual({
        code:
          severity === "warning"
            ? "presentation.command.invalid"
            : "presentation.widget.value.enum",
        severity: severity ?? "error",
        path,
        message,
      });
    },
  );

  test("normalizes sorted complete layout breakpoints with structured paths", () => {
    const result = validateDocument({
      layout: {
        lines: [["model"]],
        breakpoints: [
          { min_width: 180, lines: [["model", "cwd"]] },
          { min_width: 100, lines: [["model", "git"]] },
        ],
      },
    });

    expect(result.diagnostics).toEqual([]);
    expect(result.value?.breakpoints?.map((entry) => entry.min_width)).toEqual([100, 180]);
    expect(result.value?.breakpoints?.[0]?.lines[0]?.map((widget) => widget.type)).toEqual([
      "model",
      "git",
    ]);
  });

  test.each([
    [
      "missing base lines",
      { breakpoints: [{ min_width: 140, lines: [["model"]] }] },
      "presentation.breakpoints.base_required",
      "$.layout.breakpoints",
    ],
    [
      "empty breakpoints",
      { lines: [["model"]], breakpoints: [] },
      "presentation.breakpoints.empty",
      "$.layout.breakpoints",
    ],
    [
      "invalid width",
      { lines: [["model"]], breakpoints: [{ min_width: 0, lines: [["model"]] }] },
      "presentation.breakpoints.width.range",
      "$.layout.breakpoints[0].min_width",
    ],
    [
      "duplicate width",
      {
        lines: [["model"]],
        breakpoints: [
          { min_width: 140, lines: [["model"]] },
          { min_width: 140, lines: [["cwd"]] },
        ],
      },
      "presentation.breakpoints.width.duplicate",
      "$.layout.breakpoints[1].min_width",
    ],
    [
      "unknown key",
      { lines: [["model"]], breakpoints: [{ min_width: 140, lines: [["model"]], max_width: 200 }] },
      "presentation.breakpoints.key.unknown",
      "$.layout.breakpoints[0].max_width",
    ],
  ] as const)("rejects %s", (_label, layout, code, path) => {
    const result = validateDocument({ layout });
    expect(result.value).toBeNull();
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code, path }));
  });

  // A fractional width is not a positive integer, and is refused rather than dropped.
  test("rejects a fractional breakpoint width as its one finding", () => {
    const result = validateDocument({
      layout: { lines: [["model"]], breakpoints: [{ min_width: 80.5, lines: [["cwd"]] }] },
    });
    expect(result.value).toBeNull();
    expect(result.diagnostics).toEqual([
      {
        code: "presentation.breakpoints.width.range",
        severity: "error",
        path: "$.layout.breakpoints[0].min_width",
        message: "'min_width' must be a positive integer.",
      },
    ]);
  });

  test("keeps widget width and theme keys synchronized with the JSON schema", () => {
    const schema = JSON.parse(readFileSync(new URL("../../schema.json", import.meta.url), "utf8"));
    const width = schema.$defs.widget.properties.width;
    const theme = schema.$defs.theme;

    expect(width).toEqual({ type: "integer", minimum: 0 });
    // `scope` is `cache`'s own option, so the schema carries the members `cache` declares.
    expect(schema.$defs.widget.properties.scope).toEqual({ enum: ["request", "session"] });
    // Only Claude's agent scope accepts `agent_panel`; Antigravity's does not.
    expect(schema.properties.agents.properties.claude).toEqual({
      $ref: "#/$defs/claude_scope",
    });
    expect(schema.properties.agents.properties.antigravity).toEqual({
      $ref: "#/$defs/scope",
    });
    expect(schema.$defs.claude_scope.properties.agent_panel).toEqual({
      $ref: "#/$defs/agent_panel",
    });
    expect(schema.$defs.scope.properties.agent_panel).toBeUndefined();
    expect(schema.$defs.subagent_widget.properties.type.enum).toEqual([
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
      "spacer",
    ]);
    expect(schema.$defs.breakpoints).toMatchObject({
      type: "array",
      minItems: 1,
      items: {
        required: ["min_width", "lines"],
        properties: { min_width: { type: "integer", minimum: 1 } },
        additionalProperties: false,
      },
    });
    expect(theme.type).toBe("object");
    expect(Object.keys(theme.properties).sort()).toEqual(
      ["name", ...PALETTE_TOKEN_NAMES, "icons", "slots", "glyphs"].sort(),
    );
    expect(theme.additionalProperties).toBe(false);
    // Built-in names are offered, and a custom theme name is still a string the schema accepts.
    expect(theme.properties.name.anyOf).toEqual([
      { enum: ["auto", ...Object.keys(BUILTIN_THEMES)] },
      { type: "string", minLength: 1 },
    ]);
    expect(Object.keys(theme.properties.slots.properties)).toEqual([...THEME_SLOT_NAMES]);
    expect(theme.properties.slots.additionalProperties).toBe(false);
    // `icons` is a pack name only; individual glyphs are `glyphs`, keyed by icon slot.
    expect(theme.properties.icons.anyOf[0].enum).toEqual(
      expect.arrayContaining([...ICON_PACK_NAMES]),
    );
    expect(Object.keys(theme.properties.glyphs.properties)).toEqual([...ICON_SLOT_NAMES]);
    expect(theme.properties.glyphs.additionalProperties).toBe(false);
  });
});

describe("widget type validation", () => {
  test("accepts every type served by the widget registry", async () => {
    for (const type of getRegisteredWidgetTypes()) {
      const result = validateRows([[{ type }]]);

      expect(
        result.diagnostics.filter((entry) => entry.severity === "error"),
        `Expected registered widget '${type}' to pass validation`,
      ).toEqual([]);
    }
  });
});

describe("colour validation", () => {
  test.each(["claude", "antigravity"])(
    "a colour warns on %s exactly when its resolved value renders unstyled",
    async (agent) => {
      const engine = new ConfigEngine(new MockPlatformRuntime(), PROVIDER_DEFAULT_PRESETS);
      const cases: ReadonlyArray<readonly [string, boolean]> = [
        ["ansi256:999", false],
        ["999", false],
        ["color(256)", false],
        ["rgb(300,0,0)", false],
        ["theme.nonexistent", false],
        ["theme.icons", false],
        ["color(12)", true],
        ["rgb (1,2,3)", true],
        ["ansi256:255", true],
        ["color(0)", true],
        ["rgb(255, 255, 255)", true],
        ["theme.model_badge", true],
      ];
      for (const [fg, renders] of cases) {
        const source = tomlSource({ layout: { lines: [[{ type: "model", fg }]] } }, "/config.toml");
        const warnings = (await engine.validate(source)).diagnostics.filter(
          (entry) => entry.code === "presentation.color.unknown",
        );
        const config = (await engine.resolve(agent, source)).config;
        const resolved = descriptorColor(config.lines[0]![0]!.fg, config) ?? NO_COLOR;

        expect({ fg, warnings: warnings.length }).toEqual({ fg, warnings: renders ? 0 : 1 });
        expect({ fg, renders: sgrOf(resolved, "fg") !== "" }).toEqual({ fg, renders });
        expect({ fg, renders: sgrOf(resolved, "bg") !== "" }).toEqual({ fg, renders });
      }
    },
  );

  test("passes the shipped powerline preset, whose bg once resolved to nothing", async () => {
    expect(warningsFor({ ...powerlinePreset, powerline: { enabled: true } })).toEqual([]);
  });
});

function finding(
  code: PresentationDiagnostic["code"],
  key: string,
  message: string,
): PresentationDiagnostic {
  return { code, severity: "error", path: `$.layout.lines[0][0].${key}`, message };
}

const codesAt = (format: unknown) =>
  validateRows([[{ type: "context", format }]])
    .diagnostics.filter((entry) => entry.path === "$.layout.lines[0][0].format")
    .map((entry) => entry.code);

/**
 * A widget's option is a descriptor key because the widget declares it, and for no other reason.
 *
 * Nothing outside the widget's own definition lists `reach`: no shared table, no second copy. The
 * catalog below is the whole statement.
 */
describe("a widget's own option is a descriptor key", () => {
  const toyCatalog = assembleCatalog([
    defineWidget({
      type: "probe",
      render: () => [],
      options: {
        reach: { kind: "number", min: 1, doc: "How far the probe reaches." },
        shade: { kind: "number", doc: "A number here." },
      },
    }),
    defineWidget({
      type: "plain",
      render: () => [],
      options: { shade: { kind: "string", doc: "A string here." } },
    }),
  ]);

  function keyFindings(
    table: Record<string, unknown>,
    widgetType: string | undefined,
  ): Array<PresentationDiagnostic> {
    const diagnostics: Array<PresentationDiagnostic> = [];
    validateWidgetKeys(diagnostics, "$.layout.lines[0][0]", table, widgetType, toyCatalog);
    return diagnostics;
  }

  test("an enum option holds a string, and its members are left to the widget's own check", () => {
    expect(codesAt(3)).toContain("presentation.widget.value.type");
    expect(codesAt("sideways")).toEqual(["presentation.widget.value.enum"]);
  });

  test("each widget's own declaration governs a key two widgets declare differently", () => {
    expect(keyFindings({ shade: "dark" }, "probe")).toEqual([
      finding(
        "presentation.widget.value.type",
        "shade",
        "Widget key 'shade' must be a finite number.",
      ),
    ]);
    expect(keyFindings({ shade: 2 }, "plain")).toEqual([
      finding("presentation.widget.value.type", "shade", "Widget key 'shade' must be a string."),
    ]);
  });

  test("with no known widget, a key takes the type its declaring widgets agree on", () => {
    expect(keyFindings({ reach: "far" }, "nope")).toEqual([
      finding(
        "presentation.widget.value.type",
        "reach",
        "Widget key 'reach' must be a finite number.",
      ),
    ]);
    expect(keyFindings({ reach: "far" }, undefined)).toEqual([
      finding(
        "presentation.widget.value.type",
        "reach",
        "Widget key 'reach' must be a finite number.",
      ),
    ]);
  });

  test("with no known widget, a key its widgets disagree on has no type to be held to", () => {
    expect(keyFindings({ shade: true }, "nope")).toEqual([]);
  });
});

function errorsFor(descriptor: Record<string, unknown>): Array<DocumentFinding> {
  return validateRows([[descriptor]]).diagnostics.filter(
    (entry) => entry.code === "presentation.widget.value.type",
  );
}

/**
 * The descriptor-key grammar's flat type check, one case per `KeySpec.kind`.
 *
 * `FLAT_KEY_KINDS` pairs each kind with the phrase naming what that kind asked for. A wrong pairing
 * is invisible to the type system, because both halves of a row are ordinary values (a predicate
 * and a string), so only a case per kind holds `boolean`'s test beside `boolean`'s phrase.
 *
 * Each case also pins the count at one. `validateWidgetOptions` walks the same descriptor
 * afterwards and deliberately declines to restate a type its `boolean`, `string`, and non-array
 * `string-array` arms would otherwise report a second time, so a duplicate here is a regression in
 * that decision rather than in this one.
 */
describe("the descriptor grammar's type check, per kind", () => {
  test.each([
    ["string", { type: "separator", text: 42 }, "text", "a string"],
    ["number", { type: "cwd", depth: "two" }, "depth", "a finite number"],
    // `Infinity` is a number to `typeof`; the finite check is the half that rejects it.
    [
      "non-finite number",
      { type: "cwd", depth: Number.POSITIVE_INFINITY },
      "depth",
      "a finite number",
    ],
    ["boolean", { type: "cwd", icon: "yes" }, "icon", "a boolean"],
    ["string-array", { type: "command", args: "one" }, "args", "an array of strings"],
    // A real array whose entries are not all strings: the `some` half of the same check.
    ["string-array entry", { type: "command", args: ["one", 2] }, "args", "an array of strings"],
  ] as const)("%s", (_label, descriptor, key, expected) => {
    expect(errorsFor(descriptor)).toEqual([
      {
        code: "presentation.widget.value.type",
        severity: "error",
        path: `$.layout.lines[0][0].${key}`,
        message: `Widget key '${key}' must be ${expected}.`,
      },
    ]);
  });

  test("spells an enum key's members rather than its type", () => {
    expect(validateRows([[{ type: "agents", marker: "sometimes" }]]).diagnostics).toContainEqual({
      code: "presentation.widget.value.enum",
      severity: "error",
      path: "$.layout.lines[0][0].marker",
      message: "Widget key 'marker' must be 'auto', 'always', or 'never'.",
    });
  });

  // A member of the enum is accepted; the test above writes only a non-member.
  test("accepts an enum key's member", () => {
    expect(validateRows([[{ type: "tools", marker: "auto" }]]).diagnostics).toEqual([]);
  });
});

/**
 * One grid entry, read either as a bare type string or as a descriptor table.
 *
 * The findings each form reports, where the two forms agree on the type they store, and that a
 * descriptor table's own findings are all reported. Each pin is a behaviour the shared
 * descriptor-key and colour assertions elsewhere in this file do not reach.
 */
describe("one grid entry, as a bare type or a descriptor table", () => {
  test("spells an empty bare type, a non-widget entry, and a blank table type each their own way", () => {
    expect(validateRows([["   ", 42, { type: "   " }]]).diagnostics).toEqual([
      {
        code: "presentation.widget.type",
        severity: "error",
        path: "$.layout.lines[0][0]",
        message: "Widget type must not be empty.",
      },
      {
        code: "presentation.widget.type",
        severity: "error",
        path: "$.layout.lines[0][1]",
        message: "Widget must be a type string or descriptor object.",
      },
      {
        code: "presentation.widget.type",
        severity: "error",
        path: "$.layout.lines[0][2].type",
        message: "Widget descriptor must contain a non-empty string 'type'.",
      },
    ]);
  });

  test("walks a descriptor table's keys even when its type is missing, not a string, or blank", () => {
    const result = validateRows([[{ bogus: 1 }, { type: 42, bogus: 1 }, { type: "  ", bogus: 1 }]]);

    expect(result.diagnostics.map((entry) => [entry.code, entry.path])).toEqual([
      ["presentation.widget.key.unknown", "$.layout.lines[0][0].bogus"],
      ["presentation.widget.type", "$.layout.lines[0][0].type"],
      ["presentation.widget.key.unknown", "$.layout.lines[0][1].bogus"],
      ["presentation.widget.value.type", "$.layout.lines[0][1].type"],
      ["presentation.widget.key.unknown", "$.layout.lines[0][2].bogus"],
      ["presentation.widget.type", "$.layout.lines[0][2].type"],
    ]);
  });

  test("stores the trimmed type, whichever form named it", () => {
    expect(validateRows([["  model  ", { type: "  cwd " }]]).value?.lines).toEqual([
      [{ type: "model" }, { type: "cwd" }],
    ]);
  });

  test("reports both a descriptor table's unresolvable colour and its bad option value", () => {
    const { diagnostics } = validateRows([[{ type: "usage", fg: "nope", reset: "bogus" }]]);

    expect(diagnostics).toHaveLength(2);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "presentation.color.unknown",
        severity: "warning",
        path: "$.layout.lines[0][0].fg",
      }),
    );
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "presentation.widget.value.enum",
        severity: "error",
        path: "$.layout.lines[0][0].reset",
      }),
    );
  });

  // Neither vocabulary writes a `flex` its author did not: whether a widget absorbs the row's
  // slack is the compositor's rule, and a copy of its answer on the descriptor would be printed by
  // `config show` as if the author had written it.
  test("leaves flex unset in both vocabularies, and keeps a flex the author wrote", () => {
    const document = {
      layout: { lines: [["spacer", { type: "spacer" }, { type: "model", flex: false }]] },
      agents: { claude: { agent_panel: { line: ["spacer", { type: "spacer" }] } } },
    };
    const validation = validateConfigDocument(document, "test", {
      markAuthored: false,
      layoutPreset: () => {},
    });

    expect(validation.diagnostics).toEqual([]);
    expect(validation.scopes.get("global")?.layout?.lines).toEqual([
      [{ type: "spacer" }, { type: "spacer" }, { type: "model", flex: false }],
    ]);
    expect(validation.scopes.get("agent:claude")?.agent_panel?.line).toEqual([
      { type: "spacer" },
      { type: "spacer" },
    ]);
  });

  test("returns a descriptor that shares no value with the table it was read from", () => {
    const include = ["rules"];
    const descriptor = validateRows([[{ type: "counters", include }]]).value?.lines?.[0]?.[0] as
      | Record<string, unknown>
      | undefined;

    expect(descriptor?.include).toEqual(include);
    expect(descriptor?.include).not.toBe(include);
  });
});
