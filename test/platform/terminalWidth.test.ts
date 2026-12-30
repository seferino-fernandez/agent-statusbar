import { expect, test } from "bun:test";
import { CLAUDE_COLUMNS_INSET, resolveRenderWidth } from "../../src/platform/terminalWidth";
import { strip, truncateToWidth, visibleLen } from "../../src/text/ansi";
import { tomlSource } from "../helpers/config";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import type { ConfigSource } from "../../src/config/types";
import { ProviderRegistry } from "../../src/providers/registry";
import { documentedPayload } from "../helpers/fixtures";

/** A sealed runtime whose only external reading is the width the terminal reports. */
function runtimeAtWidth(
  columns: number | undefined,
  env: Record<string, string | undefined> = {},
): MockPlatformRuntime {
  return new MockPlatformRuntime({ env, terminalColumns: columns });
}

const noTty = runtimeAtWidth(undefined);

/** The terminal's own width, which every step of the resolution order answers. */
function terminalWidthOf(payloadWidth: number | undefined, runtime: MockPlatformRuntime) {
  return resolveRenderWidth(payloadWidth, runtime).terminal;
}

/** Both widths of a Claude render. */
function claudeWidths(payloadWidth: number | undefined, runtime: MockPlatformRuntime) {
  return resolveRenderWidth(payloadWidth, runtime, CLAUDE_COLUMNS_INSET);
}

test("only a width read from COLUMNS gives up the columns its agent keeps", () => {
  const columns = { COLUMNS: "120" };
  expect(claudeWidths(undefined, runtimeAtWidth(213, columns))).toEqual({
    terminal: 120,
    drawable: 116,
  });
  expect(claudeWidths(100, runtimeAtWidth(213, columns))).toEqual({ terminal: 100, drawable: 100 });
  expect(
    claudeWidths(undefined, runtimeAtWidth(213, { ...columns, AGENT_STATUSBAR_COLUMNS: "90" })),
  ).toEqual({ terminal: 90, drawable: 90 });
  expect(claudeWidths(undefined, runtimeAtWidth(141))).toEqual({ terminal: 141, drawable: 141 });
  expect(claudeWidths(undefined, runtimeAtWidth(undefined))).toEqual({
    terminal: 80,
    drawable: 80,
  });
  // Too narrow to give anything up: one column is still a width a row can be cut to.
  expect(claudeWidths(undefined, runtimeAtWidth(undefined, { COLUMNS: "3" }))).toEqual({
    terminal: 3,
    drawable: 1,
  });
});

test("a Claude row fits inside COLUMNS less the inset, on the layout COLUMNS itself selects", async () => {
  const input = JSON.stringify(documentedPayload("claude"));
  const config = tomlSource(`color = false
[powerline]
enabled = false
[layout]
lines = [[{ type = "text", template = "narrow" }]]
[[layout.breakpoints]]
min_width = 80
lines = [["model", "spacer", { type = "text", template = "end" }]]
`);
  const rowAt = async (agent: "claude" | "antigravity", payload: string) =>
    strip(
      await new ProviderRegistry({
        runtime: runtimeAtWidth(undefined, { COLUMNS: "80" }),
      }).render({ input: payload, agent, configSource: config }),
    );
  const row = await rowAt("claude", input);
  expect(row).toEndWith("end");
  expect(visibleLen(row)).toBe(80 - CLAUDE_COLUMNS_INSET);

  // Antigravity states no such margin, so its row fills the width it was given.
  const { terminal_width: _width, ...antigravity } = documentedPayload("antigravity");
  expect(visibleLen(await rowAt("antigravity", JSON.stringify(antigravity)))).toBe(80);
});

test("payload width wins over everything else", () => {
  expect(
    terminalWidthOf(150, runtimeAtWidth(213, { COLUMNS: "80", AGENT_STATUSBAR_COLUMNS: "90" })),
  ).toBe(150);
});

test("rejects nonsense widths rather than propagating them", () => {
  expect(terminalWidthOf(0, noTty)).toBe(80);
  expect(terminalWidthOf(-10, noTty)).toBe(80);
  expect(terminalWidthOf(Number.NaN, noTty)).toBe(80);
  expect(terminalWidthOf(undefined, runtimeAtWidth(undefined, { COLUMNS: "not-a-number" }))).toBe(
    80,
  );
  expect(terminalWidthOf(undefined, runtimeAtWidth(undefined, { COLUMNS: "999999" }))).toBe(80);
});

test("the attached stdout answers after COLUMNS and before the 80-column fallback", () => {
  // Step 4 is a hand-run: stdout is the terminal, so the runtime reports its columns. A width the
  // terminal cannot render at is no answer, and the order falls through to 80.
  expect(terminalWidthOf(undefined, runtimeAtWidth(141))).toBe(141);
  expect(terminalWidthOf(undefined, runtimeAtWidth(0))).toBe(80);
});

test("the stdout columns are asked on every render, not remembered between them", () => {
  let asked = 0;
  const runtime = runtimeAtWidth(undefined);
  runtime.terminalColumns = () => {
    asked += 1;
    return asked === 1 ? 137 : 92;
  };

  expect(terminalWidthOf(undefined, runtime)).toBe(137);
  expect(terminalWidthOf(undefined, runtime)).toBe(92);
  expect(asked).toBe(2);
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
  expect(terminalWidthOf(undefined, new MockPlatformRuntime({ env: { COLUMNS: "80px" } }))).toBe(
    80,
  );
  expect(
    terminalWidthOf(
      undefined,
      new MockPlatformRuntime({ env: { AGENT_STATUSBAR_COLUMNS: "120px", COLUMNS: "95" } }),
    ),
  ).toBe(95);
  expect(terminalWidthOf(undefined, new MockPlatformRuntime({ env: { COLUMNS: "120.5" } }))).toBe(
    80,
  );
});
