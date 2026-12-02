import { tomlSource } from "../helpers/config";
import { describe, expect, test } from "bun:test";
import { strip, visibleLen } from "../../src/text/ansi";
import { resolveAuthoredConfig, validateAuthoredConfig } from "../../src/config/authoredEngine";
import { resolveTrustedProviderDefault } from "../../src/config/cascade";
import type { Config, WidgetDescriptor } from "../../src/config/types";
import { validatePreset } from "../../src/presets";
import { PROVIDER_DEFAULT_PRESETS } from "../../src/providers/defaults";
import { renderAgentPanelRows } from "../../src/statusline/agentPanel";
import { hudLine } from "../helpers/compose";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { makeWidgetCtx } from "../helpers/widgetContext";

/**
 * Where the flex default lives.
 *
 * A spacer absorbs the row's slack and nothing else does, whatever its `flex` says. That rule is
 * the compositor's (`src/statusline/layout.ts`'s `isSpacer`) and is stated there once. A copy of
 * it on each descriptor would make `config show` print a `flex` nobody wrote, and would let
 * `[widgets.spacer] flex = false` validate while the render ignored it.
 */

/** Every descriptor a resolved configuration can render: the HUD grid, its breakpoints, the task row. */
function renderedDescriptors(config: Config): Array<WidgetDescriptor> {
  return [
    ...config.lines.flat(),
    ...(config.layout?.breakpoints ?? []).flatMap((entry) => entry.lines.flat()),
    ...(config.agentPanel?.line ?? []),
    ...(config.agentPanel?.breakpoints ?? []).flatMap((entry) => entry.line),
  ];
}

const flexed = (descriptors: ReadonlyArray<WidgetDescriptor>): Array<WidgetDescriptor> =>
  descriptors.filter((descriptor) => Object.hasOwn(descriptor, "flex"));

function resolve(content: string, agent: string, runtime = new MockPlatformRuntime()): Config {
  const resolution = resolveAuthoredConfig(
    runtime,
    PROVIDER_DEFAULT_PRESETS,
    agent,
    tomlSource(content, "<spacer-flex>"),
  );
  expect(resolution.diagnostics).toEqual([]);
  expect(resolution.usedFallback).toBe(false);
  return resolution.config;
}

function findings(content: string) {
  return validateAuthoredConfig(new MockPlatformRuntime(), tomlSource(content, "<spacer-flex>"))
    .diagnostics;
}

const SPACER_FLEX = {
  code: "presentation.spacer.flex",
  severity: "error",
  source: "<spacer-flex>",
  message: "A spacer always flexes; 'flex = false' is not allowed.",
} as const;

describe("no descriptor carries a flex nobody wrote", () => {
  for (const agent of Object.keys(PROVIDER_DEFAULT_PRESETS)) {
    test(`${agent}: the default HUD carries only the flex its preset table writes`, () => {
      const runtime = new MockPlatformRuntime();
      const presetName = PROVIDER_DEFAULT_PRESETS[agent as keyof typeof PROVIDER_DEFAULT_PRESETS];
      const trusted = resolveTrustedProviderDefault(agent, presetName, runtime)!;
      // An authored document that sets nothing resolves the same preset the long way round.
      const authored = resolve("# nothing here\n", agent, runtime);

      // The default preset's table writes no flex anywhere.
      expect(renderedDescriptors(trusted).length).toBeGreaterThan(0);
      expect(flexed(renderedDescriptors(trusted))).toEqual([]);
      expect(flexed(renderedDescriptors(authored))).toEqual([]);
    });
  }

  test("a custom preset's rows carry the flex the preset wrote, and no other", () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_PRESETS_DIR", "/presets");
    runtime.writeFileSync(
      "/presets/spaced.toml",
      ["[layout]", 'lines = [["model", "spacer", { type = "cwd", flex = false }]]'].join("\n"),
    );

    const config = resolve('[layout]\npreset = "spaced"\n', "antigravity", runtime);

    expect(config.lines).toEqual([
      [{ type: "model" }, { type: "spacer" }, { type: "cwd", flex: false }],
    ]);
  });
});

