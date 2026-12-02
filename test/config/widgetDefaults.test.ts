import { tomlSource } from "../helpers/config";
import { describe, expect, test } from "bun:test";
import { resolveAuthoredConfig, validateAuthoredConfig } from "../../src/config/authoredEngine";
import { resolveTrustedProviderDefault } from "../../src/config/cascade";
import { descriptorColor, resolveColorToken } from "../../src/config/colorTokens";
import { resolveWidgetDefaults } from "../../src/config/widgetDefaults";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { PROVIDER_DEFAULT_PRESETS } from "../../src/providers/defaults";
import type { Config, ConfigDiagnostic, WidgetDescriptor } from "../../src/config/types";

/**
 * `[widgets.<type>]`: one `key = value` for a tweak, rather than a copy of the whole grid.
 *
 * Every test here names the obligation it pins rather than the mechanism that satisfies it. The
 * mechanism (a symbol-keyed authored-key mark, carried through the fold and stripped by
 * `cascade.ts`'s `applyWidgetDefaults`) is documented where it lives, in `src/config/types.ts`;
 * what the suite is entitled to know about it is that it leaves nothing behind, which is
 * "no descriptor a renderer sees carries the cascade's provenance mark".
 */

function resolve(content: string, agent = "claude"): Config {
  const resolution = resolveAuthoredConfig(
    new MockPlatformRuntime(),
    PROVIDER_DEFAULT_PRESETS,
    agent,
    tomlSource(content, "<widget-defaults>"),
  );
  expect(resolution.usedFallback, `document did not resolve:\n${content}`).toBe(false);
  return resolution.config;
}

function diagnose(
  content: string,
  runtime = new MockPlatformRuntime(),
): ReadonlyArray<ConfigDiagnostic> {
  return validateAuthoredConfig(runtime, tomlSource(content, "<widget-defaults>")).diagnostics;
}

/** Every descriptor the resolved configuration can put on screen, grid and breakpoints alike. */
function gridDescriptors(config: Config): Array<WidgetDescriptor> {
  return [
    ...config.lines.flat(),
    ...(config.layout?.breakpoints ?? []).flatMap((entry) => entry.lines.flat()),
  ];
}

function ofType(config: Config, type: string): Array<WidgetDescriptor> {
  return gridDescriptors(config).filter((descriptor) => descriptor.type === type);
}

const retune = (rows: Array<Array<WidgetDescriptor>>): void => {
  for (const row of rows) {
    for (const descriptor of row) {
      if (descriptor.type === "context") {
        descriptor.style = "compact";
      }
    }
  }
};

/** What the same mistake reads like when it is made on a grid descriptor instead. */
function gridMessage(descriptor: string, key: string): string {
  const found = diagnose(`[layout]\nlines = [[{ type = "context", ${descriptor} }]]\n`).find(
    (entry) => entry.path === `$.layout.lines[0][0].${key}`,
  );
  if (!found) {
    throw new Error(`the grid produced no diagnostic for '${descriptor}'`);
  }
  return found.message;
}

/** A runtime whose preset directory holds `mine.toml`, a grid of the rows given. */
function presetRuntime(lines: string): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets" } });
  runtime.mkdirSync("/presets", { recursive: true });
  runtime.writeFileSync("/presets/mine.toml", `[layout]\nlines = ${lines}\n`);
  return runtime;
}

/** `mine.toml` with a `text` widget between two others. */
const textPreset = (template: string): MockPlatformRuntime =>
  presetRuntime(`[["model", { type = "text", template = "${template}" }, "cwd"]]`);

