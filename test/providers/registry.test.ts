import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { strip, visibleLen } from "../../src/text/ansi";
import type { ConfigSource } from "../../src/config/types";
import { ProviderRegistry } from "../../src/providers/registry";
import type { AgentType } from "../../src/providers/types";
import { tomlSource } from "../helpers/config";
import { createWorkingDir, documentedPayload, testdata } from "../helpers/fixtures";
import type { ExecFileSyncOptions, PlatformRuntime } from "../../src/platform/platformRuntime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { antigravityProvider } from "../../src/providers/antigravity";
import { claudeProvider } from "../../src/providers/claude";
import { COLLECTORS } from "../../src/providers/collectors";
import type { CollectorContext, CollectorTable } from "../../src/providers/collectors";
import { publishGitStatus } from "../helpers/readings";
import type { HudSnapshot } from "../../src/providers/snapshot";
import { text } from "../../src/text/styled";
import { defaultIcons } from "../../src/themes";
import { WIDGETS, assembleCatalog } from "../../src/widgets/catalog";
import { defineWidget } from "../../src/widgets/define";
import type { WidgetRenderContext } from "../../src/widgets/types";

/** The render clock a direct `createSnapshot` call is handed, as the registry would hand it. */
const NOW = new Date("2026-08-10T12:00:00.000Z");

function source(document: Record<string, unknown>): ConfigSource {
  return tomlSource(document);
}

const antigravity = JSON.stringify({
  product: "antigravity",
  agent_state: "working",
  model: { display_name: "Gemini 2.5 Pro" },
  workspace: { project_dir: "/work/agy" },
  vcs: { type: "git" },
  terminal_width: 160,
});

const claude = JSON.stringify({
  cost: { total_cost_usd: 0.12, total_duration_ms: 2000 },
  model: { display_name: "Claude Sonnet 4.6" },
  workspace: { project_dir: "/work/claude" },
});

/** A runtime whose `AGENT_STATUSBAR_COLUMNS` is `width`: how a Claude render here is given its width. */
const runtimeAt = (width: number, env: Record<string, string> = {}) =>
  new MockPlatformRuntime({ env: { AGENT_STATUSBAR_COLUMNS: String(width), ...env } });

/**
 * The input and runtime that render `payload` at `width` columns. An Antigravity payload carries
 * the width as its own `terminal_width`; a Claude payload has no such field, so its runtime
 * carries the width. With no `agent`, the payload's shape decides, by
 * `antigravityProvider.metadata.matches`, the first pass of `selectProvider`
 * (`src/providers/registry.ts`).
 */
function sized(
  payload: Record<string, unknown>,
  width: number,
  agent?: AgentType,
): { input: string; runtime: MockPlatformRuntime } {
  const isAntigravity =
    agent === undefined ? antigravityProvider.metadata.matches(payload) : agent === "antigravity";
  return isAntigravity
    ? {
        input: JSON.stringify({ ...payload, terminal_width: width }),
        runtime: new MockPlatformRuntime(),
      }
    : { input: JSON.stringify(payload), runtime: runtimeAt(width) };
}

const renderLine = async (payload: Record<string, unknown>) => {
  const { input, runtime } = sized(payload, 200);
  return strip(await new ProviderRegistry({ runtime }).render({ input }));
};

const withoutContext = (payload: Record<string, unknown>) => {
  const { context_window: _context, ...rest } = payload;
  return rest;
};

const percentOf = (
  provider: typeof claudeProvider,
  payload: Record<string, unknown>,
): number | undefined => provider.createSnapshot(payload, NOW)?.contextPercent;

const usageOf = (model: Record<string, unknown>, quota: Record<string, unknown>) =>
  antigravityProvider.createSnapshot({ product: "antigravity", model, quota }, NOW)?.usage;

/** Renders one widget type through the registry, capturing the context it was drawn with. */
async function captureContext(
  type: string,
  runtime: MockPlatformRuntime,
  payload: Record<string, unknown>,
): Promise<WidgetRenderContext> {
  let captured: WidgetRenderContext | undefined;
  const probeCatalog = assembleCatalog(
    Object.entries(WIDGETS).map(([name, definition]) =>
      name === type
        ? defineWidget({
            ...definition,
            render: (_widget, context) => {
              captured = context;
              return [text("probe")];
            },
          })
        : definition,
    ),
  );
  const rendered = await new ProviderRegistry({ runtime, catalog: probeCatalog }).render({
    input: JSON.stringify(payload),
    configSource: source({ color: false, layout: { lines: [[type]] } }),
  });
  expect(rendered).toBe("probe");
  return captured!;
}

const renderCounters = async (agent: AgentType, icons: string) => {
  const runtime = agent === "claude" ? runtimeAt(160) : new MockPlatformRuntime();
  runtime.mkdirSync("/work/repo", { recursive: true });
  runtime.writeFileSync("/work/repo/CLAUDE.md", "# Claude");
  runtime.writeFileSync(
    "/mock/home/.gemini/config/mcp_config.json",
    JSON.stringify({ mcpServers: { a: {}, b: {}, c: {} } }),
  );
  const input =
    agent === "claude"
      ? {
          model: { display_name: "Claude Sonnet 4.6" },
          workspace: { current_dir: "/work/repo" },
          mcp_servers: { a: {}, b: {} },
        }
      : {
          product: "antigravity",
          model: { display_name: "Gemini 2.5 Pro" },
          workspace: { current_dir: "/work/repo" },
          terminal_width: 160,
          mcp_servers: { a: {}, b: {} },
        };
  return strip(
    await new ProviderRegistry({ runtime }).render({
      input: JSON.stringify(input),
      agent,
      configSource: source({
        color: false,
        theme: { icons },
        layout: { lines: [["counters"]] },
      }),
    }),
  );
};

const renderEffort = async (payload: Record<string, unknown>) => {
  const { input, runtime } = sized(payload, 200);
  return strip(
    await new ProviderRegistry({ runtime }).render({
      input,
      configSource: source({
        color: false,
        theme: { icons: "none" },
        layout: { lines: [["model", { type: "text", template: "{effort}" }]] },
      }),
    }),
  );
};

const renderCost = async (payload: Record<string, unknown>) => {
  const { input, runtime } = sized(payload, 200);
  return strip(
    await new ProviderRegistry({ runtime }).render({
      input,
      configSource: source({
        color: false,
        theme: { icons: "none" },
        layout: {
          lines: [
            [
              { type: "cost", format: "money" },
              { type: "text", template: "{cost.usd}" },
            ],
          ],
        },
      }),
    }),
  );
};

const renderMode = async (payload: Record<string, unknown>) =>
  strip(
    await new ProviderRegistry({
      runtime: new MockPlatformRuntime(),
    }).render({
      input: JSON.stringify({
        product: "antigravity",
        model: { display_name: "Gemini 3.7 Flash (High)" },
        agent_state: "idle",
        terminal_width: 200,
        ...payload,
      }),
      configSource: source({
        color: false,
        theme: { icons: "none" },
        layout: { lines: [["execution_mode"]] },
      }),
    }),
  );

const renderVim = async (payload: Record<string, unknown>) =>
  strip(
    await new ProviderRegistry({
      runtime: new MockPlatformRuntime(),
    }).render({
      input: JSON.stringify({
        product: "antigravity",
        model: { display_name: "Gemini 3.7 Flash (High)" },
        agent_state: "idle",
        terminal_width: 200,
        ...payload,
      }),
      configSource: source({
        color: false,
        theme: { icons: "none" },
        layout: { lines: [["vim"]] },
      }),
    }),
  );

const renderDefault = async (
  agent: "claude" | "antigravity",
  payload: Record<string, unknown>,
  width: number,
) => {
  const { input, runtime } = sized(payload, width, agent);
  return strip(
    await new ProviderRegistry({ runtime }).render({
      agent,
      input,
      configSource: source({ color: false, theme: { icons: "none" } }),
    }),
  );
};

const renderWith = async (layout: Record<string, unknown>, width = 200) =>
  await new ProviderRegistry({
    runtime: new MockPlatformRuntime(),
  }).render({
    input: JSON.stringify({
      product: "antigravity",
      model: { display_name: "Gemini 3.7 Flash (High)" },
      agent_state: "idle",
      terminal_width: width,
    }),
    configSource: source({ color: false, theme: { icons: "none" }, layout }),
  });

async function selectedBy(input: string): Promise<string> {
  return strip(
    await new ProviderRegistry({ runtime: new MockPlatformRuntime() }).render({
      input,
    }),
  );
}

const inputAt = (terminalWidth: number) =>
  JSON.stringify({
    product: "antigravity",
    model: { display_name: "Gemini Responsive" },
    workspace: { current_dir: "/repo" },
    terminal_width: terminalWidth,
  });

/**
 * The default HUD for `payload`, rendered on a fixed clock under `env` plus
 * `AGENT_STATUSBAR_GIT_BRANCH=main`, which `branchOf` (`src/workspace/gitInfo.ts`) reads as the branch.
 */
async function renderUnder(
  agent: AgentType,
  payload: Record<string, unknown>,
  env: Record<string, string>,
): Promise<string> {
  const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_GIT_BRANCH: "main", ...env } });
  runtime.setNow(NOW);
  return strip(
    await new ProviderRegistry({ runtime }).render({
      agent,
      input: JSON.stringify(payload),
      configSource: source({ color: false, theme: { icons: "none" } }),
    }),
  );
}

/** The visible width of the widest row of `rendered`. */
const widest = (rendered: string) =>
  Math.max(...rendered.split("\n").map((row) => visibleLen(row)));

