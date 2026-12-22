import { describe, expect, test } from "bun:test";
import {
  countdown,
  duration,
  formatPlanTier,
  quotedList,
  shortModelName,
  subagentStatus,
  tier,
  tokens,
  truncate,
  truncatePath,
  usd,
} from "../../src/text/format";

describe("format", () => {
  test("quotedList lists one, two and three values as a sentence would", () => {
    expect(quotedList([])).toBe("");
    expect(quotedList(["bar"])).toBe("'bar'");
    expect(quotedList(["bar", "text"])).toBe("'bar' or 'text'");
    expect(quotedList(["auto", "always", "never"])).toBe("'auto', 'always', or 'never'");
  });

  test("tokens limits sub-million decimals to non-round counts below ten thousand", () => {
    expect(tokens(999)).toBe("999");
    expect(tokens(1000)).toBe("1k");
    expect(tokens(1500)).toBe("1.5k");
    expect(tokens(9999)).toBe("10k");
    expect(tokens(10_000)).toBe("10k");
    expect(tokens(12_000)).toBe("12k");
    expect(tokens(12_345)).toBe("12k");
    expect(tokens(45_678)).toBe("46k");
    expect(tokens(999_499)).toBe("999k");
    expect(tokens(999_500)).toBe("1M");
    expect(tokens(999_999)).toBe("1M");
    expect(tokens(1_000_000)).toBe("1M");
    expect(tokens(1_234_567)).toBe("1.2M");
  });

  test("duration omits zero lower units and rejects negative or non-finite elapsed values", () => {
    expect(duration(0)).toBe("<1s");
    expect(duration(999)).toBe("<1s");
    expect(duration(1000)).toBe("1s");
    expect(duration(59_000)).toBe("59s");
    expect(duration(61_000)).toBe("1m 1s");
    expect(duration(180_000)).toBe("3m");
    expect(duration(3_600_000)).toBe("1h");
    expect(duration(3_720_000)).toBe("1h 2m");
    expect(duration(90_000_000)).toBe("1d 1h");
    expect(duration(172_800_000)).toBe("2d");
    expect(duration(-1)).toBe("<1s");
    expect(duration(Number.NaN)).toBe("<1s");
  });

  test("countdown hides expired values, rounds minutes up, shows hours and minutes under 24h", () => {
    const now = new Date("2026-08-07T12:00:00.000Z");

    expect(countdown(now.getTime() - 1, now)).toBe("");
    expect(countdown(undefined, now)).toBe("");

    // Under 60 minutes: shows minutes only
    expect(countdown(now.getTime() + 61_000, now)).toBe("2m");
    expect(countdown(now.getTime() + 30 * 60_000 + 30_000, now)).toBe("31m");
    expect(countdown(now.getTime() + 59 * 60_000, now)).toBe("59m");

    // 60 minutes and above, but under 24 hours: shows hours and minutes
    expect(countdown(now.getTime() + 60 * 60_000, now)).toBe("1h");
    expect(countdown(now.getTime() + 60 * 60_000 + 30_000, now)).toBe("1h 1m");
    expect(countdown(now.getTime() + 61 * 60_000, now)).toBe("1h 1m");
    expect(countdown(now.getTime() + 90 * 60_000, now)).toBe("1h 30m");
    expect(countdown(now.getTime() + 119 * 60_000, now)).toBe("1h 59m");
    expect(countdown(now.getTime() + 120 * 60_000, now)).toBe("2h");
    expect(countdown(now.getTime() + (23 * 60 + 59) * 60_000, now)).toBe("23h 59m");

    // 24 hours and above: shows days and hours (no minutes)
    expect(countdown(now.getTime() + 24 * 60 * 60_000, now)).toBe("1d");
    expect(countdown(now.getTime() + 25 * 60 * 60_000, now)).toBe("1d 1h");
    expect(countdown(now.getTime() + 49 * 60 * 60_000, now)).toBe("2d 1h");

    // Sub-minute rounding: rounds up to 1 minute, which displays as 1m
    expect(countdown(now.getTime() + 30 * 1000, now)).toBe("1m");
  });

  test("tier assigns each percentage threshold to its presentation-independent level", () => {
    expect(tier(49)).toBe("low");
    expect(tier(50)).toBe("medium");
    expect(tier(74)).toBe("medium");
    expect(tier(75)).toBe("medium_high");
    expect(tier(89)).toBe("medium_high");
    expect(tier(90)).toBe("high");
  });

  test("truncate reserves an ellipsis only when a value exceeds its limit", () => {
    expect(truncate("four", 5)).toBe("four");
    expect(truncate("fives", 5)).toBe("fives");
    expect(truncate("abcdef", 5)).toBe("abcd…");
  });

  test("truncate keeps even a one-column cap within budget", () => {
    expect(truncate("abcdef", 2)).toBe("a…");
    expect(truncate("abcdef", 1)).toBe("…");
  });

  test("truncatePath keeps short paths, exact paths, and long bare filenames intelligible", () => {
    expect(truncatePath("src/file.ts", 20)).toBe("src/file.ts");
    expect(truncatePath("01234567890123456789", 20)).toBe("01234567890123456789");
    expect(truncatePath("/workspace/src/widgets/sessionWidgets.ts")).toBe("…/sessionWidgets.ts");
    expect(truncatePath("abcdefghijklmnopqrstu")).toBe("abcdefghijklmnopqrs…");
  });

  test("truncatePath measures columns and never exceeds its cap", () => {
    // `…/` and an eighteen-column filename are exactly twenty columns.
    expect(truncatePath("/workspace/abcdefghijklmnopqr")).toBe("…/abcdefghijklmnopqr");
    // A nineteen-column filename cannot follow `…/`, so it is capped instead.
    expect(truncatePath("/workspace/abcdefghijklmnopqrs")).toBe("abcdefghijklmnopqrs");
    expect(truncatePath("/workspace/项目目录测试.ts")).toBe("…/项目目录测试.ts");
    // Nine CJK characters and the ellipsis are nineteen columns; a tenth would overflow.
    expect(truncatePath("/workspace/项目目录测试文件夹名称")).toBe("项目目录测试文件夹…");
    expect(truncatePath("项目/目录")).toBe("项目/目录");
  });
});