describe("widget defaults by type", () => {
  test("one key retunes every descriptor of that type and leaves the preset otherwise intact", () => {
    const runtime = new MockPlatformRuntime();
    const trusted = resolveTrustedProviderDefault(
      "claude",
      PROVIDER_DEFAULT_PRESETS.claude,
      runtime,
    );
    if (!trusted) {
      throw new Error("the claude provider default is not a built-in preset");
    }

    const resolved = resolve('[widgets.context]\nstyle = "compact"\n');

    // The whole configuration, with `context.style` and nothing else moved. Written as a
    // transform of the trusted default rather than as a literal so that the day a preset gains a
    // row, this test still says "only that key differs" instead of quietly re-pinning the preset.
    const expected = structuredClone<Config>(trusted);
    retune(expected.lines);
    for (const entry of expected.layout?.breakpoints ?? []) {
      retune(entry.lines);
    }

    expect(resolved).toStrictEqual(expected);
    expect(ofType(resolved, "context").length).toBeGreaterThan(0);
  });

  test("a table for a type the resolved grid never contains is valid and does nothing", () => {
    const runtime = new MockPlatformRuntime();
    const trusted = resolveTrustedProviderDefault(
      "claude",
      PROVIDER_DEFAULT_PRESETS.claude,
      runtime,
    );

    // `battery` is a real HUD widget and is in no built-in row: presence is grid membership,
    // so a table cannot summon it and is not an error for failing to.
    const resolved = resolve("[widgets.battery]\nicon = false\n");

    expect(resolved).toStrictEqual(trusted as Config);
    expect(diagnose("[widgets.battery]\nicon = false\n")).toEqual([]);
  });

  test("the agent table outranks the global table, for that agent alone", () => {
    const document = [
      "[widgets.git]",
      'fg = "accent"',
      "",
      "[agents.claude.widgets.git]",
      'fg = "warning"',
      "",
    ].join("\n");

    const claude = resolve(document, "claude");
    const antigravity = resolve(document, "antigravity");

    const claudeGit = ofType(claude, "git");
    const antigravityGit = ofType(antigravity, "git");
    expect(claudeGit.length).toBeGreaterThan(0);
    expect(antigravityGit.length).toBeGreaterThan(0);

    for (const descriptor of claudeGit) {
      // The descriptor keeps the colour as authored; it resolves at render.
      expect(descriptor.fg).toBe("warning");
    }
    for (const descriptor of antigravityGit) {
      expect(descriptor.fg).toBe("accent");
    }
  });

  test("a key the author wrote on a layout descriptor beats the table; one a preset wrote does not", () => {
    const authored = resolve(
      [
        "[widgets.context]",
        'style = "compact"',
        "",
        "[layout]",
        'lines = [["model", { type = "context", style = "bar" }]]',
        "",
      ].join("\n"),
    );
    const inherited = resolve('[widgets.context]\nstyle = "compact"\n');

    // The same table, the same widget, two provenances: the author's `bar` stands because the
    // author is the more specific voice, and the preset's `bar` yields because the table exists
    // precisely to redirect what a preset contributed.
    expect(ofType(authored, "context").map((descriptor) => descriptor.style)).toEqual(["bar"]);
    for (const descriptor of ofType(inherited, "context")) {
      expect(descriptor.style).toBe("compact");
    }
  });

  test("a global layout descriptor still outranks the agent table", () => {
    const resolved = resolve(
      [
        "[layout]",
        'lines = [[{ type = "context", style = "bar" }]]',
        "",
        "[agents.claude.widgets.context]",
        'style = "compact"',
        "",
      ].join("\n"),
    );

    expect(ofType(resolved, "context").map((descriptor) => descriptor.style)).toEqual(["bar"]);
  });

  // A spacer flexes whatever its `flex` says (the compositor's rule), so a table that tries to
  // switch it off would be a statement the render does not follow. It is refused instead, where it
  // was written; the same table saying `flex = true` says what is true anyway.
  test("[widgets.spacer] flex = false is refused at the key that says it", () => {
    expect(diagnose("[widgets.spacer]\nflex = false\n")).toEqual([
      {
        code: "presentation.spacer.flex",
        severity: "error",
        source: "<widget-defaults>",
        scope: "global",
        path: "$.widgets.spacer.flex",
        message: "A spacer always flexes; 'flex = false' is not allowed.",
      },
    ]);
    expect(diagnose("[agents.claude.widgets.spacer]\nflex = false\n")).toEqual([
      expect.objectContaining({
        code: "presentation.spacer.flex",
        scope: "agent:claude",
        path: "$.agents.claude.widgets.spacer.flex",
      }),
    ]);
    expect(diagnose("[widgets.spacer]\nflex = true\n")).toEqual([]);
  });

  // Only a spacer flexes, so a non-spacer's table can say only `flex = false`, and
  // an author's own `flex` on that type can only agree with it: that the author's key beats the
  // table is pinned on `style` above. What is left to pin for `flex` is where the table reaches.
  test("a flex the table sets reaches only the descriptors of its type", () => {
    const resolved = resolve(
      [
        "[widgets.model]",
        "flex = false",
        "",
        "[layout]",
        'lines = [["model", { type = "model" }, "cwd", "spacer"]]',
        "",
      ].join("\n"),
    );

    // The bare `"model"` and the table `{ type = "model" }` each state one key, `type`, so the
    // table's `flex` reaches them. The `cwd` is another type and gets none. The spacer is given no
    // `flex` at all: it flexes because it is a spacer.
    expect(ofType(resolved, "model").map((descriptor) => descriptor.flex)).toEqual([false, false]);
    expect(ofType(resolved, "cwd")).toEqual([{ type: "cwd" }]);
    expect(ofType(resolved, "spacer")).toEqual([{ type: "spacer" }]);
  });

  test("a breakpoint's descriptors carry a flex only where it was written or inherited", () => {
    const resolved = resolve(
      [
        "[widgets.model]",
        "flex = false",
        "",
        "[layout]",
        'lines = [["cwd"]]',
        "",
        "[[layout.breakpoints]]",
        "min_width = 140",
        'lines = [["model", { type = "spacer" }, { type = "spacer", flex = true }, "cwd"]]',
        "",
      ].join("\n"),
    );

    expect(resolved.layout?.breakpoints?.[0]?.lines[0]).toEqual([
      { type: "model", flex: false },
      { type: "spacer" },
      { type: "spacer", flex: true },
      { type: "cwd" },
    ]);
  });

  test("the table never reaches Claude's native task row", () => {
    const runtime = new MockPlatformRuntime();
    const trusted = resolveTrustedProviderDefault(
      "claude",
      PROVIDER_DEFAULT_PRESETS.claude,
      runtime,
    );

    // `context` is in both vocabularies. The table is scoped to the HUD, so the agent
    // panel's `context` keeps whatever the task-row grammar gave it.
    const resolved = resolve('[widgets.context]\nstyle = "compact"\n');

    expect(resolved.agentPanel).toStrictEqual(trusted!.agentPanel);
  });

  test("no descriptor a renderer sees carries the cascade's provenance mark", () => {
    const resolved = resolve(
      [
        "[widgets.context]",
        'style = "compact"',
        "",
        "[layout]",
        'lines = [["model", { type = "context", style = "bar" }], ["spacer"]]',
        "",
        "[[layout.breakpoints]]",
        "min_width = 140",
        'lines = [["cwd"]]',
        "",
      ].join("\n"),
    );

    const carriers = [
      ...gridDescriptors(resolved),
      ...(resolved.agentPanel ? [resolved.agentPanel.line].flat() : []),
    ].filter((descriptor) => Object.getOwnPropertySymbols(descriptor).length > 0);

    expect(carriers).toEqual([]);
    // `structuredClone` drops symbol-keyed properties, so a resolved configuration that survives
    // a round trip unchanged is one that had nothing symbol-keyed worth keeping.
    expect(structuredClone(resolved)).toStrictEqual(resolved);
  });

  describe("diagnostics", () => {
    test("an unregistered type gets the grid's own unknown-widget sentence", () => {
      expect(diagnose("[widgets.nonsense]\nicon = true\n")).toEqual([
        expect.objectContaining({
          code: "presentation.widget.unknown",
          severity: "error",
          path: "$.widgets.nonsense",
        }),
      ]);
      expect(diagnose("[widgets.nonsense]\nicon = true\n")[0]!.message).toMatch(
        /^Unknown widget 'nonsense'\.( Did you mean '.+'\?)?$/,
      );
    });

    test("a task-row widget is named as the wrong vocabulary, not as a typo", () => {
      expect(diagnose("[widgets.status]\nicon = true\n")).toEqual([
        expect.objectContaining({
          code: "presentation.widgets.task_row",
          severity: "error",
          path: "$.widgets.status",
          message: "Widget defaults cover HUD widgets only; 'status' is a task-row widget.",
        }),
      ]);
    });

    test("'type' inside an entry is refused by the heading that already named it", () => {
      expect(diagnose('[widgets.context]\ntype = "cwd"\n')).toEqual([
        expect.objectContaining({
          code: "presentation.widgets.key.type",
          severity: "error",
          path: "$.widgets.context.type",
          message: "'type' cannot be set in [widgets.context]; the table names the type.",
        }),
      ]);
    });

    test("an unknown descriptor key reads byte-for-byte as it does in the grid", () => {
      const diagnostics = diagnose("[widgets.context]\nnonsense = 1\n");

      expect(diagnostics).toEqual([
        expect.objectContaining({
          code: "presentation.widget.key.unknown",
          severity: "error",
          path: "$.widgets.context.nonsense",
          message: "Unknown widget key 'nonsense'.",
        }),
      ]);
      expect(diagnostics[0]!.message).toBe(gridMessage("nonsense = 1", "nonsense"));
    });

    test("an out-of-range value reads byte-for-byte as it does in the grid", () => {
      const diagnostics = diagnose("[widgets.context]\nwidth = -1\n");

      expect(diagnostics).toEqual([
        expect.objectContaining({
          code: "presentation.widget.value.range",
          severity: "error",
          path: "$.widgets.context.width",
          message: "Widget key 'width' must be a non-negative integer.",
        }),
      ]);
      expect(diagnostics[0]!.message).toBe(gridMessage("width = -1", "width"));
    });

    test("cwd depth = 0 is refused as an out-of-range value", () => {
      expect(diagnose("[widgets.cwd]\ndepth = 0\n")).toEqual([
        expect.objectContaining({
          code: "presentation.widget.value.range",
          severity: "error",
          path: "$.widgets.cwd.depth",
          message: "Widget key 'depth' must be an integer of at least 1.",
        }),
      ]);
    });

    // `format` belongs to `cache`, `context`, `cost`, `cwd`, `model`, `pr`, `repo`, and
    // `worktree`; `time` never reads it. The table version of the same mistake has to read the
    // same as the grid's, so the comparison is inlined rather than routed through `gridMessage`,
    // which always names `context`.
    test("an option belonging to another widget is unread, byte-for-byte as it is in the grid", () => {
      const diagnostics = diagnose('[widgets.time]\nformat = "HH:mm"\n');

      expect(diagnostics).toEqual([
        expect.objectContaining({
          code: "presentation.widget.key.unread",
          severity: "error",
          path: "$.widgets.time.format",
          message: "Widget 'time' does not read 'format'.",
        }),
      ]);

      const grid = diagnose('[layout]\nlines = [[{ type = "time", format = "HH:mm" }]]\n').find(
        (entry) => entry.path === "$.layout.lines[0][0].format",
      );
      if (!grid) {
        throw new Error("the grid produced no diagnostic for 'format = \"HH:mm\"'");
      }
      expect(diagnostics[0]!.message).toBe(grid.message);
    });

    test("usage reset accepts its clock spelling while other widgets reject it as unread", () => {
      expect(diagnose('[widgets.usage]\nreset = "clock"\n')).toEqual([]);
      expect(diagnose('[widgets.time]\nreset = "clock"\n')).toEqual([
        expect.objectContaining({
          code: "presentation.widget.key.unread",
          severity: "error",
          path: "$.widgets.time.reset",
          message: "Widget 'time' does not read 'reset'.",
        }),
      ]);
    });

    test("a non-table 'widgets', and a non-table entry, each say which shape was expected", () => {
      expect(diagnose('widgets = "context"\n')).toEqual([
        expect.objectContaining({
          code: "presentation.widgets.type",
          severity: "error",
          path: "$.widgets",
          message: "'widgets' must be a table of widget types.",
        }),
      ]);
      expect(diagnose('[widgets]\ncontext = "compact"\n')).toEqual([
        expect.objectContaining({
          code: "presentation.widgets.type",
          severity: "error",
          path: "$.widgets.context",
          message: "[widgets.context] must be a table.",
        }),
      ]);
    });

    test("an agent-scope table reports under the agent's own path", () => {
      expect(diagnose("[agents.claude.widgets.context]\nnonsense = 1\n")).toEqual([
        expect.objectContaining({
          code: "presentation.widget.key.unknown",
          severity: "error",
          scope: "agent:claude",
          path: "$.agents.claude.widgets.context.nonsense",
          message: "Unknown widget key 'nonsense'.",
        }),
      ]);
    });

    test("two headings for one type merge key by key, and the author is told they did", () => {
      // TOML rejects an exact repeat of a heading, so only a case slip can reach this. The first
      // table's `fg` must survive the second table's `bold`: the failure this pins is the silent
      // drop, not the merge.
      const document = [
        "[widgets.Context]",
        'fg = "palette.accent"',
        "",
        "[widgets.context]",
        "bold = true",
        "",
      ].join("\n");

      expect(diagnose(document)).toEqual([
        expect.objectContaining({
          code: "presentation.widgets.duplicate",
          severity: "warning",
          path: "$.widgets.context",
          message:
            "[widgets.context] is set more than once in this scope; entries are merged, later keys win.",
        }),
      ]);

      const resolved = resolve(document);
      for (const descriptor of ofType(resolved, "context")) {
        expect(descriptor.bold).toBe(true);
        expect(descriptorColor(descriptor.fg, resolved)).toEqual(
          resolveColorToken("palette.accent", resolved),
        );
      }
    });

    test("a later heading's own key wins over the earlier heading's", () => {
      const resolved = resolve(
        [
          "[widgets.Context]",
          'style = "bar"',
          "",
          "[widgets.context]",
          'style = "compact"',
          "",
        ].join("\n"),
      );

      for (const descriptor of ofType(resolved, "context")) {
        expect(descriptor.style).toBe("compact");
      }
    });

    test("a fragment does not trigger a cross-field check that only a whole descriptor can fail", () => {
      // `command`'s check asks whether the executable/script pair is coherent. A table that sets
      // only `interval` has not made it incoherent; the descriptor in the grid still supplies it,
      // and the check judges the descriptor they merge into.
      expect(diagnose("[widgets.command]\ninterval = 30\n")).toEqual([]);
      expect(
        diagnose(
          '[layout]\nlines = [[{ type = "command", command = "echo hi" }]]\n\n[widgets.command]\ninterval = 30\n',
        ),
      ).toEqual([]);
    });

    describe("the widget's own check, on the descriptor a table merged", () => {
      test("a template typo in [widgets.text] reads as the same typo written in the grid", () => {
        const runtime = textPreset("T:{model.name}");
        const report = validateAuthoredConfig(
          runtime,
          tomlSource(
            '[layout]\npreset = "mine"\n\n[widgets.text]\ntemplate = "T:{model.shrot}"\n',
            "<widget-defaults>",
          ),
        );
        const inline = diagnose('[layout]\npreset = "mine"\n', textPreset("T:{model.shrot}"));

        expect(inline).toEqual([
          expect.objectContaining({
            code: "presentation.command.invalid",
            severity: "warning",
            path: "$.layout.lines[0][1].template",
          }),
        ]);
        expect(report.valid).toBe(true);
        expect(report.diagnostics).toEqual([
          expect.objectContaining({
            code: "presentation.command.invalid",
            severity: "warning",
            source: "<widget-defaults>",
            scope: "global",
            path: "$.widgets.text.template",
            message: inline[0]!.message,
          }),
        ]);
      });

      test("a table that repairs a preset's descriptor withdraws the preset's finding", () => {
        expect(
          diagnose(
            '[layout]\npreset = "mine"\n\n[widgets.text]\ntemplate = "T:{model.short}"\n',
            textPreset("T:{model.shrot}"),
          ),
        ).toEqual([]);
      });

      test("a grid command whose 'command' the table supplies is not warned about", () => {
        const grid = '[layout]\nlines = [[{ type = "command" }]]\n';

        // Without the table the descriptor renders nothing, and says so.
        expect(diagnose(grid)).toEqual([
          expect.objectContaining({
            code: "presentation.command.invalid",
            severity: "warning",
            path: "$.layout.lines[0][0]",
          }),
        ]);
        expect(diagnose(`${grid}\n[widgets.command]\ncommand = "echo hi"\n`)).toEqual([]);
      });

      test("a repair reaches a breakpoint's descriptor where it was written, not where it sorts", () => {
        // Written widest first, so the 40-column breakpoint sorts to index 0 and is written at 1.
        const grid = [
          "[layout]",
          'lines = [["model"]]',
          "breakpoints = [",
          '  { min_width = 80, lines = [["model"]] },',
          '  { min_width = 40, lines = [["model", { type = "command" }]] },',
          "]",
          "",
        ].join("\n");

        expect(diagnose(grid)).toEqual([
          expect.objectContaining({
            code: "presentation.command.invalid",
            path: "$.layout.breakpoints[1].lines[0][1]",
          }),
        ]);
        expect(diagnose(`${grid}\n[widgets.command]\ncommand = "echo hi"\n`)).toEqual([]);
      });

      test("a repair only one agent's table makes leaves the warning standing for the other", () => {
        const grid = '[layout]\nlines = [[{ type = "command" }]]\n';
        expect(diagnose(`${grid}\n[agents.claude.widgets.command]\ncommand = "echo hi"\n`)).toEqual(
          [
            expect.objectContaining({
              code: "presentation.command.invalid",
              path: "$.layout.lines[0][0]",
            }),
          ],
        );
      });

      test("a fault no descriptor of the type receives is not reported: presence is grid membership", () => {
        expect(
          diagnose(
            '[layout]\nlines = [["model"]]\n\n[widgets.text]\ntemplate = "T:{model.shrot}"\n',
          ),
        ).toEqual([]);
      });

      test("a template the author wrote on the descriptor outranks the table's, so the table's is moot", () => {
        expect(
          diagnose(
            '[layout]\nlines = [[{ type = "text", template = "T:{model.name}" }]]\n\n[widgets.text]\ntemplate = "T:{model.shrot}"\n',
          ),
        ).toEqual([]);
      });

      test("a fault the check names no field for lands on the table key that brought it, once", () => {
        // Two preset descriptors, inherited and so redirected, each made to run shell syntax.
        const runtime = presetRuntime(
          '[[{ type = "command", command = "date" }], [{ type = "command", command = "whoami" }]]',
        );
        const diagnostics = diagnose(
          '[layout]\npreset = "mine"\n\n[agents.claude.widgets.command]\ncommand = "date | wc"\n',
          runtime,
        );
        expect(diagnostics).toEqual([
          expect.objectContaining({
            code: "presentation.command.invalid",
            severity: "warning",
            scope: "agent:claude",
            path: "$.agents.claude.widgets.command.command",
          }),
        ]);
        expect(diagnostics[0]!.message).toStartWith("command 'date | wc' contains shell syntax");
      });
    });
  });
});

