import { describe, expect, test } from "bun:test";
import { parseColor } from "../../src/text/color";
import { raw, text } from "../../src/text/styled";
import type { StyledText } from "../../src/text/styled";
import { linkTargets, paint, plain, spanStyles } from "../helpers/ansi";

describe("paint", () => {
  test("equates reset-and-reopen output with minimal output", () => {
    const old = "\x1b[34mbase \x1b[90mdetail\x1b[0m\x1b[34m tail\x1b[0m";
    const minimal = "\x1b[34mbase \x1b[90mdetail\x1b[34m tail\x1b[0m";
    expect(paint(old)).toEqual(paint(minimal));
  });

  test("clears dim alone and alongside bold with SGR 22", () => {
    expect(paint("\x1b[2mA\x1b[22mB")).toEqual([
      { ch: "A", fg: "", bg: "", bold: false, dim: true, italic: false, underline: false },
      { ch: "B", fg: "", bg: "", bold: false, dim: false, italic: false, underline: false },
    ]);
    expect(paint("\x1b[1;2mA\x1b[22mB")).toEqual([
      { ch: "A", fg: "", bg: "", bold: true, dim: true, italic: false, underline: false },
      { ch: "B", fg: "", bg: "", bold: false, dim: false, italic: false, underline: false },
    ]);
  });

  test("keeps palette and truecolour channels distinct", () => {
    const cells = paint("\x1b[34;44mA\x1b[38;5;208;48;5;17mB\x1b[38;2;1;2;3;48;2;4;5;6mC");
    expect(cells.map(({ fg, bg }) => [fg, bg])).toEqual([
      ["\x1b[34m", "\x1b[44m"],
      ["\x1b[38;5;208m", "\x1b[48;5;17m"],
      ["\x1b[38;2;1;2;3m", "\x1b[48;2;4;5;6m"],
    ]);
  });

  test("drops OSC sequences", () => {
    expect(paint("\x1b]0;agent-statusbar\x07X")).toEqual([
      { ch: "X", fg: "", bg: "", bold: false, dim: false, italic: false, underline: false },
    ]);
  });

  test("drops an OSC 8 link ended by ST, painting only the link text", () => {
    expect(paint("\x1b]8;;https://a.test\x1b\\ab\x1b]8;;\x1b\\c")).toEqual([
      { ch: "a", fg: "", bg: "", bold: false, dim: false, italic: false, underline: false },
      { ch: "b", fg: "", bg: "", bold: false, dim: false, italic: false, underline: false },
      { ch: "c", fg: "", bg: "", bold: false, dim: false, italic: false, underline: false },
    ]);
  });

  test("reads span text and styles without interpreting raw ANSI", () => {
    const spans: StyledText = [
      text("one", { fg: parseColor("blue") }),
      raw("\x1b[31mtwo"),
      text("three"),
    ];
    expect(plain(spans)).toBe("one\x1b[31mtwothree");
    expect(spanStyles(spans)).toEqual([{ fg: parseColor("blue") }, undefined, undefined]);
  });
});

const open = (url: string) => `\x1b]8;;${url}\x1b\\`;

describe("linkTargets", () => {
  const close = "\x1b]8;;\x1b\\";

  test("lists the targets of closed links around styled text", () => {
    expect(
      linkTargets(
        `\x1b[90m${open("https://a.test")}a${close}, ${open("file:///b")}b${close}\x1b[0m`,
      ),
    ).toEqual(["https://a.test", "file:///b"]);
    expect(linkTargets("no links")).toEqual([]);
  });

  test("rejects an unclosed link, a nested open, a stray close, and a partial escape", () => {
    expect(linkTargets(`${open("https://a.test")}a`)).toBeNull();
    expect(linkTargets(`${open("https://a.test")}${open("https://b.test")}b${close}`)).toBeNull();
    expect(linkTargets(`a${close}`)).toBeNull();
    expect(linkTargets("\x1b]8;;https://a.te")).toBeNull();
  });
});
