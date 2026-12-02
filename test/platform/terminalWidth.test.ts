import { expect, test } from "bun:test";
import { resolveTerminalWidth } from "../../src/platform/terminalWidth";
import { strip, truncateToWidth, visibleLen } from "../../src/text/ansi";
import { resolvedConfig, tomlSource } from "../helpers/config";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import type { ConfigSource } from "../../src/config/types";
import { ProviderRegistry } from "../../src/providers/registry";
import { renderHud } from "../helpers/providerRegistry";
import { documentedPayload } from "../helpers/fixtures";

/** A sealed runtime whose only external reading is the width the terminal reports. */
function runtimeAtWidth(
  columns: number | undefined,
  env: Record<string, string | undefined> = {},
): MockPlatformRuntime {
  return new MockPlatformRuntime({ env, terminalColumns: columns });
}

const noTty = runtimeAtWidth(undefined);

test("payload width wins over everything else", () => {
  expect(
    resolveTerminalWidth(
      150,
      runtimeAtWidth(213, { COLUMNS: "80", AGENT_STATUSBAR_COLUMNS: "90" }),
    ),
  ).toBe(150);
});

test("AGENT_STATUSBAR_COLUMNS overrides COLUMNS", () => {
  const runtime = runtimeAtWidth(213, { COLUMNS: "80", AGENT_STATUSBAR_COLUMNS: "200" });
  expect(resolveTerminalWidth(undefined, runtime)).toBe(200);
});

test("COLUMNS is used when no payload width is present", () => {
  expect(resolveTerminalWidth(undefined, runtimeAtWidth(213, { COLUMNS: "132" }))).toBe(132);
});

test("resolving a width never spawns a shell, with a terminal or without one", () => {
  // A shell fallback between the stdout columns and 80 would run on
  // every render with no terminal, so it is the second half below that goes red if one is added.
  // Both runtimes are sealed, so the width path is the only thing that could put a call here.
  const answering = runtimeAtWidth(118);
  expect(resolveTerminalWidth(undefined, answering)).toBe(118);
  expect(answering.getExecCalls()).toEqual([]);

  const silent = runtimeAtWidth(undefined);
  expect(resolveTerminalWidth(undefined, silent)).toBe(80);
  expect(silent.getExecCalls()).toEqual([]);
});

test("rejects nonsense widths rather than propagating them", () => {
  expect(resolveTerminalWidth(0, noTty)).toBe(80);
  expect(resolveTerminalWidth(-10, noTty)).toBe(80);
  expect(resolveTerminalWidth(Number.NaN, noTty)).toBe(80);
  expect(
    resolveTerminalWidth(undefined, runtimeAtWidth(undefined, { COLUMNS: "not-a-number" })),
  ).toBe(80);
  expect(resolveTerminalWidth(undefined, runtimeAtWidth(undefined, { COLUMNS: "999999" }))).toBe(
    80,
  );
});

test("the attached stdout answers after COLUMNS and before the 80-column fallback", () => {
  // Step 4 is a hand-run: stdout is the terminal, so the runtime reports its columns. A width the
  // terminal cannot render at is no answer, and the order falls through to 80.
  expect(resolveTerminalWidth(undefined, runtimeAtWidth(141))).toBe(141);
  expect(resolveTerminalWidth(undefined, runtimeAtWidth(0))).toBe(80);
});

test("the stdout columns are asked on every render, not remembered between them", () => {
  let asked = 0;
  const runtime = runtimeAtWidth(undefined);
  runtime.terminalColumns = () => {
    asked += 1;
    return asked === 1 ? 137 : 92;
  };

  expect(resolveTerminalWidth(undefined, runtime)).toBe(137);
  expect(resolveTerminalWidth(undefined, runtime)).toBe(92);
  expect(asked).toBe(2);
});

/**
 * Claude Code never sends `terminal_width`, so without the resolver every Claude render would
 * fall to the 80-column fallback and produce byte-identical output at every terminal size.
 */
test("a Claude payload with no terminal_width still respects the real width", async () => {
  const payload = {
    model: { id: "claude-opus-5", display_name: "Opus 5" },
    cwd: "/tmp/project",
    cost: { total_cost_usd: 1.87, total_duration_ms: 415_000 },
    context_window: {
      total_input_tokens: 120_000,
      context_window_size: 1_000_000,
      used_percentage: 41.2,
    },
    rate_limits: {
      five_hour: { used_percentage: 33, resets_at: 1_786_000_000 },
      seven_day: { used_percentage: 61, resets_at: 1_786_400_000 },
    },
    // Deliberately no terminal_width: this is what Claude Code actually sends.
  };

  const cfg = await resolvedConfig({}, "claude");
  const wide = await renderHud(payload, cfg, {
    agent: "claude",
    runtime: new MockPlatformRuntime(),
  });

  const narrow = await renderHud(payload, cfg, {
    agent: "claude",
    runtime: new MockPlatformRuntime({ env: { COLUMNS: "60" } }),
  });

  expect(narrow).not.toBe(wide);
  for (const line of narrow.split("\n")) {
    expect(visibleLen(line)).toBeLessThanOrEqual(60);
  }
});