/**
 * `[widgets.<type>]`, one heading at a time, straight through `resolveWidgetDefaults`.
 *
 * The cases above hold WidgetDefaults' obligations through the whole configuration. These pin
 * what a whole document does not reach: the suggestion an unknown heading is
 * offered, the headings a duplicate is counted against, and that an entry's findings are all reported.
 */
describe("widget defaults, heading by heading", () => {
  test("offers the nearest HUD widget to a heading that names none", () => {
    expect(resolveWidgetDefaults({ contxt: {} }).diagnostics).toEqual([
      {
        code: "presentation.widget.unknown",
        severity: "error",
        path: "$.widgets.contxt",
        message: "Unknown widget 'contxt'. Did you mean 'context'?",
      },
    ]);
  });

  test("counts a heading whose entry is not a table toward a later duplicate", () => {
    expect(
      resolveWidgetDefaults({ context: "x", Context: { style: "compact" } }).diagnostics,
    ).toEqual([
      {
        code: "presentation.widgets.type",
        severity: "error",
        path: "$.widgets.context",
        message: "[widgets.context] must be a table.",
      },
      {
        code: "presentation.widgets.duplicate",
        severity: "warning",
        path: "$.widgets.Context",
        message:
          "[widgets.Context] is set more than once in this scope; entries are merged, later keys win.",
      },
    ]);
  });

  test("reports both an entry's unresolvable colour and its bad option value", () => {
    const { diagnostics } = resolveWidgetDefaults({ usage: { fg: "nope", reset: "bogus" } });

    expect(diagnostics).toHaveLength(2);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "presentation.color.unknown",
        severity: "warning",
        path: "$.widgets.usage.fg",
      }),
    );
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "presentation.widget.value.enum",
        severity: "error",
        path: "$.widgets.usage.reset",
      }),
    );
  });

  test("refuses 'type' in an entry and still walks the entry's other keys", () => {
    const { diagnostics } = resolveWidgetDefaults({ context: { type: "x", bogus: 1 } });

    expect(diagnostics).toHaveLength(2);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "presentation.widgets.key.type",
        path: "$.widgets.context.type",
      }),
    );
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "presentation.widget.key.unknown",
        path: "$.widgets.context.bogus",
      }),
    );
  });

  test("returns defaults that share no value with the entry they were read from", () => {
    const include = ["rules"];
    const defaults = resolveWidgetDefaults({ counters: { include } }).value;

    expect(defaults).toEqual({ counters: { include: ["rules"] } });
    expect(defaults?.counters?.include).not.toBe(include);
  });
});
