/**
 * Width belongs to the compositor, and the compositor owns the in-cell delimiter.
 *
 * No widget reads a width, so a widget draws what its descriptor's `style` says at every width and
 * a layout chooses compact or bar forms per breakpoint. Widgets mark where two facts join; the
 * frame spells the delimiter from the line separator, in the widget's detail tier, before any
 * width is measured.
 */

import { describe, expect, test } from "bun:test";
import { strip, visibleLen } from "../../src/text/ansi";
import { parseColor } from "../../src/text/color";
import { createPreviewRuntime, previewRequest } from "../../src/commands/preview";
import { defaultConfig } from "../../src/config/cascade";
import type { Config, WidgetDescriptor } from "../../src/config/types";
import { BUILTIN_PRESETS } from "../../src/presets/data";
import { ProviderRegistry } from "../../src/providers/registry";
import type { Activity } from "../../src/session/types";
import type { HudSnapshot } from "../../src/providers/snapshot";
import type { Span } from "../../src/text/styled";
import { renderAgentPanelRows } from "../../src/statusline/agentPanel";
import { renderWidgetSpans } from "../../src/widgets/catalog";
import { hudLine, hudPlan } from "../helpers/compose";
import { sgrOf } from "../helpers/ansi";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { renderHud } from "../helpers/providerRegistry";
import { makeWidgetCtx, withoutIcons } from "../helpers/widgetContext";
import { documentedPayload } from "../helpers/fixtures";

const NOW = new Date("2026-08-08T12:00:00.000Z");
const BAR = /[█░]/;

const fixture = documentedPayload("claude");

function plainConfig(overrides: Partial<Config> = {}): Config {
  return withoutIcons({ ...defaultConfig(), color: false, ...overrides });
}

const activity: Activity = {
  tools: [
    { id: "1", name: "Read", status: "completed", startTime: NOW, endTime: NOW },
    { id: "2", name: "Edit", status: "completed", startTime: NOW, endTime: NOW },
  ],
  agents: [
    { id: "a", type: "Explore", status: "completed", startTime: NOW, endTime: NOW },
    { id: "b", type: "Plan", status: "completed", startTime: NOW, endTime: NOW },
  ],
  todos: [],
};

/** A snapshot every widget under test has two facts to join in. */
const joined: HudSnapshot = {
  cost: { totalCostUsd: 1.25, totalDurationMs: 1000 },
  usage: [
    { label: "5h", usedPercent: 40 },
    { label: "7d", usedPercent: 20 },
  ],
  fastMode: true,
  thinking: { enabled: true },
};

/** Each joining widget, with what it draws when its delimiter is `d`. */
const joiners: ReadonlyArray<[WidgetDescriptor, (d: string) => string]> = [
  [{ type: "cost" }, (d) => `$1.25${d}1s`],
  [{ type: "usage", style: "text" }, (d) => `5h: 40%${d}7d: 20%`],
  [{ type: "tools" }, (d) => `Read ×1${d}Edit ×1`],
  [{ type: "agents", style: "inline" }, (d) => `Explore (<1s)${d}Plan (<1s)`],
  [{ type: "flags" }, (d) => `FAST${d}THINKING`],
];

function joinCtx(config: Config = plainConfig()) {
  return makeWidgetCtx({ snapshot: joined, config, readings: { activity }, now: NOW });
}

function joinsOf(spans: ReadonlyArray<Span>): Array<Span> {
  return spans.filter((span) => span.kind === "join");
}

describe("render contexts carry no width", () => {
  test("keeps every cell kept at w when the row has w + 1 columns, for w from 40 to 140", async () => {
    const config = plainConfig({ lines: [[{ type: "context" }, { type: "usage" }]] });
    const kept = async (width: number) => {
      const line = strip(
        await renderHud(fixture, config, {
          agent: "claude",
          runtime: new MockPlatformRuntime({ env: { AGENT_STATUSBAR_COLUMNS: String(width) } }),
        }),
      );
      expect(visibleLen(line), `width ${width}`).toBeLessThanOrEqual(width);
      return { context: line.includes("Context"), usage: line.includes("5h") };
    };
    let previous = await kept(40);
    for (let width = 41; width <= 140; width++) {
      const current = await kept(width);
      if (previous.context) {
        expect(current.context, `context at ${width}`).toBe(true);
      }
      if (previous.usage) {
        expect(current.usage, `usage at ${width}`).toBe(true);
      }
      previous = current;
    }
    // Both cells are reached inside the range, so the inclusion is not vacuous.
    expect(previous).toEqual({ context: true, usage: true });
  });
});

async function preview(agent: "claude" | "antigravity", width: number): Promise<string> {
  const registry = new ProviderRegistry({
    runtime: createPreviewRuntime(new MockPlatformRuntime({ env: { NO_COLOR: "1" } }), width),
  });
  return registry.render(previewRequest(agent, width));
}

