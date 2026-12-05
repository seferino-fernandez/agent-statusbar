import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../../src/config/cascade";
import type { HudSnapshot } from "../../src/providers/snapshot";
import { renderWidget, renderWidgetSpans } from "../../src/widgets/catalog";
import type { WidgetRenderContext } from "../../src/widgets/types";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { makeWidgetCtx } from "../helpers/widgetContext";
import { paint, plain } from "../helpers/ansi";
import { renderHud } from "../helpers/providerRegistry";
import { documentedPayload } from "../helpers/fixtures";

const cwd = "/Users/dev/my-project";
const escape = String.fromCharCode(27);
const terminalEscapePayload = `${escape}[41mred${escape}[2Aup${escape}]8;;https://example.test`;

function expectNoPayloadEscapes(rendered: string): void {
  expect(paint(rendered).every((cell) => cell.bg !== `${escape}[41m`)).toBe(true);
}

function contextFor(snapshot: HudSnapshot, contextPercent: number): WidgetRenderContext {
  return makeWidgetCtx({
    snapshot: { ...snapshot, contextPercent },
    config: defaultConfig(),
    readings: { gitBranch: "main" },
    cwd: snapshot.workspace?.currentDir || snapshot.cwd || "",
  });
}

function context75(): WidgetRenderContext {
  const context = contextFor(
    { contextWindow: { totalInputTokens: 150_000, contextWindowSize: 200_000 } },
    75,
  );
  context.config = { ...context.config, color: false };
  return context;
}