test("dropping a widget leaves a marker instead of failing silently", async () => {
  const payload = {
    model: { id: "claude-opus-5", display_name: "Opus 5" },
    cwd: "/tmp/project",
    cost: { total_cost_usd: 1.87, total_duration_ms: 415_000 },
    context_window: {
      total_input_tokens: 120_000,
      context_window_size: 1_000_000,
      used_percentage: 41.2,
    },
    rate_limits: {
      five_hour: { used_percentage: 33, resets_at: 1_786_000_000 },
      seven_day: { used_percentage: 61, resets_at: 1_786_400_000 },
    },
  };

  const cfg = await resolvedConfig(
    {
      color: false,
      layout: {
        lines: [
          [
            { type: "context", style: "percent", priority: 100 },
            { type: "cost", priority: 10 },
          ],
        ],
      },
    },
    "claude",
  );
  const out = await renderHud(payload, cfg, {
    agent: "claude",
    runtime: new MockPlatformRuntime({ env: { AGENT_STATUSBAR_COLUMNS: "16" } }),
  });

  // At 16 columns, context survives but cost cannot fit. The marker stays on the
  // partially surviving row so the missing cost cannot look like a zero reading.
  expect(out).toBe("Context 41% …");
  expect(out).not.toContain("$1.87");
  expect(out).toContain("…");
});

function rejectedConfig(): ConfigSource {
  return tomlSource(
    {
      color: false,
      theme: { icons: "none" },
      layout: { lines: [["model", "no_such_widget", "agent_state"]] },
    },
    "/test-rejected-config.toml",
  );
}

async function renderRejectedConfig(width: number): Promise<string> {
  return new ProviderRegistry({ runtime: new MockPlatformRuntime() }).render({
    agent: "antigravity",
    input: JSON.stringify({
      product: "antigravity",
      model: { display_name: "Gemini 3.7 Flash (High)" },
      agent_state: "idle",
      terminal_width: width,
    }),
    configSource: rejectedConfig(),
  });
}

test.each([10, 19, 20, 60])(
  "rejected config fallback stays within a %i-column terminal",
  async (width) => {
    const rendered = strip(await renderRejectedConfig(width));
    const rows = rendered.split("\n");

    expect(rows.every((row) => visibleLen(row) <= width)).toBe(true);

    if (width <= 19) {
      expect(rendered).toBe(truncateToWidth("⚠ config ignored", width));
      return;
    }

    expect(rendered).toStartWith("⚠ config ignored │ ");
    expect(rendered.slice("⚠ config ignored │ ".length)).not.toBe("");
  },
);

async function renderRejectedClaude(width: number): Promise<string> {
  return new ProviderRegistry({
    runtime: new MockPlatformRuntime({ env: { COLUMNS: String(width) } }),
  }).render({
    agent: "claude",
    input: JSON.stringify(documentedPayload("claude")),
    configSource: rejectedConfig(),
  });
}

test("the rejected-config fallback never draws a row wider than the terminal, on either provider, at every width from 1 to 130", async () => {
  const failures: Array<string> = [];
  for (let width = 1; width <= 130; width += 1) {
    const renders = {
      antigravity: await renderRejectedConfig(width),
      claude: await renderRejectedClaude(width),
    };
    for (const [agent, rendered] of Object.entries(renders)) {
      for (const row of strip(rendered).split("\n")) {
        if (visibleLen(row) > width) {
          failures.push(`${agent} @${width}: ${visibleLen(row)} wide`);
        }
      }
    }
  }
  expect(failures).toEqual([]);
});

test("rejects non-integer or trailing-garbage COLUMNS and AGENT_STATUSBAR_COLUMNS values", () => {
  expect(
    resolveTerminalWidth(undefined, new MockPlatformRuntime({ env: { COLUMNS: "80px" } })),
  ).toBe(80);
  expect(
    resolveTerminalWidth(
      undefined,
      new MockPlatformRuntime({ env: { AGENT_STATUSBAR_COLUMNS: "120px", COLUMNS: "95" } }),
    ),
  ).toBe(95);
  expect(
    resolveTerminalWidth(undefined, new MockPlatformRuntime({ env: { COLUMNS: "120.5" } })),
  ).toBe(80);
});
