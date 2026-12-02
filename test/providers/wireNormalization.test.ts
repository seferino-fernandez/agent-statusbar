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
  // Unrecognised raw values fall through to title-casing rather than being dropped.
  expect(await render("custom_busy_mode")).toBe("Custom_busy_mode");
  expect(await render("working")).toBe("Working");
  expect(await render("tool_use")).toBe("Tool Use");
  expect(await render("initializing")).toBe("Init");
});