describe("workspace widget upgrades", () => {
  test.each(["antigravity", "claude"] as const)(
    "strips terminal escapes from %s lifecycle output",
    async (agent) => {
      // Antigravity's payload carries its width; `resolveTerminalWidth`
      // (`src/platform/terminalWidth.ts`) takes a Claude render's from the runtime.
      const marker =
        agent === "claude"
          ? { cost: { total_cost_usd: 0.1 } }
          : { agent_state: "idle", terminal_width: 120 };
      const rendered = await renderHud(
        {
          ...marker,
          cwd: `/work/${terminalEscapePayload}-directory`,
          model: { display_name: `${agent} ${terminalEscapePayload}-model` },
        },
        defaultConfig(),
        {
          agent,
          runtime: new MockPlatformRuntime({
            env: agent === "claude" ? { AGENT_STATUSBAR_COLUMNS: "120" } : {},
          }),
        },
      );
      expect(paint(rendered).every((cell) => cell.bg !== `${escape}[41m`)).toBe(true);
    },
  );

  test("composes fish-style cwd text inside OSC-8 only when explicitly enabled with color", () => {
    const context = contextFor({ cwd }, 0);
    const enabled = renderWidgetSpans(
      { type: "cwd", style: "fish", format: "hyperlink", icon: false },
      context,
    );
    const osc = String.fromCharCode(27);
    expect(plain(enabled)).toBe(
      `${osc}]8;;${pathToFileURL(path.resolve(cwd)).href}${osc}\\U/d/my-project${osc}]8;;${osc}\\`,
    );

    const disabled = renderWidgetSpans({ type: "cwd", style: "fish", icon: false }, context);
    expect(plain(disabled)).toBe("U/d/my-project");

    context.config = { ...context.config, color: false };
    expect(
      plain(
        renderWidgetSpans(
          { type: "cwd", style: "fish", format: "hyperlink", icon: false },
          context,
        ),
      ),
    ).toBe(plain(renderWidgetSpans({ type: "cwd", style: "fish", icon: false }, context)));
  });

  test("links only absolute cwd values and encodes their file URLs", () => {
    const absoluteCwd = "/Users/dev/a space/#hash/%percent/日本語";
    const absolute = renderWidgetSpans(
      { type: "cwd", format: "hyperlink", icon: false },
      contextFor({ cwd: absoluteCwd }, 0),
    );
    const osc = String.fromCharCode(27);
    const url = "file:///Users/dev/a%20space/%23hash/%25percent/%E6%97%A5%E6%9C%AC%E8%AA%9E";
    expect(plain(absolute)).toBe(`${osc}]8;;${url}${osc}\\日本語${osc}]8;;${osc}\\`);

    const relativeCwd = "attacker.example/share";
    const relative = renderWidgetSpans(
      { type: "cwd", format: "hyperlink", icon: false },
      contextFor({ cwd: relativeCwd }, 0),
    );
    expect(plain(relative)).toBe("share");
  });

  test.each([85])("appends the current-usage breakdown at %i%% context", (ctxPct) => {
    const context = contextFor(
      {
        contextWindow: {
          totalInputTokens: 170_000,
          contextWindowSize: 200_000,
          currentUsage: {
            inputTokens: 12_000,
            cacheReadInputTokens: 8000,
            cacheCreationInputTokens: 1000,
            outputTokens: 500,
          },
        },
      },
      ctxPct,
    );
    context.config = { ...context.config, color: false };
    expect(renderWidget({ type: "context", style: "bar" }, context)).toContain(
      " (in: 12k, cache: 9k)",
    );
  });

  // Claude statusline docs: `context_window.current_usage` is `null` before the first API call and
  // again after `/compact` until the next call repopulates it. The docs fix nothing else about that
  // payload, so every other field keeps its pre-compact value here, at a percentage the breakdown
  // renders at: the null is then the only thing that can change the line. Both renders share one
  // runtime, so a persisted Reading or any cache the lifecycle kept would be in reach of the second.
  // 418k is 42% of the 1M window, so the 90% counts against a smaller auto-compact window and the
  // token count stands without the window size.
  test("after /compact a null current_usage drops the breakdown rather than repeating the last one", async () => {
    const beforeCompact = {
      ...documentedPayload("claude"),
      context_window: {
        total_input_tokens: 417_820,
        context_window_size: 1_000_000,
        used_percentage: 90,
        current_usage: {
          input_tokens: 82_310,
          cache_creation_input_tokens: 4096,
          cache_read_input_tokens: 331_410,
        },
      },
    } as const;
    const afterCompact = {
      ...beforeCompact,
      context_window: { ...beforeCompact.context_window, current_usage: null },
    };
    const config = { ...defaultConfig(), color: false, lines: [[{ type: "context" }]] };
    const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_COLUMNS: "120" } });

    expect(await renderHud(beforeCompact, config, { agent: "claude", runtime })).toBe(
      "Context █████████░ 90% (418k) (in: 82k, cache: 336k)",
    );
    expect(await renderHud(afterCompact, config, { agent: "claude", runtime })).toBe(
      "Context █████████░ 90% (418k)",
    );
  });

  test("the context breakdown follows style bar and the percentage alone", () => {
    const context = contextFor({ contextWindow: { currentUsage: { inputTokens: 12_000 } } }, 84);
    context.config = { ...context.config, color: false };
    expect(renderWidget({ type: "context", style: "bar" }, context)).not.toContain("(in:");
    // A payload that reports a narrow terminal changes nothing: no widget reads a width.
    context.snapshot = { ...context.snapshot, contextPercent: 95, terminalWidth: 40 };
    expect(renderWidget({ type: "context", style: "bar" }, context)).toContain("(in: 12k");
    expect(renderWidget({ type: "context", style: "compact" }, context)).not.toContain("(in:");
  });

  // `format = "percent"` is the percentage alone, and an unset `format` reads as
  // `both`, so the default bar keeps its muted token detail.
  describe("format chooses the reading on every style", () => {
    test.each([
      ["percent", "Context ████████░░ 75%"],
      [undefined, "Context ████████░░ 75% (150k/200k)"],
      ["tokens", "Context ████████░░ 150k/200k"],
    ] as const)("the bar with format %p renders %p", (format, expected) => {
      expect(renderWidget({ type: "context", style: "bar", format }, context75())).toBe(expected);
    });

    test.each([
      [undefined, "Context 75% (150k/200k)"],
      ["percent", "Context 75%"],
      ["tokens", "Context 150k/200k"],
    ] as const)("style tokens with format %p renders %p", (format, expected) => {
      expect(renderWidget({ type: "context", style: "tokens", format }, context75())).toBe(
        expected,
      );
    });

    test.each([
      ["compact", undefined],
      ["compact", "tokens"],
      ["compact", "both"],
      ["percent", undefined],
    ] as const)("style %p with format %p renders the percentage alone", (style, format) => {
      expect(renderWidget({ type: "context", style, format }, context75())).toBe("Context 75%");
    });
  });
});

describe("free-text status labels are sanitized", () => {
  test.each([{ cycle_mode: terminalEscapePayload }, { agent_state: terminalEscapePayload }])(
    "does not carry escapes into the statusline",
    async (fields) => {
      const rendered = await renderHud(
        { cwd, workspace: { current_dir: cwd }, ...fields },
        defaultConfig(),
      );
      expectNoPayloadEscapes(rendered);
    },
  );
});
