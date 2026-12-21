import { expect, test } from "bun:test";
import type { ConfigSource } from "../../src/config/types";
import { ProviderRegistry } from "../../src/providers/registry";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { normalizeSharedSnapshot } from "../../src/providers/wireNormalization";
import { tomlSource } from "../helpers/config";

function source(document: Record<string, unknown>): ConfigSource {
  return tomlSource(document);
}

const percent = (context_window: unknown) =>
  normalizeSharedSnapshot({ context_window }).contextPercent;

test("the context percentage is used_percentage alone, rounded half up", () => {
  // Token totals are never a reading of their own: 125k of 1M is not 13%.
  expect(percent({ total_input_tokens: 125_000, context_window_size: 1_000_000 })).toBeUndefined();
  expect(percent({ used_percentage: 42.4 })).toBe(42);
  expect(percent({ used_percentage: 42.5 })).toBe(43);
});

test("the context percentage reports no reading rather than a placeholder 0", () => {
  // Absence is not an empty context: without a finite used_percentage there is nothing to report.
  expect(percent(undefined)).toBeUndefined();
  expect(percent({})).toBeUndefined();
  expect(percent({ used_percentage: "42" })).toBeUndefined();
  expect(percent({ context_window_size: 200_000, total_output_tokens: 934 })).toBeUndefined();
  // A finite upstream 0 is a reading, as at the start of an Antigravity session.
  expect(percent({ used_percentage: 0 })).toBe(0);
  expect(
    percent({ total_input_tokens: 0, context_window_size: 1_048_576, used_percentage: 0 }),
  ).toBe(0);
});

const render = async (raw: string) =>
  (
    await new ProviderRegistry({ runtime: new MockPlatformRuntime() }).render({
      input: JSON.stringify({ product: "antigravity", agent_state: raw }),
      configSource: source({ color: false, layout: { lines: [["agent_state"]] } }),
    })
  ).trim();

// `state()`'s raw-value-to-label mapping is module-private in providers/antigravity.ts, so its
// only reachable seam is the full render pipeline's `agent_state` widget.
test("Antigravity's raw agent_state maps to display labels", async () => {
  expect(await render("")).toBe("Idle");
  expect(await render("idle")).toBe("Idle");
  expect(await render("reviewing")).toBe("Reviewing");
  expect(await render("error")).toBe("Error");
  expect(await render("authenticating")).toBe("Auth");
  // Unrecognised raw values fall through to title-casing (with underscores split) rather than being dropped.
  expect(await render("custom_busy_mode")).toBe("Custom Busy Mode");
  expect(await render("working")).toBe("Working");
  expect(await render("tool_use")).toBe("Tool Use");
  expect(await render("initializing")).toBe("Init");
});

test("Antigravity fractional used_percentage flags unstated compaction windows on early turns", async () => {
  const runtime = new MockPlatformRuntime();
  const registry = new ProviderRegistry({ runtime });
  const cfg = source({ color: false, layout: { lines: [["context"]] } });

  // 2,560 / 512,000 = 0.5% vs 2,560 / 1,048,576 = 0.244% (diff 0.256 > 0.05 float tolerance):
  // hides the misleading `/1M` denominator even on early turns.
  const unstated = await registry.render({
    input: JSON.stringify({
      product: "antigravity",
      context_window: {
        total_input_tokens: 2560,
        context_window_size: 1_048_576,
        used_percentage: 0.5,
      },
    }),
    configSource: cfg,
  });
  expect(unstated).toContain("(2.6k)");
  expect(unstated).not.toContain("/1M");

  // Exact match to full window (125,000 / 1,048,576 = 11.92%) keeps `/1M`.
  const exact = await registry.render({
    input: JSON.stringify({
      product: "antigravity",
      context_window: {
        total_input_tokens: 125_000,
        context_window_size: 1_048_576,
        used_percentage: 11.92,
      },
    }),
    configSource: cfg,
  });
  expect(exact).toContain("(125k/1M)");
});
