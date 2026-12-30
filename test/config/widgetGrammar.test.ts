import { describe, expect, test } from "bun:test";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { NO_COLOR } from "../../src/text/color";
import { ConfigEngine } from "../../src/config/engine";
import { descriptorColor } from "../../src/config/colorTokens";
import { PROVIDER_DEFAULT_PRESETS } from "../../src/providers/defaults";
import { validateWidgetKeys } from "../../src/config/widgetGrammar";
import type { PresentationDiagnostic } from "../../src/config/presentationPrimitives";
import { validateDocument, validateRows, tomlSource } from "../helpers/config";
import type { DocumentFinding } from "../helpers/config";
import { assembleCatalog } from "../../src/widgets/catalog";
import { defineWidget } from "../../src/widgets/define";
import { sgrOf } from "../helpers/ansi";

const source = (value: Record<string, unknown>) => tomlSource(value, "/config.toml");

describe("AuthoredPresentation", () => {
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

  test("returns a descriptor that shares no value with the table it was read from", () => {
    const include = ["rules"];
    const descriptor = validateRows([[{ type: "counters", include }]]).value?.lines?.[0]?.[0] as
      | Record<string, unknown>
      | undefined;

    expect(descriptor?.include).toEqual(include);
    expect(descriptor?.include).not.toBe(include);
  });
});
