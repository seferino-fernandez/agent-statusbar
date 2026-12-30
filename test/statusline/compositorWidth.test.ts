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

describe("the default HUD authors its compact forms below 80 columns", () => {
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

  test("measures the frame's delimiter rather than the join's fallback text", () => {
    // ` ‖‖ ` prints 4 columns where the fallback ` │ ` would measure 3: `FAST ‖‖ THINKING` is 16.
    const ctx = joinCtx();
    expect(strip(hudLine([{ type: "flags" }], ctx, 16, " ‖‖ "))).toBe("FAST ‖‖ THINKING");
    const cut = strip(hudLine([{ type: "flags" }], ctx, 15, " ‖‖ "));
    expect(visibleLen(cut)).toBeLessThanOrEqual(15);
    expect(cut).toEndWith("…");
  });
});
