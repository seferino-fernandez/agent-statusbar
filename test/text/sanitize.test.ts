import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../../src/config/cascade";
import {
  sanitizeDisplayText,
  sanitizeRawText,
  visibleControlEscapes,
} from "../../src/text/sanitize";
import { forCell } from "../../src/widgets/context";
import { getWidgetRenderer } from "../../src/widgets/catalog";
import type { WidgetRenderContext } from "../../src/widgets/types";
import { plain } from "../helpers/ansi";
import { makeWidgetCtx, withoutIcons } from "../helpers/widgetContext";

describe("sanitizeDisplayText", () => {
  test("strip mode removes CSI, OSC, DCS/SOS/PM/APC, bare ESC, control, and bidi sequences", () => {
    expect(sanitizeDisplayText(" \x1b[31mred\x1b[0m ")).toBe("red");
    expect(sanitizeDisplayText("\x1b]8;;https://example.test\x07link\x1b]8;;\x1b\\")).toBe("link");
    expect(sanitizeDisplayText("a\x1bDb\x1bMc")).toBe("abc");
    expect(sanitizeDisplayText("a\x1b_Ga=T,f=100;AAAA\x1b\\b")).toBe("ab");
    expect(sanitizeDisplayText("a\x1bPq#0;2;0;0;0\x1b\\b")).toBe("ab");
    expect(sanitizeDisplayText("a\x1bXsos\x1b\\b\x1b^pm\x1b\\c")).toBe("abc");
    expect(sanitizeDisplayText("a\u0000b\u007fc\u009fd\u202ee\u2066f")).toBe("abcdef");
  });

  test("strip mode neutralizes combined terminal-control attacks", () => {
    expect(
      sanitizeDisplayText(
        " \x1b]8;;https://bad.test\x07\x1b[31m\u202Ereport\u0007\x1b[0m\x1b]8;;\x1b\\ ",
      ),
    ).toBe("report");
  });

  test("strip mode drops an incomplete CSI, OSC, or control string with everything after it", () => {
    expect(sanitizeDisplayText("\x1b]8;;http://x\x1b\\link\x1b]8;;")).toBe("link");
    expect(sanitizeDisplayText("\x1b[31mab\x1b[")).toBe("ab");
    expect(sanitizeDisplayText("ok\x1b]0;title")).toBe("ok");
    expect(sanitizeDisplayText("a\x1b]8;;http://x b")).toBe("a");
    expect(sanitizeDisplayText("ok\x1b_Ga=T,f=100;truncated")).toBe("ok");
    expect(sanitizeDisplayText("ok\x1bPq#0;2;0;0;0truncated")).toBe("ok");
    expect(sanitizeDisplayText("ok\x1bXunterminated")).toBe("ok");
    expect(sanitizeDisplayText("ok\x1b^unterminated")).toBe("ok");
    expect(sanitizeDisplayText("a\x1bMb")).toBe("ab");
    expect(sanitizeDisplayText("a\x1bcb")).toBe("acb");
  });

  test("strip mode keeps text after a lone ESC that a removed sequence leaves before an introducer", () => {
    expect(sanitizeDisplayText("\x1b\x1b[31m[INFO] ok")).toBe("[INFO] ok");
    expect(sanitizeDisplayText("a\x1b\x1b]0;t\x07[31mhello world")).toBe("a[31mhello world");
    expect(sanitizeDisplayText("a\x1b\x1b[31mPhello")).toBe("aPhello");
  });

  test("space mode replaces only C0, DEL, and C1 code points", () => {
    expect(sanitizeDisplayText("\x1b[31mred\x07\u007f\u009f", { mode: "space" })).toBe(
      " [31mred   ",
    );
    expect(sanitizeDisplayText(" \u202Ekept\x1b]8;;url\x07", { mode: "space" })).toBe(
      " \u202Ekept ]8;;url ",
    );
  });

  test("space mode preserves width for C0 input", () => {
    const input = "\u0000\u0001\u001f";
    const output = sanitizeDisplayText(input, { mode: "space" });
    expect(output).toBe("   ");
    expect(output.length).toBe(input.length);
  });

  test("strip mode caps after cleaning and trimming", () => {
    expect(sanitizeDisplayText(" \x1b[32mabcdefgh\x1b[0m ", { maxLength: 5 })).toBe("abcde");
  });

  test("strip mode caps in terminal columns without splitting a grapheme cluster", () => {
    expect(sanitizeDisplayText("项目目录测试", { maxLength: 5 })).toBe("项目");
    expect(sanitizeDisplayText("𠀋𠀋𠀋", { maxLength: 3 })).toBe("𠀋");
    expect(sanitizeDisplayText("👩‍💻🇯🇵👍🏽", { maxLength: 5 })).toBe("👩‍💻🇯🇵");
  });

  test("strip mode with trim off keeps surrounding whitespace", () => {
    expect(sanitizeDisplayText("  widget text  ", { mode: "strip", trim: false })).toBe(
      "  widget text  ",
    );
    expect(sanitizeDisplayText("  task \x07", { mode: "strip", trim: false })).toBe("  task ");
  });

  test("session-widget renderer preserves surrounding whitespace", () => {
    const renderer = getWidgetRenderer("todos");
    if (!renderer) {
      throw new Error("todos widget renderer is not registered");
    }

    const config = withoutIcons(defaultConfig());
    config.color = false;
    const context: WidgetRenderContext = makeWidgetCtx({
      snapshot: { cwd: "/workspace" },
      config,
      readings: {
        gitBranch: "main",
        activity: {
          tools: [],
          agents: [],
          todos: [{ content: "  spaced name  ", status: "in_progress" }],
        },
      },
      cwd: "/workspace",
    });

    const widget = { type: "todos" };
    const rendered = renderer(widget, forCell(context, widget));
    expect(typeof rendered === "string" ? rendered : plain(rendered)).toContain("  spaced name  ");
  });
});