describe("ProviderRegistry render lifecycle", () => {
  test.each([
    ["antigravity", antigravity, "2.5 Pro"],
    ["claude", claude, "Sonnet 4.6"],
  ] as const)("renders %s statusline through one public seam", async (_agent, input, expected) => {
    const rendered = await new ProviderRegistry({ runtime: runtimeAt(160) }).render({
      input,
    });
    expect(strip(rendered)).toContain(expected);
  });

  test("forced known provider bypasses detection and still normalizes the wire object", async () => {
    const registry = new ProviderRegistry({ runtime: new MockPlatformRuntime() });
    const rendered = await registry.render({
      input: JSON.stringify({ model: { display_name: "Gemini Forced" } }),
      agent: "antigravity",
      configSource: source({ color: false, layout: { lines: [["model"]] } }),
    });
    expect(rendered).toContain("Forced");
  });

  // The separator draws authored text, so neither way of authoring it puts the OSC on the line.
  test.each([
    [
      "a descriptor's text",
      {
        layout: { lines: [["model", { type: "separator", text: "|\u001b]0;SEP\u0007|" }, "cost"]] },
      },
    ],
    [
      "[widgets.separator] text",
      {
        layout: { lines: [["model", "separator", "cost"]] },
        widgets: { separator: { text: "|\u001b]0;SEP\u0007|" } },
      },
    ],
  ] as const)(
    "strips a control sequence out of %s on Claude's status line",
    async (_form, document) => {
      const rendered = await new ProviderRegistry({ runtime: runtimeAt(160) }).render({
        agent: "claude",
        input: claude,
        configSource: source({ color: false, ...document }),
      });
      expect(rendered).toContain(" │ || │ ");
      expect(rendered).not.toContain("\u001b");
      expect(rendered).not.toContain("\u0007");
      expect(rendered).not.toContain("SEP");
    },
  );

  test("passes widgets a deeply frozen camelCase snapshot without raw wire fields", async () => {
    let captured: HudSnapshot | undefined;
    // A second catalog, not a write into the shared one: `model` keeps its priority, its needs
    // and its slots; only `render` differs, and only for the registry handed this catalog.
    const probeCatalog = assembleCatalog(
      Object.entries(WIDGETS).map(([type, definition]) =>
        type === "model"
          ? defineWidget({
              ...definition,
              render: (_widget, context) => {
                captured = context.snapshot;
                return [text("probe")];
              },
            })
          : definition,
      ),
    );

    const rendered = await new ProviderRegistry({
      runtime: new MockPlatformRuntime(),
      catalog: probeCatalog,
    }).render({
      agent: "antigravity",
      input: JSON.stringify({
        model: { display_name: "Gemini Contract" },
        context_window: {
          total_input_tokens: 25,
          current_usage: { cache_read_input_tokens: 10 },
        },
        workspace: { current_dir: "/work/contract", added_dirs: ["/work/extra"] },
        prompt_id: "550e8400-e29b-41d4-a716-446655440000",
        quota: { "gemini-5h": { remaining_fraction: 0.75, reset_in_seconds: 90 } },
      }),
      configSource: source({ color: false, layout: { lines: [["model"]] } }),
    });

    expect(rendered).toBe("probe");
    expect(captured).toBeDefined();
    expect(Object.isFrozen(captured!)).toBe(true);
    expect(Object.isFrozen(captured!.model!)).toBe(true);
    expect(Object.isFrozen(captured!.contextWindow!)).toBe(true);
    expect(Object.isFrozen(captured!.contextWindow!.currentUsage!)).toBe(true);
    expect(Object.isFrozen(captured!.workspace!)).toBe(true);
    expect(Object.isFrozen(captured!.workspace!.addedDirs!)).toBe(true);
    expect(Object.isFrozen(captured!.usage!)).toBe(true);
    expect(Object.isFrozen(captured!.usage![0]!)).toBe(true);
    expect(captured!.model?.displayName).toBe("Gemini Contract");
    expect(captured!.contextWindow?.currentUsage?.cacheReadInputTokens).toBe(10);
    expect(captured!.workspace?.addedDirs).toEqual(["/work/extra"]);
    expect(captured!.usage?.[0]).toMatchObject({ label: "5h", usedPercent: 25 });
    expect(captured as Record<string, unknown>).not.toHaveProperty("context_window");
    expect(captured!.model as Record<string, unknown>).not.toHaveProperty("display_name");
    expect(captured!.workspace as Record<string, unknown>).not.toHaveProperty("current_dir");
    expect(captured!.usage![0] as unknown as Record<string, unknown>).not.toHaveProperty(
      "remaining_fraction",
    );
  });

  test("renders a rich Claude wire document through the registry", async () => {
    const rendered = strip(
      await new ProviderRegistry({ runtime: runtimeAt(160) }).render({
        input: JSON.stringify({
          model: { id: "claude-sonnet", display_name: "Claude 3.7 Sonnet" },
          cost: { total_cost_usd: 0.1234, total_duration_ms: 123_000 },
          context_window: {
            total_input_tokens: 45_000,
            context_window_size: 200_000,
            used_percentage: 23.75,
          },
          rate_limits: {
            five_hour: { used_percentage: 15 },
            seven_day: { used_percentage: 42 },
          },
          effort: { level: "high" },
          fast_mode: true,
          thinking: { enabled: true },
          vim: { mode: "NORMAL" },
        }),
        configSource: source({
          color: false,
          theme: { icons: "none" },
          layout: { lines: [["model", "cost", "usage", "context", "flags", "vim"]] },
        }),
      }),
    );

    expect(rendered).toContain("3.7 Sonnet · high");
    expect(rendered).toContain("$0.12 │ 2m 3s");
    expect(rendered).toContain("5h █");
    expect(rendered).toContain("15%");
    expect(rendered).toContain("7d: 42%");
    expect(rendered).toContain("24%");
    expect(rendered).toContain("FAST");
    expect(rendered).toContain("THINKING");
    expect(rendered).toContain("VIM: NORMAL");
  });

  test("bounds context and time-window usage percentages before rendering", async () => {
    const rendered = strip(
      await new ProviderRegistry({ runtime: runtimeAt(160) }).render({
        input: JSON.stringify({
          model: { display_name: "Claude Sonnet 4.6" },
          context_window: { used_percentage: 123 },
          rate_limits: {
            five_hour: { used_percentage: -7 },
            seven_day: { used_percentage: 142 },
          },
        }),
        configSource: source({
          color: false,
          theme: { icons: "none" },
          layout: { lines: [["usage", "context"]] },
        }),
      }),
    );

    expect(rendered).toContain("5h ░░░░░░░░░░ 0%");
    expect(rendered).toContain("7d ██████████ 100%");
    expect(rendered).toContain("Context ██████████ 100%");
  });

  describe("a payload with no context reading", () => {
    const claudeDocumented = documentedPayload("claude");
    const antigravityDocumented = documentedPayload("antigravity");

    test.each([
      ["Claude", claudeProvider, claudeDocumented, { context_window_size: 200_000 }],
      [
        "Antigravity",
        antigravityProvider,
        antigravityDocumented,
        { context_window_size: 1_048_576, total_output_tokens: 0, current_usage: null },
      ],
    ] as const)(
      "%s leaves contextPercent undefined and draws no Context",
      async (_name, provider, withReading, noReading) => {
        for (const payload of [
          withoutContext(withReading),
          { ...withReading, context_window: noReading },
        ]) {
          expect(provider.createSnapshot(payload, NOW)?.contextPercent).toBeUndefined();
          const rendered = await renderLine(payload);
          expect(rendered).not.toBe("agent-statusbar");
          expect(rendered).not.toContain("Context");
        }
        // The payload itself carries a reading and still draws it.
        expect(await renderLine(withReading)).toContain("Context");
      },
    );

    test("a genuine 0 used_percentage from Antigravity is still a reading", async () => {
      // used_percentage 0, total_input_tokens 0, current_usage null, and a window size.
      const empty = {
        ...antigravityDocumented,
        context_window: {
          ...(antigravityDocumented.context_window as Record<string, unknown>),
          used_percentage: 0,
          total_input_tokens: 0,
          current_usage: null,
        },
      };
      expect(antigravityProvider.createSnapshot(empty, NOW)?.contextPercent).toBe(0);
      expect(await renderLine(empty)).toContain("Context ░░░░░░░░░░ 0%");
    });
  });

  describe("the shared context percentage rule", () => {
    const providers = [
      ["Claude", claudeProvider],
      ["Antigravity", antigravityProvider],
    ] as const;

    test.each([
      [-3, 0],
      [123, 100],
    ] as const)("used_percentage %p gives %p through both adapters", (usedPercentage, expected) => {
      for (const [_name, provider] of providers) {
        expect(percentOf(provider, { context_window: { used_percentage: usedPercentage } })).toBe(
          expected,
        );
      }
    });

    test("one context_window prints the same percentage, bar and {context.percent} on both", async () => {
      // used_percentage 74.6 rounds to 75, the medium-high tier; the token ratio says 60, the
      // medium tier, so deriving either from the token ratio would print a different number or
      // colour. On both providers, a percentage off the token ratio counts against an unstated
      // effective / auto-compact window, so neither prints `/1M` beside the percentage.
      const context_window = {
        total_input_tokens: 600_000,
        context_window_size: 1_000_000,
        used_percentage: 74.6,
      };
      const render = async (payload: Record<string, unknown>) => {
        const { input, runtime } = sized({ ...payload, context_window }, 160);
        return await new ProviderRegistry({ runtime }).render({
          input,
          configSource: source({
            color: true,
            theme: { icons: "none" },
            layout: {
              lines: [
                ["context"],
                [{ type: "context", style: "percent" }],
                [{ type: "text", template: "{context.percent}" }],
              ],
            },
          }),
        });
      };

      const claudeRendered = await render({
        cost: {},
        model: { display_name: "Claude Sonnet 4.6" },
      });
      const antigravityRendered = await render({
        product: "antigravity",
        model: { display_name: "Gemini 2.5 Pro" },
      });

      expect(claudeRendered).toContain("\x1b[");
      expect(antigravityRendered).toBe(claudeRendered);
      expect(strip(claudeRendered).split("\n")).toEqual([
        "Context ████████░░ 75% (600k)",
        "Context 75%",
        "75",
      ]);
    });
  });

  test("Claude leaves usage absent for missing and garbage rate_limits wire fields", () => {
    expect(claudeProvider.createSnapshot({ cost: {} }, NOW)?.usage).toBeUndefined();
    expect(
      claudeProvider.createSnapshot(
        {
          cost: {},
          rate_limits: {
            five_hour: { used_percentage: "15" },
            seven_day: null,
            spend_limit: { used_percentage: Number.NaN },
          },
        },
        NOW,
      )?.usage,
    ).toBeUndefined();
  });

  test("Antigravity leaves usage absent for missing and garbage quota wire fields", () => {
    const base = { product: "antigravity", model: { display_name: "Gemini 2.5 Pro" } };
    expect(antigravityProvider.createSnapshot(base, NOW)?.usage).toBeUndefined();
    expect(
      antigravityProvider.createSnapshot(
        {
          ...base,
          quota: {
            "gemini-5h": { remaining_fraction: "0.5" },
            "gemini-weekly": { remaining_fraction: Number.POSITIVE_INFINITY },
            malformed: "bucket",
          },
        },
        NOW,
      )?.usage,
    ).toBeUndefined();
  });

  describe("Antigravity binds the running model's quota family and no other bucket", () => {
    // Every family's buckets, each at a distinct used percentage so a borrowed bucket shows.
    const allFamilies = {
      "3p-5h": { remaining_fraction: 0.9 },
      "3p-weekly": { remaining_fraction: 0.8 },
      "gemini-5h": { remaining_fraction: 0.7 },
      "gemini-weekly": { remaining_fraction: 0.6 },
    };

    test("a model whose id or display name says gemini, in any case, reads the gemini-* buckets", () => {
      const gemini = [
        { label: "5h", usedPercent: 30, resetsAt: undefined },
        { label: "wk", usedPercent: 40, resetsAt: undefined },
      ];
      expect(usageOf({ display_name: "Gemini 3.7 Flash (High)" }, allFamilies)).toEqual(gemini);
      expect(usageOf({ id: "GEMINI-3.7-flash", display_name: "Flash" }, allFamilies)).toEqual(
        gemini,
      );
    });

    test("any other model reads the 3p-* buckets", () => {
      expect(usageOf({ display_name: "Claude Sonnet 4.6" }, allFamilies)).toEqual([
        { label: "5h", usedPercent: 10, resetsAt: undefined },
        { label: "wk", usedPercent: 20, resetsAt: undefined },
      ]);
    });

    test("a window the family lacks is absent rather than borrowed from the other family", () => {
      const { "gemini-5h": _absent, ...withoutGemini5h } = allFamilies;
      expect(usageOf({ display_name: "Gemini 3.7 Flash (High)" }, withoutGemini5h)).toEqual([
        { label: "wk", usedPercent: 40, resetsAt: undefined },
      ]);
    });

    test("a bucket marked disabled: true is an absent window, even with a valid fraction", () => {
      const disabled5h = {
        ...allFamilies,
        "gemini-5h": { remaining_fraction: 0.7, disabled: true },
      };
      expect(usageOf({ display_name: "Gemini 3.7 Flash (High)" }, disabled5h)).toEqual([
        { label: "wk", usedPercent: 40, resetsAt: undefined },
      ]);
    });

    test("a non-boolean disabled is absence, not truthiness", () => {
      for (const disabled of ["true", 1]) {
        expect(
          usageOf(
            { display_name: "Gemini 3.7 Flash (High)" },
            {
              ...allFamilies,
              "gemini-5h": { remaining_fraction: 0.7, disabled },
            },
          ),
        ).toEqual([
          { label: "5h", usedPercent: 30, resetsAt: undefined },
          { label: "wk", usedPercent: 40, resetsAt: undefined },
        ]);
      }
    });

    test("a remaining_amount bucket without remaining_fraction is an absent window", () => {
      // The docs give no total beside remaining_amount, so no used percentage can be derived.
      const amountOnly = {
        ...allFamilies,
        "gemini-5h": { remaining_amount: 120 },
      };
      expect(usageOf({ display_name: "Gemini 3.7 Flash (High)" }, amountOnly)).toEqual([
        { label: "wk", usedPercent: 40, resetsAt: undefined },
      ]);
    });

    test("a quota with neither family's buckets binds no usage", () => {
      // Ids that name the model, a bare window or another vendor: none is a family bucket.
      const unrelated = {
        "gemini-3.7-flash-high": { remaining_fraction: 0.5 },
        weekly: { remaining_fraction: 0.5 },
        "claude-5h": { remaining_fraction: 0.5 },
      };
      expect(usageOf({ display_name: "Gemini 3.7 Flash (High)" }, unrelated)).toBeUndefined();
      expect(usageOf({ display_name: "Claude Sonnet 4.6" }, unrelated)).toBeUndefined();
    });

    test("an unknown model binds no family, so both families' buckets go unread", () => {
      // No `model`, an empty `model`, empty-string fields, and whitespace-only fields: none of
      // these names a model, so none picks a family.
      expect(
        antigravityProvider.createSnapshot({ product: "antigravity", quota: allFamilies }, NOW)
          ?.usage,
      ).toBeUndefined();
      expect(usageOf({}, allFamilies)).toBeUndefined();
      expect(usageOf({ id: "", display_name: "" }, allFamilies)).toBeUndefined();
      expect(usageOf({ id: " " }, allFamilies)).toBeUndefined();
      expect(usageOf({ display_name: "\t" }, allFamilies)).toBeUndefined();
      expect(usageOf({ id: " ", display_name: "\t" }, allFamilies)).toBeUndefined();
    });
  });

  describe("the model label skips a display name that is blank or only control characters", () => {
    const adapters = [
      ["Claude", claudeProvider, { cost: { total_cost_usd: 0 } }, "claude-opus-4", "Claude"],
      [
        "Antigravity",
        antigravityProvider,
        { product: "antigravity", agent_state: "idle" },
        "gemini-3-flash",
        "Gemini",
      ],
    ] as const;
    // Each of these is truthy on the wire and sanitizes to nothing, so none names the model.
    const unusable = [
      ["blank", "  "],
      ["an escape sequence alone", "\u001b[0m"],
    ] as const;
    const labelOf = async (
      adapter: (typeof adapters)[number][1],
      base: Record<string, unknown>,
      model: Record<string, unknown>,
    ) => adapter.createSnapshot({ ...base, model }, NOW)?.modelLabel;

    for (const [provider, adapter, base, id] of adapters.filter(([name]) => name === "Claude")) {
      test.each(unusable)(
        `${provider} falls through to the id when the display name is %s`,
        async (_name, displayName) => {
          expect(await labelOf(adapter, base, { id, display_name: displayName })).toBe(id);
        },
      );
    }

    for (const [provider, adapter, base, , productName] of adapters) {
      test.each(unusable.filter(([name]) => name === "blank"))(
        `${provider} falls back to ${productName} when the id is %s too`,
        async (_name, unusableId) => {
          expect(await labelOf(adapter, base, { id: unusableId, display_name: "\u001b[0m" })).toBe(
            productName,
          );
          expect(await labelOf(adapter, base, { id: unusableId, display_name: "  " })).toBe(
            productName,
          );
        },
      );
    }
  });

  test("Antigravity carries model.effort onto the snapshot's effort level", () => {
    // Why the badge stays out of it: `normalizeAntigravity` in src/providers/antigravity.ts.
    const base = { product: "antigravity", model: { display_name: "Gemini 3.7 Flash (High)" } };
    expect(
      antigravityProvider.createSnapshot(
        {
          ...base,
          model: { ...base.model, effort: "high" },
        },
        NOW,
      )?.effort,
    ).toEqual({ level: "high" });

    // Absence and a non-string are the same statement: the payload named no effort.
    expect(antigravityProvider.createSnapshot(base, NOW)?.effort).toBeUndefined();
    expect(
      antigravityProvider.createSnapshot({ ...base, model: { ...base.model, effort: 3 } }, NOW)
        ?.effort,
    ).toBeUndefined();
    expect(
      antigravityProvider.createSnapshot({ ...base, model: "flash" }, NOW)?.effort,
    ).toBeUndefined();
  });

  test("Antigravity carries cost.total_usd onto the snapshot's session spend", () => {
    // Where this shape comes from and why `subagent_usd` is read by nothing:
    // `normalizeAntigravity` in `src/providers/antigravity.ts`. Reverse either decision there, not
    // here.
    const base = { product: "antigravity", model: { display_name: "Gemini 3.7 Flash (High)" } };
    expect(
      antigravityProvider.createSnapshot(
        {
          ...base,
          cost: { total_usd: 0.4213, subagent_usd: 0.02 },
        },
        NOW,
      )?.cost,
    ).toEqual({ totalCostUsd: 0.4213 });

    // Absence, a non-object `cost` and a non-number total are the same statement: the payload named
    // no spend. This is also what the HUD does if the documented shape is wrong.
    expect(antigravityProvider.createSnapshot(base, NOW)?.cost).toBeUndefined();
    expect(antigravityProvider.createSnapshot({ ...base, cost: 0.42 }, NOW)?.cost).toBeUndefined();
    expect(
      antigravityProvider.createSnapshot({ ...base, cost: { total_usd: "0.42" } }, NOW)?.cost,
    ).toBeUndefined();
  });

  test("Antigravity prefers parseable reset_time and falls back to reset_in_seconds from the render clock", () => {
    const snapshot = antigravityProvider.createSnapshot(
      {
        product: "antigravity",
        model: { display_name: "Gemini 2.5 Pro" },
        quota: {
          "gemini-5h": {
            remaining_fraction: 2,
            reset_time: "not-a-date",
            reset_in_seconds: 90,
          },
          "gemini-weekly": {
            remaining_fraction: -1,
            reset_time: "2026-08-12T14:00:00.000Z",
            reset_in_seconds: 1,
          },
        },
      },
      NOW,
    );

    expect(snapshot?.usage).toEqual([
      { label: "5h", usedPercent: 0, resetsAt: NOW.getTime() + 90_000 },
      { label: "wk", usedPercent: 100, resetsAt: Date.parse("2026-08-12T14:00:00.000Z") },
    ]);
  });

  describe("one render clock", () => {
    /** A clock that moves a second on every read, so a second read anywhere in a render shows. */
    class SteppingClockRuntime extends MockPlatformRuntime {
      reads = 0;

      override now(): Date {
        return new Date(NOW.getTime() + 1000 * this.reads++);
      }
    }

    test("an Antigravity reset_in_seconds bucket resets on the clock the widgets measure from", async () => {
      const runtime = new SteppingClockRuntime();
      const context = await captureContext("usage", runtime, {
        product: "antigravity",
        model: { display_name: "Gemini 2.5 Pro" },
        quota: { "gemini-5h": { remaining_fraction: 0.5, reset_in_seconds: 90 } },
      });

      expect(runtime.reads, "the render must read a clock that would move").toBeGreaterThan(0);
      expect(context.snapshot.usage?.[0]?.resetsAt).toBe(context.now.getTime() + 90_000);
    });

    test("the transcript scan dates an untimestamped record at the render clock", async () => {
      const transcriptPath = "/transcripts/render-clock.jsonl";
      const runtime = new SteppingClockRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: "/cache" } });
      const record = {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a" } }],
        },
      };
      runtime.writeFileSync(transcriptPath, `${JSON.stringify(record)}\n`);

      const context = await captureContext("tools", runtime, {
        cost: {},
        model: { display_name: "Claude Sonnet 4.6" },
        transcript_path: transcriptPath,
      });

      expect(runtime.reads, "the render must read a clock that would move").toBeGreaterThan(0);
      expect(context.readings.activity?.tools.map((tool) => tool.startTime)).toEqual([context.now]);
    });
  });

  test("renders rich Antigravity facts including normalized usage and scalar counters", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.setNow(new Date("2026-08-10T12:00:00.000Z"));
    // The branch and its dirty marker come from the repository and its published `git status`
    // reading: the payload's `vcs` block carries neither.
    runtime.mkdirSync("/repo", { recursive: true });
    runtime.mkdirSync("/repo/.git", { recursive: true });
    runtime.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/main\n");
    runtime.setExecResponse(
      "git",
      "# branch.oid abcdef\n# branch.head main\n1 .M N... 100644 100644 100644 abc abc file\n",
    );
    expect((await publishGitStatus("/repo", runtime))?.isDirty).toBe(true);
    const rendered = strip(
      await new ProviderRegistry({
        runtime,
      }).render({
        input: JSON.stringify({
          product: "antigravity",
          model: { display_name: "Gemini 2.5 Pro" },
          plan_tier: "Google AI Pro",
          agent_state: "working",
          context_window: { total_input_tokens: 100, context_window_size: 1000 },
          quota: {
            "gemini-5h": { remaining_fraction: 0.6, reset_in_seconds: 3600 },
            "gemini-weekly": { remaining_fraction: 0.2, reset_in_seconds: 7200 },
          },
          sandbox: { enabled: true },
          tool_confirmation_pending: true,
          cycle_mode: "plan",
          workspace: { current_dir: "/repo" },
          vcs: { type: "git" },
          subagents: [{ name: "one" }, { name: "two" }],
          // No observed payload sends `background_tasks[]` or `artifacts[]`, so the adapter reads
          // neither: `Tasks` and `Arts` below come from `task_count` and `artifact_count` and
          // from nothing else.
          task_count: 3,
          pending_input_count: 2,
          artifact_count: 4,
          terminal_width: 200,
        }),
        configSource: source({
          color: false,
          theme: { icons: "none" },
          layout: {
            lines: [
              ["model", "usage", "sandbox", "tool_confirmation", "execution_mode", "git"],
              ["counters"],
            ],
          },
        }),
      }),
    );

    expect(rendered).toContain("2.5 Pro · Pro");
    expect(rendered).toContain("5h ████░░░░░░ 40%");
    expect(rendered).toContain("wk ████████░░ 80%");
    expect(rendered).toContain("[SB]");
    expect(rendered).toContain("[CONFIRM]");
    expect(rendered).toContain("[Plan]");
    expect(rendered).toContain("main*");
    expect(rendered).toContain("Subs:2  Tasks:3  Inbox:2  Arts:4");
  });

  test("a payload's mcp_servers key is ignored: the MCP count comes only from disk", async () => {
    // No wire sends `mcp_servers`, so a payload carrying one must not move the count. The
    // settings file holds three servers, and the payload's two must not be the figure shown.
    expect(await renderCounters("antigravity", "none")).toContain("3 MCPs");
    expect(await renderCounters("antigravity", "ascii")).toContain("[mcp] 3");
    const claudeText = await renderCounters("claude", "none");
    expect(claudeText).toContain("CLAUDE.md");
    expect(claudeText).not.toContain("MCPs");
    expect(claudeText).not.toContain("2 MCPs");
    expect(await renderCounters("claude", "ascii")).not.toContain("[mcp]");
  });

  test("product: 'antigravity' never collides with Claude auto-detection even with Claude-like keys", async () => {
    const runtime = new MockPlatformRuntime();
    const registry = new ProviderRegistry({ runtime });
    const rendered = await registry.render({
      input: JSON.stringify({
        product: "antigravity",
        model: { id: "gemini-4-neon-high", display_name: "Gemini Neon (High)" },
        effort: { level: "high" },
        fast_mode: true,
        output_style: { name: "concise" },
        agent_state: "working",
      }),
      configSource: source({
        color: false,
        theme: { icons: "none" },
        layout: { lines: [["model", "agent_state"]] },
      }),
    });
    expect(rendered).toBe("Neon High │ Working");
  });

  test("Orchestrator (Carbon) binds gemini quota, renders Orch Carbon without truncation, and Ultra gets tier icon", async () => {
    const runtime = new MockPlatformRuntime();
    const registry = new ProviderRegistry({ runtime });
    const rendered = await registry.render({
      input: JSON.stringify({
        product: "antigravity",
        model: { display_name: "Orchestrator (Carbon)" },
        plan_tier: "Google AI Ultra",
        quota: {
          "gemini-5h": { remaining_fraction: 0.7 },
          "3p-5h": { remaining_fraction: 0.1 },
        },
      }),
      configSource: source({
        color: false,
        theme: { icons: "unicode" },
        layout: { lines: [["model", "usage"]] },
      }),
    });
    expect(rendered).toContain("Orch Carbon · ★ Ultra");
    expect(rendered).toContain("30%");
    expect(rendered).not.toContain("90%");
  });

  test("the effort template field renders on both providers; only Claude's badge shows it", async () => {
    // The shared badge is "model with effort or tier"; Antigravity picks the tier. The `{effort}`
    // field reads the same snapshot fact whichever provider is running, which is the point.
    expect(
      await renderEffort({
        product: "antigravity",
        model: { display_name: "Gemini 3.7 Flash (High)", effort: "high" },
        plan_tier: "Google AI Pro",
      }),
    ).toBe("3.7 Flash High · Pro │ high");

    expect(
      await renderEffort({
        model: { display_name: "Claude 3.7 Sonnet" },
        effort: { level: "high" },
      }),
    ).toBe("3.7 Sonnet · high │ high");

    // The same field off the documented payload with its plan tier deleted: the badge carries no
    // qualifier at all while `{effort}` still reads the payload's `model.effort`.
    const { plan_tier: _tier, ...untiered } = documentedPayload("antigravity");
    expect(await renderEffort(untiered)).toBe("Neon Med │ medium");
  });

  test("session spend renders on both providers from each provider's own spelling", async () => {
    // Antigravity nests the session total under `cost.total_usd`, Claude sends
    // `cost.total_cost_usd`, and both land on `HudSnapshot.cost.totalCostUsd`, so the widget and
    // the `{cost.usd}` field each name one fact whichever provider is running.
    expect(
      await renderCost({
        product: "antigravity",
        model: { display_name: "Gemini 3.7 Flash (High)" },
        cost: { total_usd: 0.4213, subagent_usd: 0.02 },
      }),
    ).toBe("$0.42 │ $0.42");

    expect(
      await renderCost({
        model: { display_name: "Claude 3.7 Sonnet" },
        cost: { total_cost_usd: 1.5 },
      }),
    ).toBe("$1.50 │ $1.50");

    // A payload with no `cost` at all, which the docs omit until a cost is reported, stays empty
    // rather than rendering a zero the CLI never claimed.
    const { cost: _cost, ...costless } = documentedPayload("antigravity");
    expect(await renderCost(costless)).toBe("");
  });

  // Claude Code 2.1.211: `cost.total_cost_usd` resets to $0 when `/clear` starts a new session;
  // before, the total carried over. So spend is not monotonic, and nothing may keep a high-water
  // mark or subtract one reading from the last. Both renders share one runtime, so a persisted
  // Reading would be in reach of the second.
  test("2.1.211: spend that resets to zero on /clear renders $0.00, not the pre-/clear total", async () => {
    const runtime = runtimeAt(200);
    const renderCost = async (payload: Record<string, unknown>) =>
      strip(
        await new ProviderRegistry({ runtime }).render({
          input: JSON.stringify(payload),
          agent: "claude",
          configSource: source({
            color: false,
            theme: { icons: "none" },
            layout: {
              lines: [
                [
                  { type: "cost", format: "money" },
                  { type: "text", template: "{cost.usd}" },
                ],
              ],
            },
          }),
        }),
      );
    const fixture = { ...documentedPayload("claude"), cost: { total_cost_usd: 1.8472 } } as const;
    const afterClear = {
      ...fixture,
      session_id: "00000000-0000-4000-8000-000000000002",
      cost: { total_cost_usd: 0 },
    } as const;

    expect(await renderCost(fixture)).toBe("$1.85 │ $1.85");
    expect(await renderCost(afterClear)).toBe("$0.00 │ $0.00");
  });

  test("reads the execution mode Antigravity actually sends as cycle_mode", async () => {
    // The Antigravity statusline docs name `cycle_mode`, which
    // `src/providers/wireNormalization.ts normalizeSharedSnapshot` reads.
    expect(await renderMode({ cycle_mode: "accept-edits" })).toContain("[Accept-Edits]");
    expect(await renderMode({ cycle_mode: "auto" })).toContain("[Auto]");
    expect(await renderMode({ cycle_mode: "plan" })).toContain("[Plan]");
    // The default mode arrives as no `cycle_mode` at all and stays unrendered.
    expect(await renderMode({})).not.toContain("[");
    // The documented name is never sent, so it is not read.
    expect(await renderMode({ execution_mode: "plan" })).not.toContain("[");
  });

  test("renders the Vim mode badge for Antigravity, not just Claude", async () => {
    expect(await renderVim({ vim: { mode: "NORMAL" } })).toContain("VIM: NORMAL");
    expect(await renderVim({ vim: { mode: "VISUAL LINE" } })).toContain("VIM: VISUAL LINE");
    // Vim editing is off by default, so the badge stays absent rather than rendering empty.
    expect(await renderVim({})).not.toContain("VIM");
  });

  test("the default HUD keeps the Vim mode through degradation on the documented payloads", async () => {
    // Whole documented payloads, so cwd, context and usage compete with the badge for the row.
    const claude = documentedPayload("claude");
    const antigravity = { ...documentedPayload("antigravity"), vim: { mode: "INSERT" } };

    const cases = [
      ["claude", claude, "VIM: NORMAL"],
      ["antigravity", antigravity, "VIM: INSERT"],
    ] as const;
    for (const [agent, payload, badge] of cases) {
      for (const width of [60, 79, 80, 120]) {
        expect(await renderDefault(agent, payload, width), `${agent} at ${width}`).toContain(badge);
      }
      const { vim: _vim, ...withoutVim } = payload;
      expect(await renderDefault(agent, withoutVim, 120), agent).not.toContain("VIM");
    }

    // A crowded 80-column identity row: a 47-character cwd basename pushes the row past the width.
    const longDir = `/home/user/${"a-very-long-project-directory-name-for-testing".padEnd(47, "x")}`;
    const crowded = {
      ...claude,
      cwd: longDir,
      workspace: { ...(claude.workspace as Record<string, unknown>), current_dir: longDir },
    };
    expect(await renderDefault("claude", crowded, 80), "crowded identity row").toContain(
      "VIM: NORMAL",
    );
  });

  describe("only an Antigravity payload's terminal_width sets the width", () => {
    test("a Claude payload's terminal_width is ignored, so AGENT_STATUSBAR_COLUMNS decides", async () => {
      // Claude Code sends no `terminal_width`, so this one is a key the Claude provider must not read.
      const claude = documentedPayload("claude");
      const carrying = { ...claude, terminal_width: 40 };

      const rendered = await renderUnder("claude", carrying, { AGENT_STATUSBAR_COLUMNS: "120" });

      expect(rendered).toBe(
        await renderUnder("claude", claude, { AGENT_STATUSBAR_COLUMNS: "120" }),
      );
      expect(rendered).toBe(await renderUnder("claude", carrying, { COLUMNS: "120" }));
      expect(widest(rendered)).toBeGreaterThan(40);
    });

    test("an Antigravity payload's terminal_width wins over AGENT_STATUSBAR_COLUMNS", async () => {
      const antigravity = documentedPayload("antigravity");

      const narrow = await renderUnder(
        "antigravity",
        { ...antigravity, terminal_width: 40 },
        { AGENT_STATUSBAR_COLUMNS: "120" },
      );

      expect(widest(narrow)).toBeLessThanOrEqual(40);
      expect(narrow).not.toBe(
        await renderUnder(
          "antigravity",
          { ...antigravity, terminal_width: 120 },
          { AGENT_STATUSBAR_COLUMNS: "120" },
        ),
      );
    });
  });

  test("says so on the line when a rejected config was silently replaced by defaults", async () => {
    // One unknown widget name is enough for the engine to discard the entire document. The marker
    // renders with default icons on purpose: `theme: { icons: "none" }` came from the rejected
    // document, so it cannot be honoured. The marker has to describe a config that is not in effect.
    const broken = await renderWith({ lines: [["model", "no_such_widget", "agent_state"]] });
    expect(broken).toStartWith("\x1b[33m⚠ config ignored\x1b[0m");
    expect(strip(broken)).toStartWith("⚠ config ignored");

    // A valid config renders with no marker: it must not leak into normal output.
    const valid = await renderWith({ lines: [["model", "agent_state"]] });
    expect(valid).not.toContain("config ignored");
  });

  test("a separator holding a control or bidi code point is refused, so none of it renders", async () => {
    const claude = documentedPayload("claude");
    const render = async (separator: string) =>
      await new ProviderRegistry({
        runtime: runtimeAt(120, { AGENT_STATUSBAR_GIT_BRANCH: "main" }),
      }).render({
        agent: "claude",
        input: JSON.stringify(claude),
        configSource: source({ separator }),
      });

    const osc = await render("|\u001b]0;SEP\u0007|");
    expect(strip(osc)).toStartWith("⚠ config ignored");
    expect(osc).not.toContain("]0;SEP");
    expect(osc).not.toContain("\x07");
    const bidi = await render(" \u202e| ");
    expect(strip(bidi)).toStartWith("⚠ config ignored");
    expect(bidi).not.toContain("\u202e");
  });

  test("the config-ignored marker stays inside the terminal width", async () => {
    const rendered = strip(
      await new ProviderRegistry({
        runtime: new MockPlatformRuntime(),
      }).render({
        input: JSON.stringify({
          product: "antigravity",
          model: { display_name: "Gemini 3.7 Flash (High)" },
          agent_state: "idle",
          terminal_width: 60,
        }),
        configSource: source({
          color: false,
          theme: { icons: "none" },
          layout: { lines: [["model", "no_such_widget", "agent_state"]] },
        }),
      }),
    );

    expect(rendered).toContain("config ignored");
    for (const line of rendered.split("\n")) {
      expect(line.length).toBeLessThanOrEqual(60);
    }
  });

  test("the config-ignored marker narrows only the row it is drawn on", async () => {
    const claude = documentedPayload("claude");
    const render = async (width: number, configSource?: ConfigSource) => {
      const runtime = runtimeAt(width, { AGENT_STATUSBAR_GIT_BRANCH: "main" });
      runtime.setNow(new Date("2026-08-10T12:00:00.000Z"));
      return strip(
        await new ProviderRegistry({ runtime }).render({
          agent: "claude",
          input: JSON.stringify(claude),
          configSource,
        }),
      ).split("\n");
    };
    const marker = "⚠ config ignored │ ";

    for (const width of [60, 80, 120]) {
      const fallback = await render(width, source({ bogus_key: 1 }));
      expect(fallback[0], `${width}`).toStartWith(marker);
      for (const row of fallback) {
        expect(visibleLen(row), `${width}: ${row}`).toBeLessThanOrEqual(width);
      }

      // Rows after the first carry no marker, so they get the full width. (60 columns lays the
      // default out on one row, so only 80 and 120 have later rows to compare.)
      expect(fallback.slice(1), `${width}`).toEqual((await render(width)).slice(1));
    }

    // At 80 columns row 2 has room for `usage` beside `context`.
    const [, usageRow] = await render(80, source({ bogus_key: 1 }));
    expect(usageRow).toStartWith("Context ");
    expect(usageRow).toContain("5h ");
  });

  test("the config-ignored marker keeps its own row when the first line renders nothing", async () => {
    // `model` is the only first-row widget this payload would fill; with it rendering nothing, the
    // whole first line finishes empty and the marker must not move onto the meters row.
    const silentModel = assembleCatalog(
      Object.entries(WIDGETS).map(([type, definition]) =>
        type === "model" ? defineWidget({ ...definition, render: () => [] }) : definition,
      ),
    );
    const render = async (configSource?: ConfigSource) =>
      strip(
        await new ProviderRegistry({
          runtime: runtimeAt(80),
          catalog: silentModel,
        }).render({
          agent: "claude",
          input: JSON.stringify({
            context_window: { used_percentage: 12, context_window_size: 200_000 },
          }),
          configSource,
        }),
      );

    const meters = await render();
    expect(meters).toStartWith("Context ");
    expect(meters).not.toContain("\n");
    expect(await render(source({ bogus_key: 1 }))).toBe(`⚠ config ignored │ \n${meters}`);
  });

  test("default Claude activity rows appear only when the session has activity", async () => {
    const populatedRuntime = new MockPlatformRuntime();
    populatedRuntime.setNow(new Date("2026-08-08T05:24:00.000Z"));
    const populatedPath = "/sessions/populated.jsonl";
    populatedRuntime.writeFileSync(
      populatedPath,
      [
        {
          type: "assistant",
          timestamp: "2026-08-08T05:23:02.000Z",
          message: {
            id: "agent-running",
            content: [
              {
                type: "tool_use",
                id: "agent-running",
                name: "Agent",
                input: { subagent_type: "Explore", description: "Audit lifecycle" },
              },
            ],
          },
        },
        {
          type: "assistant",
          timestamp: "2026-08-08T05:23:03.000Z",
          message: {
            id: "task-create",
            content: [
              {
                type: "tool_use",
                id: "task-create",
                name: "TaskCreate",
                input: { subject: "Restore lifecycle coverage" },
              },
            ],
          },
        },
        {
          type: "user",
          timestamp: "2026-08-08T05:23:04.000Z",
          toolUseResult: { task: { id: "1", subject: "Restore lifecycle coverage" } },
          message: { content: [{ type: "tool_result", tool_use_id: "task-create" }] },
        },
        {
          type: "assistant",
          timestamp: "2026-08-08T05:23:05.000Z",
          message: {
            id: "task-update",
            content: [
              {
                type: "tool_use",
                id: "task-update",
                name: "TaskUpdate",
                input: { taskId: "1", status: "in_progress" },
              },
              {
                type: "tool_use",
                id: "read-running",
                name: "Read",
                input: { file_path: "/tmp/a" },
              },
            ],
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    );
    const renderPopulated = async (terminalWidth: number) => {
      populatedRuntime.setEnv("AGENT_STATUSBAR_COLUMNS", String(terminalWidth));
      return strip(
        await new ProviderRegistry({ runtime: populatedRuntime }).render({
          input: JSON.stringify({
            cost: { total_duration_ms: 5000 },
            model: { display_name: "Claude Sonnet" },
            transcript_path: populatedPath,
          }),
        }),
      );
    };
    // These payloads carry no context reading, so there is no `Context` row: the model line is the
    // only row the activity rows sit beside, and each activity keeps its own row at every width.
    for (const width of [139, 140, 200]) {
      const populated = await renderPopulated(width);
      expect(populated.split("\n")).toHaveLength(4);
      expect(populated).toContain("Read");
      expect(populated).toContain("Explore");
      expect(populated).toContain("Restore lifecycle coverage");
    }

    const emptyRuntime = runtimeAt(200);
    const emptyPath = "/sessions/empty.jsonl";
    emptyRuntime.writeFileSync(
      emptyPath,
      `${JSON.stringify({ type: "assistant", message: { id: "empty", content: [] } })}\n`,
    );
    const empty = strip(
      await new ProviderRegistry({ runtime: emptyRuntime }).render({
        input: JSON.stringify({
          cost: { total_duration_ms: 5000 },
          model: { display_name: "Claude Sonnet" },
          transcript_path: emptyPath,
        }),
      }),
    );
    expect(empty.split("\n")).toHaveLength(1);
    expect(empty).not.toContain("Explore");
    expect(empty).not.toContain("Restore lifecycle coverage");
  });

  test("full statusline never exposes sensitive raw or cache identity fields", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.setNow(new Date("2026-08-10T12:00:00.000Z"));
    const secrets = [
      "wire-email-8472@example.test",
      "session-secret-8472",
      "conversation-secret-8472",
      "/secret/transcript-8472.jsonl",
      "csrf-secret-8472",
      "cookie-secret-8472",
      "token-secret-8472",
      "key-secret-8472",
    ];
    const rendered = strip(
      await new ProviderRegistry({
        runtime,
      }).render({
        input: JSON.stringify({
          product: "antigravity",
          model: { display_name: "Gemini Safe" },
          email: secrets[0],
          session_id: secrets[1],
          conversation_id: secrets[2],
          transcript_path: secrets[3],
          csrf: secrets[4],
          cookie: secrets[5],
          token: secrets[6],
          api_key: secrets[7],
          terminal_width: 200,
        }),
      }),
    );
    for (const secret of secrets) {
      expect(rendered).not.toContain(secret);
    }
    for (const forbidden of ["csrf", "cookie", "token", "key"]) {
      expect(rendered.toLowerCase()).not.toContain(forbidden);
    }
  });

  test.each([
    ["no match", '{"model":{"display_name":"Unknown"}}'],
    ["ambiguous", '{"agent_state":"idle","cost":{"total_cost_usd":1}}'],
    ["malformed", "{"],
    ["array", "[]"],
    ["null", "null"],
    ["string", '"text"'],
  ])("returns the exact fallback for %s input without rejecting", async (_name, input) => {
    const rendered = await new ProviderRegistry({ runtime: new MockPlatformRuntime() }).render({
      input,
    });
    expect(rendered).toBe("agent-statusbar");
  });

  test("selects Antigravity when Claude discriminator fields are malformed", async () => {
    const registry = new ProviderRegistry({ runtime: new MockPlatformRuntime() });

    const productOnly = await registry.render({
      input: '{"product":"antigravity","cost":null}',
    });
    expect(productOnly).not.toBe("agent-statusbar");

    for (const input of [
      '{"product":"antigravity","agent_state":"idle","cost":null}',
      '{"agent_state":"idle","cost":null}',
    ]) {
      const rendered = await registry.render({ input });
      expect(strip(rendered)).toContain("Idle");
      expect(rendered).not.toBe("agent-statusbar");
    }
  });

  test("selects Claude when Antigravity discriminator fields are malformed", async () => {
    const rendered = await new ProviderRegistry({ runtime: new MockPlatformRuntime() }).render({
      input: '{"agent_state":null,"cost":{"total_cost_usd":1}}',
      configSource: source({ color: false, layout: { lines: [["cost"]] } }),
    });
    expect(rendered).toBe("$1.00");
  });

  // The default HUD gives both providers the same model spelling. With these deliberately malformed
  // qualifiers, Antigravity's normalized Idle state is the observable provider distinction. None
  // of these payloads carries a context reading, so Claude's render is the model line alone and is
  // pinned whole: a substring of it would match Antigravity's render too.
  const claudeBadge = `${defaultIcons.model}Sonnet`;
  const antigravityBadge = `${defaultIcons.model}Sonnet │ Idle`;

  test.each([
    ["a null cost", '{"model":{"display_name":"Sonnet"},"cost":null}', claudeBadge],
    ["a string effort", '{"model":{"display_name":"Sonnet"},"effort":"high"}', claudeBadge],
    ["a numeric plan_tier", '{"plan_tier":3,"model":{"display_name":"Sonnet"}}', antigravityBadge],
  ])(
    "falls through to the presence pass and resolves %s that no type pass claims",
    async (_name, input, badge) => {
      const rendered = await selectedBy(input);
      expect(rendered).not.toBe("agent-statusbar");
      expect(rendered).toBe(badge);
    },
  );

  test("an Antigravity cost object is not Claude evidence: the spelling decides, not the key", async () => {
    // Antigravity (since 1.1.21) sends a `cost` object of its own, so the bare key names no
    // provider. Claude spells the session total `total_cost_usd`, Antigravity spells it
    // `total_usd`; `claudeProvider.matches` says why the discriminator reads the spelling. An
    // ambiguity is decided before any widget runs, so matching the bare key would turn the whole
    // status line into the literal string `agent-statusbar` whenever an Antigravity session reports spend.
    expect(
      await selectedBy(
        '{"agent_state":"idle","model":{"display_name":"Sonnet"},"cost":{"total_usd":0.42,"subagent_usd":0}}',
      ),
    ).toContain(antigravityBadge);

    // Claude's own spelling still names Claude with no help, which is the only thing standing
    // between `testdata/bench/claude-minimal-payload.json` and the fallback string.
    expect(
      await selectedBy('{"model":{"display_name":"Sonnet"},"cost":{"total_cost_usd":1}}'),
    ).toBe(claudeBadge);
  });

  // `product` is the one discriminator whose value, not merely its presence, carries the signal.
  // A `product` naming someone else is evidence *against* Antigravity, so the presence pass keeps
  // the equality check the type pass uses. These two tests pin the two distinct harms that follow
  // from weakening it to a bare `"product" in wire`.
  test("does not let a foreign product key claim a payload on the presence pass", async () => {
    // Nothing here is a discriminator for anyone: `model` is shared, and `product` names a third
    // party. Weakening the check would hand this to Antigravity instead of leaving it unclaimed.
    expect(await selectedBy('{"product":"something-else","model":{"display_name":"Sonnet"}}')).toBe(
      "agent-statusbar",
    );
  });

  test("does not let a foreign product key dilute a Claude presence match into an ambiguity", async () => {
    // `cost` is present but malformed, so this is Claude's on pass 2. Weakening the check would
    // make Antigravity match too, turning a clean resolution into a fallback render.
    const rendered = await selectedBy(
      '{"product":"something-else","cost":null,"model":{"display_name":"Sonnet"}}',
    );
    expect(rendered).not.toBe("agent-statusbar");
    expect(rendered).toBe(claudeBadge);
  });

  test("parses the raw provider document exactly once", async () => {
    const originalParse = JSON.parse;
    let payloadParses = 0;
    JSON.parse = ((text: string): unknown => {
      if (text === antigravity) {
        payloadParses++;
      }
      return originalParse(text);
    }) as typeof JSON.parse;
    try {
      await new ProviderRegistry({ runtime: new MockPlatformRuntime() }).render({
        input: antigravity,
      });
    } finally {
      JSON.parse = originalParse;
    }
    expect(payloadParses).toBe(1);
  });

  test("collects data only for the layout selected at the terminal width", async () => {
    const configSource = source({
      color: false,
      layout: {
        lines: [["model"]],
        breakpoints: [{ min_width: 140, lines: [["counters"]] }],
      },
    });

    const narrowRuntime = new CountingRuntime();
    await new ProviderRegistry({ runtime: narrowRuntime }).render({
      input: inputAt(139),
      configSource,
    });
    expect(narrowRuntime.directoryReads).toBe(0);

    const wideRuntime = new CountingRuntime();
    await new ProviderRegistry({ runtime: wideRuntime }).render({
      input: inputAt(140),
      configSource,
    });
    // The workspace root and each of the provider's four rules directories.
    expect(wideRuntime.directoryReads).toBe(5);
  });

  test("a cold width-40 render leaves definitely invisible Git status entirely untouched", async () => {
    const runtime = new CountingRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/cache" },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.mkdirSync("/repo/.git/refs/heads", { recursive: true });
    runtime.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/main\n");
    runtime.writeFileSync("/repo/.git/refs/heads/main", "abc\n");

    const rendered = await new ProviderRegistry({ runtime }).render({
      input: JSON.stringify({
        product: "antigravity",
        workspace: { current_dir: "/repo" },
        terminal_width: 40,
      }),
      configSource: source({
        color: false,
        layout: {
          lines: [
            [
              {
                type: "text",
                template: "12345678901234567890123456789012345678",
                priority: 100,
              },
              { type: "git", stats: "both" },
            ],
          ],
        },
      }),
    });

    expect(rendered).toBe("12345678901234567890123456789012345678 …");
    expect(runtime.execCalls).toBe(0);
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);
    expect(runtime.cacheReads).toBe(0);
    expect(runtime.cacheWrites).toBe(0);
  });

  test("an expired Git reading launches no refresh when status widgets are definitely invisible", async () => {
    const runtime = new CountingRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/cache" },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.setNow(new Date(0));
    runtime.mkdirSync("/repo/.git/refs/heads", { recursive: true });
    runtime.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/main\n");
    runtime.writeFileSync("/repo/.git/refs/heads/main", "abc\n");
    runtime.setExecResponse(
      "git",
      "# branch.oid abcdef\n# branch.head main\n1 .M N... 100644 100644 100644 abc abc file\n",
    );
    expect(await publishGitStatus("/repo", runtime)).not.toBeNull();
    runtime.setNow(new Date(2000));
    const execCalls = runtime.execCalls;
    const backgroundSpawns = runtime.getBackgroundSpawns().length;
    const cacheReads = runtime.cacheReads;
    const cacheWrites = runtime.cacheWrites;

    await new ProviderRegistry({ runtime }).render({
      input: JSON.stringify({
        product: "antigravity",
        workspace: { current_dir: "/repo" },
        terminal_width: 40,
      }),
      configSource: source({
        color: false,
        layout: {
          lines: [
            [
              {
                type: "text",
                template: "12345678901234567890123456789012345678",
                priority: 100,
              },
              { type: "git", stats: "both" },
            ],
          ],
        },
      }),
    });

    expect(runtime.execCalls).toBe(execCalls);
    expect(runtime.getBackgroundSpawns()).toHaveLength(backgroundSpawns);
    expect(runtime.cacheReads).toBe(cacheReads);
    expect(runtime.cacheWrites).toBe(cacheWrites);
  });

  test("a fresh published Git reading renders visible git stats without running git", async () => {
    const runtime = new CountingRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/cache", AGENT_STATUSBAR_GIT_BRANCH: "main" },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.setNow(new Date(0));
    runtime.mkdirSync("/repo", { recursive: true });
    runtime.mkdirSync("/repo/.git/refs/heads", { recursive: true });
    runtime.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/main\n");
    runtime.writeFileSync("/repo/.git/refs/heads/main", "abc\n");
    runtime.setExecResponse(
      "git",
      "# branch.oid abcdef\n# branch.head main\n1 .M N... 100644 100644 100644 abc abc file\n",
    );
    expect(await publishGitStatus("/repo", runtime)).not.toBeNull();
    const execCallsAfterPublish = runtime.execCalls;
    const backgroundSpawnsAfterPublish = runtime.getBackgroundSpawns().length;

    // Render immediately while the reading is still fresh (before 1000 ms TTL expires)
    const rendered = await new ProviderRegistry({ runtime }).render({
      input: JSON.stringify({
        product: "antigravity",
        workspace: { current_dir: "/repo" },
        terminal_width: 160,
      }),
      configSource: source({
        color: false,
        layout: {
          lines: [[{ type: "git", stats: "both" }]],
        },
      }),
    });

    expect(runtime.execCalls).toBe(execCallsAfterPublish);
    expect(runtime.getBackgroundSpawns()).toHaveLength(backgroundSpawnsAfterPublish);
    expect(rendered).toContain("!1");
    expect(rendered).toContain("main");
  });

  test("TTL zero is exact once when status can survive and performs no Git work when invisible", async () => {
    const gitOutput =
      "# branch.oid abcdef\n# branch.head main\n1 .M N... 100644 100644 100644 abc abc file\n";
    // `git`'s `stats` needs its own gitBranch collection too, so the runtime names one through
    // AGENT_STATUSBAR_GIT_BRANCH. `/repo` is a repository with no `HEAD`, so the
    // status has a repository to describe and the branch is the override's.
    const request = (runtime: CountingRuntime, lines: Array<Array<unknown>>) =>
      new ProviderRegistry({ runtime }).render({
        input: JSON.stringify({
          product: "antigravity",
          workspace: { current_dir: "/repo" },
          terminal_width: 60,
        }),
        configSource: source({ color: false, layout: { lines } }),
      });

    // The reference cell: `git` with no `stats` option, so it renders only the branch and its
    // dirty marker (icon included, whatever glyph this context produces), proving the append
    // below is exactly `git`'s own cell plus the changed-file tally, not guessing either half.
    const referenceRuntime = new CountingRuntime({
      env: {
        AGENT_STATUSBAR_CACHE_DIR: "/cache",
        AGENT_STATUSBAR_GIT_CACHE_TTL_MS: "0",
        AGENT_STATUSBAR_GIT_BRANCH: "main",
      },
    });
    referenceRuntime.setExecResponse("git", gitOutput);
    referenceRuntime.mkdirSync("/repo", { recursive: true });
    referenceRuntime.mkdirSync("/repo/.git", { recursive: true });
    const branchCell = await request(referenceRuntime, [[{ type: "git" }]]);

    const visibleRuntime = new CountingRuntime({
      env: {
        AGENT_STATUSBAR_CACHE_DIR: "/cache",
        AGENT_STATUSBAR_GIT_CACHE_TTL_MS: "0",
        AGENT_STATUSBAR_GIT_BRANCH: "main",
      },
    });
    visibleRuntime.setExecResponse("git", gitOutput);
    visibleRuntime.mkdirSync("/repo", { recursive: true });
    visibleRuntime.mkdirSync("/repo/.git", { recursive: true });
    const visible = await request(visibleRuntime, [
      [
        { type: "text", template: "A" },
        { type: "git", stats: "both" },
      ],
    ]);

    // The fixture leaves one tracked file modified and no upstream, so `stats: "both"` renders
    // only the changed-file half (`!1`) appended to the reference cell above.
    expect(visible).toBe(`A │ ${branchCell} !1`);
    expect(visibleRuntime.execCalls).toBe(1);
    expect(visibleRuntime.getBackgroundSpawns()).toHaveLength(0);
    expect(visibleRuntime.cacheWrites).toBe(0);

    const invisibleRuntime = new CountingRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/cache", AGENT_STATUSBAR_GIT_CACHE_TTL_MS: "0" },
    });
    invisibleRuntime.setExecResponse("git", gitOutput);
    await new ProviderRegistry({ runtime: invisibleRuntime }).render({
      input: JSON.stringify({
        product: "antigravity",
        workspace: { current_dir: "/repo" },
        terminal_width: 40,
      }),
      configSource: source({
        color: false,
        layout: {
          lines: [
            [
              {
                type: "text",
                template: "12345678901234567890123456789012345678",
                priority: 100,
              },
              { type: "git", stats: "both" },
            ],
          ],
        },
      }),
    });

    expect(invisibleRuntime.execCalls).toBe(0);
    expect(invisibleRuntime.getBackgroundSpawns()).toHaveLength(0);
    expect(invisibleRuntime.cacheReads).toBe(0);
    expect(invisibleRuntime.cacheWrites).toBe(0);
  });

  test("repeated Antigravity Git needs collect status once on a cold read", async () => {
    const runtime = new CountingRuntime({
      // `COLUMNS` seals the width so the only subprocess this test could count is Git's.
      env: { AGENT_STATUSBAR_CACHE_DIR: "/cache", COLUMNS: "80" },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.setNow(new Date("2026-08-10T12:00:00.000Z"));
    runtime.mkdirSync("/repo", { recursive: true });
    runtime.mkdirSync("/repo/.git", { recursive: true });
    runtime.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/main\n");
    runtime.setExecResponse(
      "git",
      "# branch.oid abcdef\n# branch.head main\n1 .M N... 100644 100644 100644 abc abc file\n",
    );
    const input = JSON.stringify({
      product: "antigravity",
      conversation_id: "conversation-1",
      agent_state: "idle",
      model: { display_name: "Gemini 2.5 Pro" },
      workspace: { current_dir: "/repo" },
    });
    const rendered = await new ProviderRegistry({
      runtime,
    }).render({
      input,
      configSource: source({
        color: false,
        layout: {
          lines: [
            ["git", "git"],
            ["counters", "counters"],
          ],
        },
      }),
    });
    expect(strip(rendered)).toContain("main");
    // Two reads of HEAD, for the branch and for the fingerprint stored beside the status, and one
    // `git status`, however many widgets ask. The child is there for the cache's first sweep.
    expect(runtime.headReads).toBe(2);
    expect(runtime.execCalls).toBe(1);
    const handoffs = runtime
      .getBackgroundSpawns()
      .filter((command) => command.includes("__refresh"))
      .map((command) => command[command.indexOf("__refresh") + 1]);
    expect(handoffs).toEqual(["git-status"]);
  });

  test("a session_name-only Claude layout recovers the transcript title", async () => {
    const runtime = new CountingRuntime();
    const transcriptPath = "/sessions/session-name.jsonl";
    runtime.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: "custom-title", customTitle: "Recovered transcript title" })}\n`,
    );

    const rendered = await new ProviderRegistry({ runtime }).render({
      input: JSON.stringify({ cost: { total_cost_usd: 1 }, transcript_path: transcriptPath }),
      configSource: source({ color: false, layout: { lines: [["session_name"]] } }),
    });

    expect(rendered).toBe("Recovered transcript title");
    expect(runtime.transcriptStats).toBe(1);
    expect(runtime.rangeReads).toBeGreaterThan(0);
  });

  test("a payload session name avoids transcript filesystem work", async () => {
    const runtime = new CountingRuntime();
    const transcriptPath = "/sessions/payload-name.jsonl";
    runtime.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: "custom-title", customTitle: "Should not be read" })}\n`,
    );

    const rendered = await new ProviderRegistry({ runtime }).render({
      input: JSON.stringify({
        cost: { total_cost_usd: 1 },
        session_name: "Payload session title",
        transcript_path: transcriptPath,
      }),
      configSource: source({ color: false, layout: { lines: [["session_name"]] } }),
    });

    expect(rendered).toBe("Payload session title");
    expect(runtime.transcriptStats).toBe(0);
    expect(runtime.rangeReads).toBe(0);
  });

  test("one failing collector preserves unrelated readings", async () => {
    const runtime = new FailingGitRuntime();
    runtime.mkdirSync("/repo", { recursive: true });
    const rendered = await new ProviderRegistry({ runtime }).render({
      input: JSON.stringify({
        cost: { total_cost_usd: 0.5 },
        workspace: { current_dir: "/repo" },
      }),
      configSource: source({
        color: false,
        layout: { lines: [["cost", { type: "git", stats: "both" }]] },
      }),
    });
    expect(rendered).toContain("$0.50");
  });

  test("captures the render clock once", async () => {
    const runtime = new CountingRuntime();
    await new ProviderRegistry({ runtime }).render({
      input: antigravity,
      configSource: source({ color: false, layout: { lines: [["time", "time"]] } }),
    });
    expect(runtime.clockReads).toBe(1);
  });

  test("one render takes git status, a command widget and the transcript from one store on its clock", async () => {
    const runtime = new StoreCountingRuntime();
    runtime.mkdirSync("/repo", { recursive: true });
    runtime.mkdirSync("/repo/.git/refs/heads", { recursive: true });
    runtime.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/main\n");
    runtime.writeFileSync("/repo/.git/refs/heads/main", "a".repeat(40) + "\n");
    const transcriptPath = "/sessions/one-store.jsonl";
    runtime.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: "custom-title", customTitle: "One store" })}\n`,
    );
    const seen = contextProbes();

    const rendered = await new ProviderRegistry({
      runtime,
      collectors: seen.collectors,
      catalog: seen.catalog,
    }).render({
      input: JSON.stringify({
        cost: { total_cost_usd: 1 },
        workspace: { current_dir: "/repo" },
        transcript_path: transcriptPath,
      }),
      configSource: source({
        color: false,
        layout: {
          lines: [
            [
              "model",
              "session_name",
              { type: "git", stats: "both" },
              { type: "command", command: "hostname" },
            ],
          ],
        },
      }),
    });

    expect(rendered).toContain("One store");
    // All three reached the store: git status and the command each missed and handed off a
    // refresh, and the transcript scan published its cursor.
    const refreshed = runtime.getBackgroundSpawns().map((spawn) => spawn[3]);
    expect(refreshed).toHaveLength(2);
    expect(refreshed).toContain("command");
    expect(refreshed).toContain("git-status");
    const cursors = runtime.readdirSync("/cache/transcript-scan");
    expect(cursors).toHaveLength(1);
    expect(runtime.rootReads).toBe(1);
    // The store's clock is the render clock: the first clock read, which the registry takes. The
    // clock steps on every read, and the only other one starts the timing of the inline
    // `git status`, which fails here: the transcript scan dates its records on the collector
    // context's clock rather than reading the runtime again.
    const cursor = JSON.parse(runtime.readFileSync(`/cache/transcript-scan/${cursors[0]}`)) as {
      at: number;
    };
    expect(cursor.at).toBe(runtime.clockValues[0]!);
    expect(runtime.clockValues).toHaveLength(2);

    // Every context of the render, eager, deferred and widget, copied, is handed the same store.
    const eager = seen.collectorContexts.get("sessionMeta");
    const deferred = seen.collectorContexts.get("gitStatus");
    expect(eager).toBeDefined();
    expect(deferred).toBeDefined();
    expect(eager).not.toBe(deferred);
    const store = { ...eager! }.readingStore();
    expect({ ...deferred! }.readingStore()).toBe(store);
    expect({ ...seen.widgetContexts[0]! }.readingStore()).toBe(store);
    expect(runtime.rootReads).toBe(1);
  });

  test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
    "battery reads through the render's one store, beside a command widget",
    async () => {
      // Battery has a probe only on these two platforms; elsewhere it renders nothing and reads
      // no store, so there is nothing to observe.
      const runtime = new StoreCountingRuntime();
      await new ProviderRegistry({ runtime }).render({
        input: antigravity,
        configSource: source({
          color: false,
          layout: { lines: [[{ type: "command", command: "hostname" }, "battery"]] },
        }),
      });

      // Both missed and handed off a refresh, so both read a store; there was one.
      expect(runtime.getBackgroundSpawns().map((spawn) => spawn[3])).toEqual([
        "command",
        "command",
      ]);
      expect(runtime.rootReads).toBe(1);
    },
  );

  test("a render that takes no reading builds no store, and copying its contexts builds none", async () => {
    const runtime = new StoreCountingRuntime();
    const seen = contextProbes();

    const rendered = await new ProviderRegistry({
      runtime,
      collectors: seen.collectors,
      catalog: seen.catalog,
    }).render({
      input: antigravity,
      configSource: source({ color: false, layout: { lines: [["model", "auth"]] } }),
    });

    expect(strip(rendered)).toContain("2.5 Pro");
    expect([...seen.collectorContexts.keys()]).toEqual(["account"]);
    expect(seen.widgetContexts).toHaveLength(1);
    // The probes spread each context while the render ran. No copy built a store, and nothing
    // resolved a cache root.
    expect(runtime.cacheRootReads).toEqual([]);

    // Two copies of one render's contexts still share one store, built on first call.
    const store = { ...seen.collectorContexts.get("account")! }.readingStore();
    expect({ ...seen.widgetContexts[0]! }.readingStore()).toBe(store);
    expect(runtime.rootReads).toBe(1);
  });

  test("catastrophic lifecycle errors resolve to the exact fallback", async () => {
    const runtime = new CountingRuntime();
    runtime.throwOnClock = true;
    const rendered = await new ProviderRegistry({ runtime }).render({
      input: antigravity,
    });
    expect(rendered).toBe("agent-statusbar");
  });

  // `formatPlanTier` (src/text/format.ts) sanitizes the payload's `plan_tier` before the `model`
  // widget draws it. A downstream pipeline (Claude Code's own statusline renderer) also sanitizes
  // before display, which is why this half looks "covered downstream": from a user's terminal,
  // the local strip's effect may never be visible. But nothing *in this codebase* sanitizes the
  // model segment again after the `model` widget builds it, so this render (the string this
  // codebase actually hands off) is the closest seam this strip can be pinned at.
  //
  // `ansi.ts`'s own `strip()` only recognizes terminated CSI/OSC sequences, so it leaves a bare
  // ESC byte untouched; every legitimate color code this render emits *is* a recognized CSI
  // sequence, so stripping those first and finding no ESC left is equivalent to "the payload's raw
  // ESC byte did not survive local sanitization". A single-character assertion, not a length bound.
  test("strips a raw ESC byte out of the plan tier before it reaches the rendered model segment", async () => {
    const runtime = new CountingRuntime();
    const rendered = await new ProviderRegistry({ runtime }).render({
      input: JSON.stringify({
        product: "antigravity",
        model: { display_name: "Gemini" },
        plan_tier: "Google AI \x1bCustom",
      }),
      configSource: source({ layout: { lines: [["model"]] } }),
    });
    expect(strip(rendered)).not.toContain("\x1b");
  });
});

class CountingRuntime extends MockPlatformRuntime {
  execCalls = 0;
  directoryReads = 0;
  rangeReads = 0;
  headReads = 0;
  transcriptStats = 0;
  clockReads = 0;
  throwOnClock = false;
  cacheReads = 0;
  cacheWrites = 0;

  override execFileSync(
    command: string,
    args: Array<string>,
    options?: ExecFileSyncOptions,
  ): string | null {
    this.execCalls++;
    return super.execFileSync(command, args, options);
  }
  override readdirSync(path: string): Array<string> {
    if (path.startsWith("/cache")) {
      this.cacheReads++;
    }
    this.directoryReads++;
    return super.readdirSync(path);
  }
  override readFileRangeBytes(path: string, start: number, length: number): Uint8Array {
    this.rangeReads++;
    return super.readFileRangeBytes(path, start, length);
  }
  override readFileSync(path: string): string {
    if (path.startsWith("/cache")) {
      this.cacheReads++;
    }
    if (path.endsWith("/.git/HEAD")) {
      this.headReads++;
    }
    return super.readFileSync(path);
  }
  override writeFileSync(
    path: string,
    data: string,
    options?: Parameters<PlatformRuntime["writeFileSync"]>[2],
  ): void {
    if (path.startsWith("/cache")) {
      this.cacheWrites++;
    }
    super.writeFileSync(path, data, options);
  }
  override mkdirSync(path: string, options?: Parameters<PlatformRuntime["mkdirSync"]>[1]): void {
    if (path.startsWith("/cache")) {
      this.cacheWrites++;
    }
    super.mkdirSync(path, options);
  }
  override statSync(path: string) {
    if (path.startsWith("/cache")) {
      this.cacheReads++;
    }
    if (path.endsWith(".jsonl")) {
      this.transcriptStats++;
    }
    return super.statSync(path);
  }
  override now(): Date {
    this.clockReads++;
    if (this.throwOnClock) {
      throw new Error("clock failed");
    }
    return super.now();
  }
}

/**
 * Counts cache-root resolution, the one thing building a `ReadingStore` always does, and moves its
 * clock a second on every read so the render clock is told apart from any later one.
 */
class StoreCountingRuntime extends CountingRuntime {
  readonly cacheRootReads: Array<string> = [];
  readonly clockValues: Array<number> = [];

  constructor() {
    super({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/cache" },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    this.setNow(new Date(10_000));
  }

  get rootReads(): number {
    return this.cacheRootReads.filter((name) => name === "AGENT_STATUSBAR_CACHE_DIR").length;
  }

  override env(name: string): string | undefined {
    if (name === "AGENT_STATUSBAR_CACHE_DIR" || name === "XDG_CACHE_HOME") {
      this.cacheRootReads.push(name);
    }
    return super.env(name);
  }

  override now(): Date {
    const now = super.now();
    this.clockValues.push(now.getTime());
    this.setNow(new Date(now.getTime() + 1000));
    return now;
  }
}

/**
 * Collectors and a `model` widget that record the context they were handed, spreading it first
 * the way the registry copies contexts, so a copy that built a store would show up in the count.
 */
function contextProbes() {
  const collectorContexts = new Map<keyof CollectorTable, CollectorContext>();
  const widgetContexts: Array<WidgetRenderContext> = [];
  const probe = <K extends keyof CollectorTable>(need: K): CollectorTable[K] => ({
    ...COLLECTORS[need],
    collect: (context: CollectorContext) => {
      collectorContexts.set(need, { ...context });
      return COLLECTORS[need].collect(context);
    },
  });
  const collectors: CollectorTable = {
    ...COLLECTORS,
    session: probe("session"),
    sessionMeta: probe("sessionMeta"),
    account: probe("account"),
    gitStatus: probe("gitStatus"),
  };
  const catalog = assembleCatalog(
    Object.entries(WIDGETS).map(([type, definition]) =>
      type === "model"
        ? defineWidget({
            ...definition,
            render: (widget, context) => {
              widgetContexts.push({ ...context });
              return definition.render(widget, context);
            },
          })
        : definition,
    ),
  );
  return { collectors, catalog, collectorContexts, widgetContexts };
}

class FailingGitRuntime extends CountingRuntime {
  override execFileSync(): string {
    throw new Error("git failed");
  }
}

function document(value: Record<string, unknown>) {
  return tomlSource(value, "/grid-switch.toml");
}

/**
 * The layout grid is the only switch.
 *
 * A widget the user puts in `lines` renders, and no key elsewhere in the document can veto it. The
 * proofs go through `ProviderRegistry.render` rather than through a widget in isolation, because a
 * veto could sit anywhere in the lifecycle (in needs resolution, or in a renderer's first line),
 * not in any one seam a unit test would reach.
 */
describe("a widget renders because it is in the grid", () => {
  let tempRoot = "";
  const saved: Record<string, string | undefined> = {};

  function setEnv(key: string, value: string): void {
    if (!(key in saved)) {
      saved[key] = process.env[key];
    }
    process.env[key] = value;
  }

  beforeAll(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-grid-switch-"));
    setEnv("XDG_CACHE_HOME", path.join(tempRoot, "cache"));
    setEnv("AGENT_STATUSBAR_CACHE_DIR", path.join(tempRoot, "cache"));
    setEnv("AGENT_STATUSBAR_GIT_CACHE_TTL_MS", "60000");
    // The Claude renders here go through the default runtime and carry no width of their own, so
    // `resolveRenderWidth` (`src/platform/terminalWidth.ts`) reads theirs from here.
    setEnv("AGENT_STATUSBAR_COLUMNS", "200");
    fs.mkdirSync(path.join(tempRoot, "cache"), { recursive: true });
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  // A grid that places these four widgets renders every one of them; no key elsewhere in the
  // document can veto one. `cache` with `format = "state"` reads the payload's `prompt_cache`
  // object rather than the transcript.
  test("a hand-written session grid renders every widget it declares", async () => {
    // The documented payload's `cwd` is not a git repository, so `git` would draw nothing there.
    // A working directory from `createWorkingDir` (`test/helpers/fixtures.ts`), with its status
    // published by `publishGitStatus` (`test/helpers/readings.ts`), gives it a branch.
    const cwd = createWorkingDir(tempRoot, "post-compaction");
    expect(await publishGitStatus(cwd)).not.toBeNull();

    const documented = documentedPayload("claude");
    const rendered = strip(
      await new ProviderRegistry().render({
        input: JSON.stringify({
          ...documented,
          cwd,
          workspace: { ...(documented["workspace"] as object), current_dir: cwd, project_dir: cwd },
          transcript_path: testdata("scenarios", "post-compaction", "transcript.jsonl"),
        }),
        agent: "claude",
        configSource: document({
          layout: {
            lines: [
              [{ type: "git", stats: "both" }],
              ["token_speed", { type: "cache", format: "state" }, "compactions"],
            ],
          },
        }),
      }),
    );

    expect(rendered.split("\n")[0]).toContain("fixture-post-compaction");
    expect(rendered).toContain("tok/s");
    expect(rendered).toMatch(/COLD|HOT/);
    expect(rendered).toContain("Compactions:");
  });

  test("git with stats requests the working tree; stats = off with dirty = false does not", async () => {
    const cwd = createWorkingDir(tempRoot, "active-tools");
    expect(await publishGitStatus(cwd)).not.toBeNull();

    const payload = JSON.stringify({
      cwd,
      workspace: { current_dir: cwd, project_dir: cwd },
      model: { display_name: "Claude Opus 4.6" },
    });

    const withStats = strip(
      await new ProviderRegistry().render({
        input: payload,
        agent: "claude",
        configSource: document({ layout: { lines: [[{ type: "git", stats: "both" }]] } }),
      }),
    );

    // The fixture leaves one tracked file modified and no upstream, so `stats` is the half with
    // something to say. `format` narrows this; nothing else can silence it.
    expect(withStats).toMatch(/!\d|↑\d/);

    const withoutStats = strip(
      await new ProviderRegistry().render({
        input: payload,
        agent: "claude",
        configSource: document({
          layout: { lines: [[{ type: "git", stats: "off", dirty: false }]] },
        }),
      }),
    );

    // `stats = "off"` never requests the working tree for its own sake, and `dirty = false` waives
    // the marker's request too, so nothing from the reading (not the dirty marker, not the
    // ahead/behind count, not the changed-file tally) can appear.
    expect(withoutStats).not.toMatch(/!\d|↑\d|\*/);
  });

  test("an ansi256 colour reaches the terminal instead of validating and vanishing", async () => {
    const rendered = await new ProviderRegistry().render({
      input: JSON.stringify(documentedPayload("claude")),
      agent: "claude",
      configSource: document({
        // Keep this colour-parser obligation independent of the invoking shell's NO_COLOR.
        color: true,
        layout: { lines: [[{ type: "model", fg: "ansi256:208" }]] },
      }),
    });

    // A spelling the grammar accepts must also paint: validating clean and then rendering unstyled
    // is the failure this pins.
    expect(rendered).toContain("\x1b[38;5;208m");
  });

  test("the none pack is how icons go off, and it reaches the text fallbacks", async () => {
    const rendered = strip(
      await new ProviderRegistry().render({
        input: JSON.stringify({
          product: "antigravity",
          model: { display_name: "Gemini 3.5 Flash" },
          sandbox: { enabled: true },
          tool_confirmation_pending: true,
          subagents: [{ name: "one" }],
          terminal_width: 200,
        }),
        configSource: document({
          color: false,
          theme: { icons: "none" },
          layout: { lines: [["sandbox", "tool_confirmation", "counters"]] },
        }),
      }),
    );

    expect(rendered).toContain("[SB]");
    expect(rendered).toContain("[CONFIRM]");
    expect(rendered).toContain("Subs:1");
  });
});