describe("flex = false on a spacer is refused", () => {
  test("on a descriptor in the grid, at the key that says it", () => {
    expect(findings('[layout]\nlines = [["model", { type = "spacer", flex = false }]]\n')).toEqual([
      { ...SPACER_FLEX, scope: "global", path: "$.layout.lines[0][1].flex" },
    ]);
  });

  test("on a descriptor in a breakpoint grid", () => {
    expect(
      findings(
        [
          "[layout]",
          'lines = [["model"]]',
          "[[layout.breakpoints]]",
          "min_width = 100",
          'lines = [["model", { type = "spacer", flex = false }]]',
        ].join("\n"),
      ),
    ).toEqual([
      { ...SPACER_FLEX, scope: "global", path: "$.layout.breakpoints[0].lines[0][1].flex" },
    ]);
  });

  test("on a descriptor in Claude's task row", () => {
    expect(
      findings(
        '[agents.claude.agent_panel]\nline = ["status", { type = "spacer", flex = false }]\n',
      ),
    ).toEqual([
      {
        ...SPACER_FLEX,
        scope: "agent:claude",
        path: "$.agents.claude.agent_panel.line[1].flex",
      },
    ]);
  });

  test("whatever case the type is written in, because the vocabulary folds it", () => {
    expect(findings('[layout]\nlines = [[{ type = "Spacer", flex = false }]]\n')).toEqual([
      { ...SPACER_FLEX, scope: "global", path: "$.layout.lines[0][0].flex" },
    ]);
  });

  test("in a preset file, with the code the same mistake gets in config.toml", () => {
    const resolution = validatePreset(
      { layout: { lines: [[{ type: "spacer", flex: false }]] } },
      "/presets/rigid.toml",
    );

    expect(resolution.status).toBe("failed");
    expect(resolution.diagnostics).toEqual([
      {
        code: "presentation.spacer.flex",
        severity: "error",
        source: "/presets/rigid.toml",
        path: "$.layout.lines[0][0].flex",
        message: "A spacer always flexes; 'flex = false' is not allowed.",
      },
    ]);
  });

  test("while flex = true on a spacer, and flex = false on anything else, stay valid", () => {
    expect(
      findings(
        [
          "[layout]",
          'lines = [["spacer", { type = "spacer", flex = true }, { type = "model", flex = false }, { type = "Spacer", flex = true }]]',
          "[widgets.spacer]",
          "flex = true",
          "[widgets.cwd]",
          "flex = false",
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});

const WIDGET_FLEX = {
  code: "presentation.widget.flex",
  severity: "error",
  source: "<spacer-flex>",
} as const;

describe("flex = true on anything but a spacer is refused", () => {
  test("on a descriptor in the grid, at the key that says it, naming the folded type", () => {
    expect(findings('[layout]\nlines = [["model", { type = "CWD", flex = true }]]\n')).toEqual([
      {
        ...WIDGET_FLEX,
        scope: "global",
        path: "$.layout.lines[0][1].flex",
        message: "Only a spacer flexes; 'flex = true' is not allowed on 'cwd'.",
      },
    ]);
  });

  test("on a descriptor in Claude's task row", () => {
    expect(
      findings(
        '[agents.claude.agent_panel]\nline = ["status", { type = "elapsed", flex = true }]\n',
      ),
    ).toEqual([
      {
        ...WIDGET_FLEX,
        scope: "agent:claude",
        path: "$.agents.claude.agent_panel.line[1].flex",
        message: "Only a spacer flexes; 'flex = true' is not allowed on 'elapsed'.",
      },
    ]);
  });

  // What a table with no string `type` is cannot be told, so only its type is reported.
  test("but not on a descriptor whose type is missing or not a string", () => {
    expect(
      findings("[layout]\nlines = [[{ flex = true }, { type = 7, flex = true }]]\n").map(
        (finding) => [finding.code, finding.path],
      ),
    ).toEqual([
      ["presentation.widget.type", "$.layout.lines[0][0].type"],
      ["presentation.widget.value.type", "$.layout.lines[0][1].type"],
    ]);
  });

  test("in a [widgets.<type>] table", () => {
    expect(findings("[widgets.cwd]\nflex = true\n")).toEqual([
      {
        ...WIDGET_FLEX,
        scope: "global",
        path: "$.widgets.cwd.flex",
        message: "Only a spacer flexes; 'flex = true' is not allowed on 'cwd'.",
      },
    ]);
  });
});

describe("the compositor is the one statement of the rule", () => {
  const ctx = makeWidgetCtx();
  const A: WidgetDescriptor = { type: "text", template: "A" };
  const C: WidgetDescriptor = { type: "text", template: "C" };
  const spaced = strip(hudLine([A, { type: "spacer" }, C], ctx, 20, " | "));

  test("a spacer that states no flex flexes", () => {
    expect(spaced).toBe(`A${" ".repeat(18)}C`);
    expect(visibleLen(spaced)).toBe(20);
  });

  // `config validate` refuses this descriptor, but the compositor must not drop the widget's
  // content if one reaches it anyway: only a spacer is a layout instruction.
  test("a widget that is not a spacer renders its content whatever its flex says", () => {
    const flexing = strip(
      hudLine([A, { type: "text", template: "B", flex: true }, C], ctx, 20, " | "),
    );

    expect(flexing).toBe("A | B | C");
  });

  // Both vocabularies accept a widget name in any case. Nothing writes `flex = true` onto a
  // `Spacer`: the grammar folds the type to `spacer` when it reads it, so the compositor's plain
  // comparison sees a spacer.
  test("a HUD `Spacer` the grammar accepted still flexes, with no flex written onto it", () => {
    const config = resolve(
      '[layout]\nlines = [[{ type = "text", template = "A" }, "Spacer", { type = "text", template = "C" }]]\n',
      "antigravity",
    );
    expect(config.lines).toEqual([[A, { type: "spacer" }, C]]);

    expect(strip(hudLine(config.lines[0]!, ctx, 20, " | "))).toBe(spaced);
  });

  // A task-row `Spacer` rendered as a widget would draw nothing and claim no slack. One rule for
  // both vocabularies makes it the spacer its name says it is, as `config validate` treats it.
  test("a task-row `Spacer` flexes exactly as `spacer` does", () => {
    const columns = 60;
    const input = JSON.stringify({
      columns,
      tasks: [
        {
          id: "task-1",
          name: "reviewer",
          type: "code-review",
          status: "running",
          description: "Review",
          startTime: "2026-08-12T12:00:00.000Z",
        },
      ],
    });
    const render = (type: string): string => {
      const config = resolve(
        `color = false\n[agents.claude.agent_panel]\nline = ["status", "${type}", "elapsed"]\n`,
        "claude",
      );
      const content: string = JSON.parse(
        renderAgentPanelRows(input, config, new Date("2026-08-12T12:00:30.000Z")),
      ).content;
      return strip(content);
    };

    expect(visibleLen(render("spacer"))).toBe(columns);
    expect(render("Spacer")).toBe(render("spacer"));
  });
});
