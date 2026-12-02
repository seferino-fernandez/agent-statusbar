import { describe, expect, test } from "bun:test";
import type { WidgetDescriptor } from "../../src/config/types";
import { defaultConfig } from "../../src/config/cascade";
import { antigravityProvider } from "../../src/providers/antigravity";
import { claudeProvider } from "../../src/providers/claude";
import type { HudSnapshot } from "../../src/providers/snapshot";
import { renderWidget } from "../../src/widgets/catalog";
import { makeWidgetCtx } from "../helpers/widgetContext";
import { documentedPayload } from "../helpers/fixtures";

const NOW = new Date("2026-08-07T12:00:00.000Z");

function descriptor(options: Omit<Partial<WidgetDescriptor>, "type"> = {}): WidgetDescriptor {
  return { type: "usage", ...options };
}

function render(
  snapshot: HudSnapshot,
  options: Omit<Partial<WidgetDescriptor>, "type"> = {},
): string {
  return renderWidget(
    descriptor(options),
    makeWidgetCtx({ snapshot, config: { ...defaultConfig(), color: false }, now: NOW }),
  );
}

describe("usage widget", () => {
  test("Claude normalization preserves the required 5h, 7d, spend order and milliseconds", async () => {
    const snapshot = claudeProvider.createSnapshot(
      {
        cost: {},
        rate_limits: {
          seven_day: { used_percentage: 42, resets_at: 2000 },
          spend_limit: { used_percentage: 125, resets_at: 3000 },
          five_hour: { used_percentage: 15, resets_at: 1000 },
        },
      },
      NOW,
    );

    expect(snapshot?.usage).toEqual([
      { label: "5h", usedPercent: 15, resetsAt: 1_000_000 },
      { label: "7d", usedPercent: 42, resetsAt: 2_000_000 },
      { label: "$", usedPercent: 125, resetsAt: 3_000_000 },
    ]);
  });

  test("Antigravity normalization orders the model family's 5h and weekly windows as used fractions", async () => {
    const snapshot = antigravityProvider.createSnapshot(
      {
        product: "antigravity",
        model: { display_name: "Gemini 2.5 Pro" },
        quota: {
          "gemini-weekly": {
            remaining_fraction: 0.16,
            reset_time: "2026-08-09T12:00:00.000Z",
          },
          "3p-5h": { remaining_fraction: 0.9, reset_time: "2026-08-07T14:00:00.000Z" },
          "gemini-5h": {
            remaining_fraction: 0.61,
            reset_time: "2026-08-07T13:00:00.000Z",
          },
        },
      },
      NOW,
    );

    expect(snapshot?.usage).toEqual([
      { label: "5h", usedPercent: 39, resetsAt: Date.parse("2026-08-07T13:00:00.000Z") },
      { label: "wk", usedPercent: 84, resetsAt: Date.parse("2026-08-09T12:00:00.000Z") },
    ]);
  });

  // Claude statusline docs: each `rate_limits` window may be independently absent, and Claude Code
  // drops a window once its `resets_at` passes. Whichever one goes, the survivor renders alone
  // (with no empty slot or stray delimiter where the dropped one was), and a surviving 7d window
  // leads the line, so it takes the first window's bar.
  test.each([
    ["five_hour", "7d ██░░░░░░░░ 17% (resets 5d 3h)"],
    ["seven_day", "5h ████░░░░░░ 38% (resets 1d 7h)"],
  ] as const)(
    "a %s window Claude dropped at its reset leaves the other to render alone",
    async (dropped, expected) => {
      const rateLimits = {
        five_hour: { used_percentage: 38.4, resets_at: 1_786_215_600 },
        seven_day: { used_percentage: 17.2, resets_at: 1_786_548_600 },
      } as const;
      const { [dropped]: _dropped, ...remaining } = rateLimits;
      const snapshot = claudeProvider.createSnapshot(
        { ...documentedPayload("claude"), rate_limits: remaining },
        NOW,
      );
      if (!snapshot) {
        throw new Error("the fixture did not normalize to a Claude snapshot");
      }

      expect(render(snapshot)).toBe(expected);
    },
  );

  test("a later window gains a bar only at eighty percent", () => {
    expect(
      render({
        usage: [
          { label: "5h", usedPercent: 40 },
          { label: "7d", usedPercent: 79 },
        ],
      }),
    ).toBe("5h ████░░░░░░ 40% │ 7d: 79%");
    expect(
      render({
        usage: [
          { label: "5h", usedPercent: 40 },
          { label: "7d", usedPercent: 80 },
        ],
      }),
    ).toBe("5h ████░░░░░░ 40% │ 7d ████████░░ 80%");
  });

  test("countdown, clock, off, and passed resets obey their distinct suffix contracts", () => {
    const resetsAt = NOW.getTime() + 45 * 60_000;
    const clock = new Date(resetsAt);
    const hhmm = `${String(clock.getHours()).padStart(2, "0")}:${String(clock.getMinutes()).padStart(2, "0")}`;
    const snapshot: HudSnapshot = { usage: [{ label: "5h", usedPercent: 15, resetsAt }] };

    expect(render(snapshot, { style: "text" })).toBe("5h: 15% (resets 45m)");
    expect(render(snapshot, { style: "text", reset: "clock" })).toBe(`5h: 15% (resets ${hhmm})`);
    expect(render(snapshot, { style: "text", reset: "off" })).toBe("5h: 15%");
    expect(
      render(
        { usage: [{ label: "5h", usedPercent: 15, resetsAt: NOW.getTime() - 1 }] },
        { style: "text" },
      ),
    ).toBe("5h: 15%");
    expect(
      render(
        { usage: [{ label: "wk", usedPercent: 42, resetsAt: NOW.getTime() + 25 * 60 * 60_000 }] },
        { style: "text", reset: "clock" },
      ),
    ).toBe("wk: 42%");
  });

  test("fractional usedPercent renders as the nearest whole percent", () => {
    expect(render({ usage: [{ label: "5h", usedPercent: 37.6 }] }, { style: "text" })).toBe(
      "5h: 38%",
    );
  });

  test("spend above one hundred keeps its real number while the shared bar stays full", () => {
    expect(render({ usage: [{ label: "$", usedPercent: 125 }] })).toBe("$ ██████████ 125%");
  });

  test("undefined and empty usage render no widget", () => {
    expect(render({})).toBe("");
    expect(render({ usage: [] })).toBe("");
  });

  test("style text suppresses every bar without dropping numeric readings", () => {
    expect(
      render(
        {
          usage: [
            { label: "5h", usedPercent: 40 },
            { label: "7d", usedPercent: 91 },
          ],
        },
        { style: "text" },
      ),
    ).toBe("5h: 40% │ 7d: 91%");
  });
});