describe("the default HUD authors its compact forms below 80 columns", () => {
  for (const width of [79]) {
    for (const agent of ["claude", "antigravity"] as const) {
      test(`draws no progress bar at ${width} columns on ${agent}`, async () => {
        const rendered = strip(await preview(agent, width));
        expect(rendered).toContain("Context");
        expect(rendered).not.toMatch(BAR);
      });
    }
  }

  // The payloads above lose `usage` to degradation below 80 columns, so they cannot tell whether
  // the base row authors its compact form. This one makes room: no Vim mode and a one-letter cwd
  // keep the base row's `usage` cell, which must then draw as text.
  for (const width of [79]) {
    test(`draws the surviving base-row usage cell as text at ${width} columns`, async () => {
      const { vim: _vim, ...withoutVim } = fixture;
      const payload = {
        ...withoutVim,
        cwd: "/w",
        workspace: {
          ...(fixture.workspace as Record<string, unknown>),
          current_dir: "/w",
          project_dir: "/w",
        },
      };
      const rendered = strip(
        await new ProviderRegistry({
          runtime: new MockPlatformRuntime({
            env: { NO_COLOR: "1", AGENT_STATUSBAR_COLUMNS: String(width) },
          }),
        }).render({ input: JSON.stringify(payload), agent: "claude" }),
      );
      // The usage cell is on the line, so the test cannot pass by its being dropped.
      expect(rendered).toContain("Context 8% │ 5h: 24% │ 7d: 41% │ $: 63%");
      expect(rendered).not.toMatch(BAR);
    });
  }

  test("draws the context and usage bars at 80 columns on Claude", async () => {
    const rendered = strip(
      await new ProviderRegistry({
        runtime: new MockPlatformRuntime({ env: { NO_COLOR: "1", AGENT_STATUSBAR_COLUMNS: "80" } }),
      }).render({ input: JSON.stringify(fixture), agent: "claude" }),
    );
    expect(rendered).toContain("Context █░░░░░░░░░ 8%");
    expect(rendered).toContain("5h ██░░░░░░░░ 24%");
  });

  test("draws the context and usage bars at 80 columns on Antigravity", async () => {
    // The preview payload without its reset times, so the meters row fits 80 columns whole.
    const payload = JSON.parse(previewRequest("antigravity", 80).input) as {
      quota: Record<string, Record<string, unknown>>;
    };
    for (const bucket of Object.values(payload.quota)) {
      delete bucket.reset_time;
    }
    const rendered = strip(
      await new ProviderRegistry({
        runtime: createPreviewRuntime(new MockPlatformRuntime({ env: { NO_COLOR: "1" } })),
      }).render({ input: JSON.stringify(payload), agent: "antigravity" }),
    );
    expect(rendered).toContain("Context █░░░░░░░░░ 12%");
    expect(rendered).toContain("5h ████░░░░░░ 40%");
  });
});

function taskRow(columns: number): string {
  const input = JSON.stringify({
    columns,
    tasks: [
      {
        id: "task-1",
        name: "Explore",
        status: "running",
        model: "claude-opus-4-6",
        contextWindowSize: 200_000,
        tokenCount: 50_000,
      },
    ],
  });
  const output = renderAgentPanelRows(input, plainConfig(), NOW);
  return (JSON.parse(output) as { content: string }).content;
}

describe("the default task row authors its bar from 80 columns", () => {
  for (const columns of [79]) {
    test(`prints context as a percentage at ${columns} columns`, () => {
      const row = taskRow(columns);
      expect(row).toContain("25%");
      expect(row).not.toMatch(BAR);
    });
  }

  for (const columns of [80, 120]) {
    test(`draws the context bar at ${columns} columns`, () => {
      expect(taskRow(columns)).toContain("█░░░░ 25%");
    });
  }

  test("draws as many bar cells as an authored `width` says", () => {
    const input = JSON.stringify({
      columns: 120,
      tasks: [{ id: "task-1", contextWindowSize: 200_000, tokenCount: 100_000 }],
    });
    const config = plainConfig({
      agentPanel: { line: [{ type: "context", style: "bar", width: 10 }] },
    });
    const output = renderAgentPanelRows(input, config, NOW);
    expect((JSON.parse(output) as { content: string }).content).toBe("█████░░░░░ 50%");
  });
});

