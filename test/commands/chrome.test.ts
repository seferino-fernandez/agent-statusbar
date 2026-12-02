import { describe, expect, test } from "bun:test";
import { chromePainter, chromePainterFor } from "../../src/commands/chrome";
import { parseColor } from "../../src/text/color";
import { BUILTIN_THEMES } from "../../src/themes";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";

describe("chromePainter", () => {
  test("paints one fragment as its open sequence, the text and a full reset", () => {
    const paint = chromePainter(new MockPlatformRuntime());

    expect(paint("[OK]", { fg: parseColor("green") }).text).toBe("\x1b[32m[OK]\x1b[0m");
    expect(paint("Heading", { bold: true }).text).toBe("\x1b[1mHeading\x1b[0m");
    // A theme slot is a colour value, painted as the foreground with the bytes it always had.
    expect(paint("main*", { fg: BUILTIN_THEMES.classic!.git_branch }).text).toBe(
      "\x1b[35mmain*\x1b[0m",
    );
  });

  test("paints plain text under NO_COLOR", () => {
    const paint = chromePainter(new MockPlatformRuntime({ env: { NO_COLOR: "1" } }));

    expect(paint("[OK]", { fg: parseColor("green") }).text).toBe("[OK]");
    expect(paint("main*", { fg: BUILTIN_THEMES.classic!.git_branch }).text).toBe("main*");
  });
});

describe("chromePainterFor", () => {
  test("paints by its flag alone, whatever NO_COLOR says", () => {
    expect(chromePainterFor(true)("[OK]", { fg: parseColor("green") }).text).toBe(
      "\x1b[32m[OK]\x1b[0m",
    );
    expect(chromePainterFor(false)("[OK]", { fg: parseColor("green") }).text).toBe("[OK]");
  });
});