describe("sanitizeRawText", () => {
  test("keeps SGR colour, colon parameters included", () => {
    expect(sanitizeRawText("\x1b[31mred\x1b[0m")).toBe("\x1b[31mred\x1b[0m");
    expect(sanitizeRawText("\x1b[38:2::255:0:0mx\x1b[m")).toBe("\x1b[38:2::255:0:0mx\x1b[m");
  });

  test("keeps a clean OSC 8 hyperlink ended by BEL or ST", () => {
    expect(sanitizeRawText("\x1b]8;id=1;https://x.test\x07a\x1b]8;;\x07")).toBe(
      "\x1b]8;id=1;https://x.test\x07a\x1b]8;;\x07",
    );
    expect(sanitizeRawText("\x1b]8;;https://x.test\x1b\\a\x1b]8;;\x1b\\")).toBe(
      "\x1b]8;;https://x.test\x1b\\a\x1b]8;;\x1b\\",
    );
  });

  test("removes an OSC 8 whose payload holds a control or bidi character, every time", () => {
    // The pattern is global; a second call must not start where the first match left off.
    expect(sanitizeRawText("\x1b]8;;\x18u\x07a")).toBe("a");
    expect(sanitizeRawText("\x1b]8;;\x18u\x07a")).toBe("a");
    expect(sanitizeRawText("\x1b]8;;https://x.test/\u202e\x1b\\a")).toBe("a");
    expect(sanitizeRawText("\x1b]8;;\u009bu\x07a")).toBe("a");
    expect(sanitizeRawText("\x1b]8;;u\u202e\x07a")).toBe("a");
  });

  test("removes every other complete CSI, OSC, and control-string command whole", () => {
    expect(sanitizeRawText("\x1b[2J\x1b[1;1Ha\x1b[K")).toBe("a");
    expect(sanitizeRawText("\x1b[>4;2ma\x1b[?25l\x1b[1 m")).toBe("a");
    expect(sanitizeRawText("\x1b]0;title\x07a\x1b]52;c;aGk=\x1b\\")).toBe("a");
    expect(sanitizeRawText("\x1b]80;;u\x07a")).toBe("a");
    expect(sanitizeRawText("\x1b[32mok\x1b_Ga=T,f=100;AAAA\x1b\\\x1b[0m")).toBe(
      "\x1b[32mok\x1b[0m",
    );
    expect(sanitizeRawText("\x1bPq#0;2;0;0;0\x1b\\sixel")).toBe("sixel");
    expect(sanitizeRawText("a\x1bXsos\x1b\\b\x1b^pm\x1b\\c")).toBe("abc");
  });

  test("removes a lone ESC alone and keeps the character after it", () => {
    expect(sanitizeRawText("a\x1bMb\x1bcd")).toBe("aMbcd");
  });

  test("removes control and bidi characters between kept sequences", () => {
    expect(sanitizeRawText("\x1b[1ma\x08b\x07c\x7fd\u009be\u202ef\u2066\x1b[0m")).toBe(
      "\x1b[1mabcdef\x1b[0m",
    );
  });

  test("drops an incomplete CSI, OSC, or control string with everything after it", () => {
    expect(sanitizeRawText("\x1b[31mab\x1b[")).toBe("\x1b[31mab");
    expect(sanitizeRawText("ab\x1b]8;;https://x.test cd\x1b[0m")).toBe("ab");
    expect(sanitizeRawText("\x1b[32mok\x1b_Ga=T,f=100;truncated_base64")).toBe("\x1b[32mok");
    expect(sanitizeRawText("ok\x1bPq#0;2;0;0;0truncated")).toBe("ok");
    expect(sanitizeRawText("ok\x1bXunterminated")).toBe("ok");
    expect(sanitizeRawText("ok\x1b^unterminated")).toBe("ok");
  });

  test("neither trims nor caps", () => {
    expect(sanitizeRawText("  a\x07  ")).toBe("  a  ");
  });
});

describe("visibleControlEscapes", () => {
  test("shows each control and bidi code point as its lowercase \\uXXXX escape", () => {
    expect(visibleControlEscapes("\x1b]0;pwned\x07")).toBe("\\u001b]0;pwned\\u0007");
    expect(visibleControlEscapes("a\u0000b\u007fc\u009fd\u061ce\u200ff\u202eg\u2066h")).toBe(
      "a\\u0000b\\u007fc\\u009fd\\u061ce\\u200ff\\u202eg\\u2066h",
    );
  });

  test("parses no ANSI sequence: a CSI keeps its printable bytes", () => {
    expect(visibleControlEscapes("x\x1b[31my")).toBe("x\\u001b[31my");
  });

  test("covers exactly the set strip mode removes", () => {
    for (let code = 0; code <= 0x20_70; code += 1) {
      const char = String.fromCharCode(code);
      const unsafe = sanitizeDisplayText(`a${char}b`, { trim: false }) === "ab";
      expect(visibleControlEscapes(char) !== char).toBe(unsafe);
    }
  });

  test("returns text with no unsafe code point unchanged, and its own output too", () => {
    for (const text of ["model", "项目 👩‍💻", "", "already \\u001b visible"]) {
      expect(visibleControlEscapes(text)).toBe(text);
    }
    const once = visibleControlEscapes("\x1b[5m\u202e");
    expect(visibleControlEscapes(once)).toBe(once);
  });
});