describe("the compositor owns the in-cell delimiter", () => {
  test("joins every joining widget with ` │ ` in the detail tier under the default separator", () => {
    const colored = joinCtx(withoutIcons({ ...defaultConfig(), color: true }));
    for (const [descriptor, expected] of joiners) {
      expect(strip(hudLine([descriptor], joinCtx(), 200)), descriptor.type).toBe(expected(" │ "));
      const joins = joinsOf(renderWidgetSpans(descriptor, colored));
      expect(joins.length, descriptor.type).toBeGreaterThan(0);
      for (const span of joins) {
        expect(span.kind === "join" && span.style?.fg, descriptor.type).toBe(
          colored.config.theme.detail,
        );
      }
    }
  });

  test("follows an authored separator's glyph", () => {
    for (const [descriptor, expected] of joiners) {
      expect(strip(hudLine([descriptor], joinCtx(), 200, " | ")), descriptor.type).toBe(
        expected(" | "),
      );
    }
  });

  test("falls back to `│` under the powerline, cyberpunk and minimal presets", () => {
    for (const name of ["powerline", "cyberpunk", "minimal"] as const) {
      const preset = BUILTIN_PRESETS[name];
      expect(preset.separator?.trim(), name).toBe("");
      const config = plainConfig(preset.powerline ? { powerline: { ...preset.powerline } } : {});
      for (const [descriptor, expected] of joiners) {
        expect(
          strip(hudLine([descriptor], joinCtx(config), 200, preset.separator)),
          `${name} ${descriptor.type}`,
        ).toContain(expected(" │ "));
      }
    }
  });

  test("resolves joins on the deferred render path too", () => {
    const ctx = makeWidgetCtx({ snapshot: {}, config: plainConfig(), readings: {}, now: NOW });
    const lines: Array<Array<WidgetDescriptor>> = [
      [{ type: "tools" }],
      [{ type: "agents", style: "inline" }],
    ];
    const plan = hudPlan(lines, ctx, 200, " | ", new Set(["activity"]));
    expect([...plan.needs]).toEqual(["activity"]);
    const finished = strip(plan.finish({ ...ctx, readings: { activity } }));
    expect(finished).toBe("Read ×1 | Edit ×1\nExplore (<1s) | Plan (<1s)");
  });

  test("draws the delimiter without detail colour under detail = false, and in detail_fg when set", () => {
    const config = withoutIcons({ ...defaultConfig(), color: true });
    const ctx = joinCtx(config);
    for (const [descriptor] of joiners) {
      const off = joinsOf(renderWidgetSpans({ ...descriptor, detail: false }, ctx));
      expect(off.length, descriptor.type).toBeGreaterThan(0);
      for (const span of off) {
        // `cost` draws in the detail slot as its widget colour, so only the tier is withdrawn there.
        if (descriptor.type !== "cost") {
          expect(span.kind === "join" && span.style?.fg, descriptor.type).not.toEqual(
            config.theme.detail,
          );
        }
      }
      const tinted = joinsOf(renderWidgetSpans({ ...descriptor, detail_fg: "#ff0000" }, ctx));
      for (const span of tinted) {
        expect(span.kind === "join" && span.style?.fg, descriptor.type).toEqual(
          parseColor("#ff0000"),
        );
      }
    }
    // Through the compositor, the resolved delimiter keeps the join's colour.
    const bytes = hudLine([{ type: "flags", detail_fg: "#ff0000" }], ctx, 200);
    expect(bytes).toContain(`${sgrOf(parseColor("#ff0000"))} │ `);
    const usageOff = renderWidgetSpans({ type: "usage", style: "text", detail: false }, ctx);
    expect(
      joinsOf(usageOff).every((span) => span.kind === "join" && span.style === undefined),
    ).toBe(true);
  });

  test("measures a cell with the delimiter it prints, so a line that fits only at 1 column degrades", () => {
    // `FAST │ THINKING │ $1.25` is 23 columns; counting each delimiter as 1 column would make it 21.
    const line: Array<WidgetDescriptor> = [{ type: "flags" }, { type: "cost", format: "money" }];
    const ctx = joinCtx();
    expect(strip(hudLine(line, ctx, 23))).toBe("FAST │ THINKING │ $1.25");
    const degraded = strip(hudLine(line, ctx, 21));
    expect(visibleLen(degraded)).toBeLessThanOrEqual(21);
    expect(degraded).not.toBe("FAST │ THINKING │ $1.25");
    expect(degraded).toEndWith("…");
  });

  test("measures the frame's delimiter rather than the join's fallback text", () => {
    // ` ‖‖ ` prints 4 columns where the fallback ` │ ` would measure 3: `FAST ‖‖ THINKING` is 16.
    const ctx = joinCtx();
    expect(strip(hudLine([{ type: "flags" }], ctx, 16, " ‖‖ "))).toBe("FAST ‖‖ THINKING");
    const cut = strip(hudLine([{ type: "flags" }], ctx, 15, " ‖‖ "));
    expect(visibleLen(cut)).toBeLessThanOrEqual(15);
    expect(cut).toEndWith("…");
  });
});