describe("formatPlanTier", () => {
  test("strips only the Google AI vendor prefix, and keeps an unknown tier's own name", () => {
    expect(formatPlanTier("Google AI Pro")).toBe("Pro");
    expect(formatPlanTier("Workspace Enterprise")).toBe("Workspace Enterprise");
    expect(formatPlanTier("Google AI ")).toBe("Google AI");
    expect(formatPlanTier("")).toBe("");
  });

  test("strips escapes from the payload's tier before it reaches the terminal", () => {
    expect(formatPlanTier("Google AI \u001b[31mPro\u001b[0m")).toBe("Pro");
  });
});

describe("shortModelName", () => {
  test("spells a display name by the badge's cleanup", () => {
    expect(shortModelName("Claude Opus 4.6")).toBe("Opus 4.6");
    expect(shortModelName("Claude Opus 4.6 (Thinking)")).toBe("Opus 4.6");
    expect(shortModelName("Gemini 3.8 Flash High")).toBe("3.8 Flash High");
    expect(shortModelName("Gemini 3.5 Flash (Medium)")).toBe("3.5 Flash Med");
  });

  test("spells a Claude id in the current grammar by its family and version", () => {
    expect(shortModelName("claude-opus-4-6")).toBe("Opus 4.6");
    expect(shortModelName("claude-opus-4-6[1m]")).toBe("Opus 4.6");
    expect(shortModelName("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(shortModelName("anthropic/claude-opus-5")).toBe("Opus 5");
  });

  test("reads an eight-digit date as a date, never as a minor version", () => {
    expect(shortModelName("claude-opus-5-20261001")).toBe("Opus 5");
  });

  test("spells a Claude id in the legacy grammar by its family and version", () => {
    expect(shortModelName("claude-3-5-sonnet-20241022")).toBe("Sonnet 3.5");
  });

  test("knows every current Claude family", () => {
    expect(shortModelName("claude-fable-5-2")).toBe("Fable 5.2");
    expect(shortModelName("claude-mythos-5")).toBe("Mythos 5");
  });

  test("reads through the cloud platforms' spellings of a Claude id", () => {
    expect(shortModelName("us.anthropic.claude-sonnet-4-5-20250929-v1:0")).toBe("Sonnet 4.5");
    expect(shortModelName("us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0")).toBe("Sonnet 4.5");
    expect(shortModelName("anthropic.claude-3-5-sonnet-20241022-v2:0")).toBe("Sonnet 3.5");
    expect(shortModelName("global.anthropic.claude-opus-4-6-v1[1m]")).toBe("Opus 4.6");
    expect(
      shortModelName(
        "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-6-v1",
      ),
    ).toBe("Opus 4.6");
    expect(shortModelName("claude-haiku-4-5@20251001")).toBe("Haiku 4.5");
  });

  test("shows an id it does not recognise as sent", () => {
    expect(shortModelName("gemini-3.8-flash")).toBe("gemini-3.8-flash");
    expect(shortModelName("haiku")).toBe("haiku");
    expect(shortModelName("vendor/some-model")).toBe("vendor/some-model");
    expect(shortModelName("")).toBe("");
  });

  test("strips escapes before it reads the value", () => {
    expect(shortModelName("claude-opus-4-6\u001b[31m")).toBe("Opus 4.6");
  });

  test("caps a long name at 18 columns, the ellipsis included", () => {
    expect(shortModelName("Claude Opus 4.6 Extended Context")).toBe("Opus 4.6 Extended…");
    expect(shortModelName("Claude Opus 4.6 Extended C")).toBe("Opus 4.6 Extended…");
    expect(shortModelName("Claude Opus 4.6 Extended")).toBe("Opus 4.6 Extended");
    expect(shortModelName("模型名称模型名称模型名称")).toBe("模型名称模型名称…");
    expect(shortModelName("an-unrecognised-model-id")).toBe("an-unrecognised-m…");
  });

  test("formats Antigravity Orchestrator, Gemini 4 / Helium, and effort-suffixed Claude ids", () => {
    expect(shortModelName("Orchestrator (Carbon)")).toBe("Orch Carbon");
    expect(shortModelName("Orchestrator (Neon)")).toBe("Orch Neon");
    expect(shortModelName("gemini-4-neon-xhigh")).toBe("Neon XHigh");
    expect(shortModelName("gemini-4-carbon-medium")).toBe("Carbon Med");
    expect(shortModelName("gemini-4-hydrogen-low")).toBe("Hydrogen Low");
    expect(shortModelName("gemini-helium-high")).toBe("Helium High");
    expect(shortModelName("gemini-pro-orchestrator-neon")).toBe("Orch Neon");
    expect(shortModelName("gemini-pro-orchestrator")).toBe("Orch Carbon");
    expect(shortModelName("claude-opus-5-5-high")).toBe("Opus 5.5 High");
    expect(shortModelName("claude-sonnet-5-5-medium")).toBe("Sonnet 5.5 Med");
  });
});

describe("subagentStatus", () => {
  test("spells each status and its synonyms from one row", () => {
    for (const status of ["running", "active", "in_progress", "RUNNING"]) {
      expect(subagentStatus(status)).toEqual({ glyph: "◐", label: "running", tone: "active" });
    }
    for (const status of ["completed", "complete", "done", "success"]) {
      expect(subagentStatus(status)).toEqual({ glyph: "✓", label: "done", tone: "success" });
    }
    for (const status of ["failed", "error", "cancelled", "canceled"]) {
      expect(subagentStatus(status)).toEqual({ glyph: "⚠", label: status, tone: "failure" });
    }
    for (const status of ["waiting", "idle", "pending", "blocked"]) {
      expect(subagentStatus(status)).toEqual({ glyph: "◌", label: status, tone: "pending" });
    }
  });

  test("gives killed (and stopped) its own glyph and a neutral tone, apart from failed", () => {
    for (const status of ["killed", "stopped"]) {
      expect(subagentStatus(status)).toEqual({ glyph: "■", label: "killed", tone: "neutral" });
    }
  });

  test("keeps an unknown status's own name in the unknown tone", () => {
    expect(subagentStatus("paused")).toEqual({
      glyph: "• paused",
      label: "paused",
      tone: "unknown",
    });
    expect(subagentStatus(undefined)).toEqual({
      glyph: "• unknown",
      label: "unknown",
      tone: "unknown",
    });
  });
});

describe("usd", () => {
  test("spells a spend to the cent, and nothing for a figure that is not finite", () => {
    expect(usd(1.234)).toBe("$1.23");
    expect(usd(0)).toBe("$0.00");
    expect(usd(undefined)).toBe("");
    expect(usd(Number.NaN)).toBe("");
    expect(usd(Number.POSITIVE_INFINITY)).toBe("");
  });
});
