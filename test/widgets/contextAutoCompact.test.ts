import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../../src/config/cascade";
import { antigravityProvider } from "../../src/providers/antigravity";
import { claudeProvider } from "../../src/providers/claude";
import type { ProviderAdapter } from "../../src/providers/adapter";
import { renderWidget } from "../../src/widgets/catalog";
import type { WidgetDescriptor } from "../../src/config/types";
import type { WidgetRenderContext } from "../../src/widgets/types";
import { makeWidgetCtx, WIDGET_CTX_NOW } from "../helpers/widgetContext";
import { documentedPayload } from "../helpers/fixtures";

function contextOf(
  provider: ProviderAdapter,
  name: "claude" | "antigravity",
  context_window: Record<string, unknown>,
): WidgetRenderContext {
  const base = documentedPayload(name);
  const snapshot = provider.createSnapshot(
    { ...base, context_window: { ...(base.context_window as object), ...context_window } },
    WIDGET_CTX_NOW,
  );
  if (!snapshot) {
    throw new Error("the fixture did not normalize to a snapshot");
  }
  return makeWidgetCtx({ snapshot, config: { ...defaultConfig(), color: false } });
}

/** A Claude payload on a 1M model, at `usedPercentage` with `totalInputTokens` in the window. */
const claude = (usedPercentage: number, totalInputTokens = 335_000) =>
  contextOf(claudeProvider, "claude", {
    total_input_tokens: totalInputTokens,
    context_window_size: 1_000_000,
    used_percentage: usedPercentage,
    remaining_percentage: 100 - usedPercentage,
    current_usage: null,
  });

// Since Claude Code 2.1.336, `context_window.used_percentage` counts against the auto-compact
// window, which the payload does not carry, while `context_window_size` stays the full window.
// Claude Code computes the percentage as `total_input_tokens` over that window, rounded, so the
// two are one window exactly when the percentage is the rounded token ratio.
describe("2.1.336: Claude's context percentage counts against the auto-compact window", () => {
  // 335k is 84% of a 400k auto-compact window and 34% of the 1M window: `84% (335k/1M)` printed a
  // fraction that contradicts the percentage beside it.
  test.each([
    [{ type: "context" }, "Context ████████░░ 84% (335k)"],
    [{ type: "context", format: "tokens" }, "Context ████████░░ 335k"],
    [{ type: "context", style: "tokens" }, "Context 84% (335k)"],
    [{ type: "context", format: "percent" }, "Context ████████░░ 84%"],
  ] as const satisfies ReadonlyArray<readonly [WidgetDescriptor, string]>)(
    "a smaller auto-compact window: %j drops the window size",
    (widget, expected) => {
      expect(renderWidget(widget, claude(84))).toBe(expected);
    },
  );

  test("no smaller auto-compact window: the percentage is the token ratio and the size stays", () => {
    expect(renderWidget({ type: "context" }, claude(34))).toBe("Context ███░░░░░░░ 34% (335k/1M)");
    // Rounding half up is not a second window: 335k (33.5%) through 344,999 of 1M are all sent as
    // 34, and 345k as 35.
    expect(renderWidget({ type: "context" }, claude(34, 344_999))).toContain("/1M)");
    expect(renderWidget({ type: "context" }, claude(35, 345_000))).toContain("/1M)");
    // A full window clamps: 1.2M of 1M is sent as 100.
    expect(renderWidget({ type: "context" }, claude(100, 1_200_000))).toContain("/1M)");
  });

  test("the template fields stay the payload's own facts either way", () => {
    const widget = { type: "text", template: "{context.percent}% {context.tokens}/{context.size}" };
    expect(renderWidget(widget, claude(84))).toBe("84% 335k/1M");
    expect(renderWidget(widget, claude(34))).toBe("34% 335k/1M");
  });

  // Antigravity's documented payload reads 14.24% beside 88k of 1M. That example's input plus
  // output tokens over the window it sends come to 14.24%, so the percentage is observed to count
  // against that window, and the size stays beside it.
  test("Antigravity, whose percentage counts against the window it sends, keeps the size", () => {
    const antigravity = contextOf(antigravityProvider, "antigravity", {});
    expect(renderWidget({ type: "context" }, antigravity)).toBe("Context █░░░░░░░░░ 14% (88k/1M)");
  });
});
