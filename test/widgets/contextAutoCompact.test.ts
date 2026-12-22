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
  version?: string,
): WidgetRenderContext {
  const base = documentedPayload(name);
  const snapshot = provider.createSnapshot(
    {
      ...base,
      ...(version === undefined ? {} : { version }),
      context_window: { ...(base.context_window as object), ...context_window },
    },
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

// Both Claude Code (since 2.1.336) and Antigravity CLI (observed in 1.5.30) can count
// `context_window.used_percentage` against an auto-compact / effective window that the payload does
// not carry, while `context_window_size` stays the model's full window. Both compute the percentage
// from `total_input_tokens` over that window, so the two are one window exactly when the percentage
// is within whole-percent rounding of `total_input_tokens / context_window_size`.
describe("unstated effective context window: a size is drawn only when used_percentage agrees with it", () => {
  // 335k is 84% of a 400k auto-compact window and 34% of the 1M window: `84% (335k/1M)` printed a
  // fraction that contradicts the percentage beside it.
  test.each([
    [{ type: "context" }, "Context ████████░░ 84% (335k)"],
    [{ type: "context", format: "tokens" }, "Context ████████░░ 335k"],
    [{ type: "context", style: "tokens" }, "Context 84% (335k)"],
    [{ type: "context", format: "percent" }, "Context ████████░░ 84%"],
  ] as const satisfies ReadonlyArray<readonly [WidgetDescriptor, string]>)(
    "Claude with a smaller auto-compact window: %j drops the window size",
    (widget, expected) => {
      expect(renderWidget(widget, claude(84))).toBe(expected);
    },
  );

  test("Claude with no smaller auto-compact window: the percentage is the token ratio and the size stays", () => {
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

  // Observed on Antigravity CLI 1.5.24, on a Gemini and a Claude model: `used_percentage` is
  // `total_input_tokens / context_window_size`, unrounded, and `total_output_tokens` is outside it.
  // The percentage counts against the window the payload sends, so the size stays beside it.
  test.each([
    {
      model: "Gemini 4 Hydrogen (Low)",
      context_window: {
        total_input_tokens: 21_351,
        total_output_tokens: 2,
        context_window_size: 1_048_576,
        used_percentage: 2.0361900329589844,
        remaining_percentage: 97.96380996704102,
        current_usage: {
          input_tokens: 14_981,
          output_tokens: 2,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
      expected: "Context ░░░░░░░░░░ 2% (21k/1M)",
    },
    {
      model: "Claude Sonnet 5.5 (Low)",
      context_window: {
        total_input_tokens: 20_314,
        total_output_tokens: 8,
        context_window_size: 1_000_000,
        used_percentage: 2.0313999999999997,
        remaining_percentage: 97.9686,
        current_usage: {
          input_tokens: 395,
          output_tokens: 4,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 21_612,
        },
      },
      expected: "Context ░░░░░░░░░░ 2% (20k/1M)",
    },
  ])("Antigravity on $model: the percentage is the token ratio and the size stays", (observed) => {
    const antigravity = contextOf(antigravityProvider, "antigravity", observed.context_window);
    expect(renderWidget({ type: "context" }, antigravity)).toBe(observed.expected);
  });

  // Observed live on Antigravity CLI 1.5.30 on Gemini 4 Neon (High): `used_percentage` is
  // `total_input_tokens / 512_000 * 100` (exact to IEEE-754 precision) while `context_window_size`
  // remains `1_048_576`. Printing `/1M` beside the percentage contradicts the bar and percentage, so
  // the 512k is worked back out of it, from 10% up.
  test.each([
    {
      label: "1.5.30 live sample (31k of unstated 512k window)",
      context_window: {
        total_input_tokens: 30_717,
        total_output_tokens: 33_924,
        context_window_size: 1_048_576,
        used_percentage: 5.9994140625,
        remaining_percentage: 94.0005859375,
        current_usage: {
          input_tokens: 2849,
          output_tokens: 221,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 22_377,
        },
      },
      expected: "Context █░░░░░░░░░ 6% (31k)",
    },
    {
      label: "1.5.30 live sample (60k of unstated 512k window)",
      context_window: {
        total_input_tokens: 59_579,
        total_output_tokens: 104_714,
        context_window_size: 1_048_576,
        used_percentage: 11.6365234375,
        remaining_percentage: 88.3634765625,
        current_usage: {
          input_tokens: 2656,
          output_tokens: 72,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 50_924,
        },
      },
      expected: "Context █░░░░░░░░░ 12% (60k/512k)",
    },
    {
      label: "1.5.30 mid-session (252k of unstated 512k window)",
      context_window: {
        total_input_tokens: 252_000,
        context_window_size: 1_048_576,
        used_percentage: 49.21875,
        remaining_percentage: 50.78125,
      },
      expected: "Context █████░░░░░ 49% (252k/512k)",
    },
  ])("Antigravity $label: shows the window the percentage counts against", (observed) => {
    const antigravity = contextOf(antigravityProvider, "antigravity", observed.context_window);
    expect(renderWidget({ type: "context" }, antigravity)).toBe(observed.expected);
  });

  test("a limit already passed is still the denominator", () => {
    // 566.5k against 512k is 110.6%, drawn as a full bar.
    const antigravity = contextOf(antigravityProvider, "antigravity", {
      total_input_tokens: 566_500,
      context_window_size: 1_048_576,
      used_percentage: 110.64453125,
    });
    expect(renderWidget({ type: "context", style: "tokens" }, antigravity)).toBe(
      "Context 100% (567k/512k)",
    );
  });

  test("a version that did not count against the limit gives the count alone", () => {
    const window = {
      total_input_tokens: 252_000,
      context_window_size: 1_048_576,
      used_percentage: 49.21875,
    };
    for (const version of ["1.5.24", "", "unknown"]) {
      expect(
        renderWidget(
          { type: "context" },
          contextOf(antigravityProvider, "antigravity", window, version),
        ),
        version,
      ).toBe("Context █████░░░░░ 49% (252k)");
    }
  });

  // The docs' example payload reads 14.24% beside 88k of 1M (`8.42%`), so its window size does not
  // explain the percentage, and its two decimals are enough for a steady figure.
  test("Antigravity's documented payload shows the window its percentage implies", () => {
    const antigravity = contextOf(antigravityProvider, "antigravity", {});
    expect(renderWidget({ type: "context" }, antigravity)).toBe(
      "Context █░░░░░░░░░ 14% (88k/620k)",
    );
  });
});
