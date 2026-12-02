import { describe, expect, test } from "bun:test";
import { parseColor } from "../../src/text/color";
import { defaultConfig } from "../../src/config/cascade";
import type { Config } from "../../src/config/types";
import {
  concat,
  hyperlink,
  protectLeadingWhitespace,
  raw,
  serialize,
  text,
  truncateSpans,
  width,
  withBase,
} from "../../src/text/styled";
import type { StyledText } from "../../src/text/styled";
import { assembleCatalog } from "../../src/widgets/catalog";
import { defineWidget } from "../../src/widgets/define";
import { hudLine } from "../helpers/compose";
import { sgrOf, paint } from "../helpers/ansi";
import { makeWidgetCtx } from "../helpers/widgetContext";

const RESET = "\x1b[0m";

describe("StyledText serialization", () => {
  test("opens adjacent spans with equal style only once", () => {
    const rendered = serialize(
      [text("one", { fg: parseColor("red") }), text("two", { fg: parseColor("red") })],
      true,
    );

    expect(rendered).toBe(`\x1b[31monetwo${RESET}`);
  });

  test("emits only changed attributes when a style changes", () => {
    const rendered = serialize(
      [
        text("one", { fg: parseColor("red"), bold: true }),
        text("two", { fg: parseColor("blue"), bold: true }),
      ],
      true,
    );

    expect(rendered).toBe(`\x1b[1m\x1b[31mone\x1b[34mtwo${RESET}`);
  });

  test("turns bold off with SGR 22 alone and back on with SGR 1 alone", () => {
    const red = parseColor("red");
    const rendered = serialize(
      [
        text("bold", { fg: red, bold: true }),
        text("plain", { fg: red }),
        text("again", { fg: red, bold: true }),
        text(" rest"),
      ],
      true,
    );

    // Bold to plain keeps the colour; plain (coloured) to bold names only the attribute.
    expect(rendered).toBe(`\x1b[1m\x1b[31mbold\x1b[22mplain\x1b[1magain\x1b[22m\x1b[39m rest`);
  });

  test("opens italic at the start of a line and turns it off and on with SGR 23 and SGR 3", () => {
    const red = parseColor("red");
    const rendered = serialize(
      [
        text("lean", { italic: true }),
        text("plain", { fg: red }),
        text("again", { fg: red, italic: true }),
        text(" rest"),
      ],
      true,
    );

    expect(rendered).toBe(`\x1b[3mlean\x1b[23m\x1b[31mplain\x1b[3magain\x1b[23m\x1b[39m rest`);
  });

  test("opens dim at the start of a line and turns it off and on with SGR 22 and SGR 2", () => {
    const red = parseColor("red");
    const rendered = serialize(
      [
        text("faint", { dim: true }),
        text("plain", { fg: red }),
        text("again", { fg: red, dim: true }),
        text(" rest"),
      ],
      true,
    );

    expect(rendered).toBe(`\x1b[2mfaint\x1b[22m\x1b[31mplain\x1b[2magain\x1b[22m\x1b[39m rest`);
  });

  test("opens underline at the start of a line and turns it off and on with SGR 24 and SGR 4", () => {
    const red = parseColor("red");
    const rendered = serialize(
      [
        text("under", { underline: true }),
        text("plain", { fg: red }),
        text("again", { fg: red, underline: true }),
        text(" rest"),
      ],
      true,
    );

    expect(rendered).toBe(`\x1b[4munder\x1b[24m\x1b[31mplain\x1b[4magain\x1b[24m\x1b[39m rest`);
  });

  test("clears bold and dim together with SGR 22 and reopens the one that stays", () => {
    const both = { bold: true, dim: true };

    expect(serialize([text("a", both), text("b", { bold: true })], true)).toBe(
      `\x1b[1m\x1b[2ma\x1b[22m\x1b[1mb${RESET}`,
    );
    expect(serialize([text("a", both), text("b", { dim: true })], true)).toBe(
      `\x1b[1m\x1b[2ma\x1b[22m\x1b[2mb${RESET}`,
    );
  });

  test("emits no escapes when serialization is disabled", () => {
    const rendered = serialize(
      [text("one", { fg: parseColor("red"), bold: true }), text("two", { bg: parseColor("blue") })],
      false,
    );

    expect(rendered).toBe("onetwo");
  });

  test("passes a raw span through untouched", () => {
    const opaque = "\x1b[35muser output\x1b[0m";

    expect(serialize([raw(opaque)], true)).toBe(opaque);
    expect(serialize([raw(opaque)], false)).toBe(opaque);
  });

  test("resets an unterminated raw colour before following plain text", () => {
    expect(serialize([raw("\x1b[35mR"), text("P")], true)).toBe(`\x1b[35mR${RESET}P`);
  });

  test("does not duplicate a reset already terminating raw output", () => {
    expect(serialize([raw(`\x1b[35mR${RESET}`), text("P")], true)).toBe(`\x1b[35mR${RESET}P`);
  });

  test("resets unterminated raw colour at the end of the line", () => {
    expect(serialize([raw("\x1b[35mR")], true)).toBe(`\x1b[35mR${RESET}`);
  });

  test("adds no reset after ANSI-free raw text", () => {
    expect(serialize([raw("plain"), text(" text")], true)).toBe("plain text");
  });

  test("keeps the surviving prefix span's style when truncating", () => {
    const spans = [
      text("wide", { fg: parseColor("green"), underline: true }),
      text("tail", { fg: parseColor("red") }),
    ];

    expect(truncateSpans(spans, 3)).toEqual([
      { kind: "text", text: "wid", style: { fg: parseColor("green"), underline: true } },
    ]);
  });

  test("returns the spans unchanged for a width of zero or less", () => {
    const spans = [text("hello", { fg: parseColor("red") })];

    expect(truncateSpans(spans, 0, "…")).toBe(spans);
    expect(truncateSpans(spans, -1, "…")).toBe(spans);
  });

  test("gives spans that already fit no ellipsis", () => {
    const spans = [text("abc"), text("de", { fg: parseColor("red") })];

    expect(truncateSpans(spans, 5, "…")).toBe(spans);
  });

  test("styles the ellipsis as the span the cut fell in, even when none of it survives", () => {
    const red = parseColor("red");
    const blue = parseColor("blue");

    // `界` is two columns wide, so after `a` and the ellipsis no column of `界x` fits.
    expect(truncateSpans([text("a", { fg: red }), text("界x", { fg: blue })], 3, "…")).toEqual([
      { kind: "text", text: "a", style: { fg: red } },
      { kind: "text", text: "…", style: { fg: blue } },
    ]);
  });

  test("drops an empty span at the cut and styles the ellipsis as the last span kept", () => {
    const red = parseColor("red");
    const spans = [
      text("ab", { fg: red }),
      text("", { fg: parseColor("blue") }),
      text("cd", { fg: parseColor("green") }),
    ];

    expect(truncateSpans(spans, 3, "…")).toEqual([
      { kind: "text", text: "ab", style: { fg: red } },
      { kind: "text", text: "…", style: { fg: red } },
    ]);
  });

  test("keeps a zero-width raw span at the cut and leaves the ellipsis after it plain", () => {
    const red = parseColor("red");

    expect(truncateSpans([text("ab", { fg: red }), raw("\x1b[1m"), text("cd")], 3, "…")).toEqual([
      { kind: "text", text: "ab", style: { fg: red } },
      { kind: "raw", text: "\x1b[1m" },
      { kind: "text", text: "…" },
    ]);
  });

  test("measures CJK and emoji spans in terminal columns", () => {
    expect(width([text("界🙂")])).toBe(4);
  });

  test("measures an OSC hyperlink in a text span by its visible label", () => {
    expect(width([text("\x1b]8;;https://example.com\x07link\x1b]8;;\x07")])).toBe(4);
  });

  test("measures a raw styled span after stripping its terminal sequence", () => {
    expect(width([raw("\x1b[31mR\x1b[0m")])).toBe(1);
  });

  test("truncates spans without splitting a ZWJ, flag or skin-tone sequence", () => {
    expect(truncateSpans([text("ab"), text("👩‍💻🇯🇵", { fg: parseColor("green") })], 5)).toEqual([
      { kind: "text", text: "ab" },
      { kind: "text", text: "👩‍💻", style: { fg: parseColor("green") } },
    ]);
    expect(truncateSpans([text("a"), text("👍🏽x")], 2)).toEqual([{ kind: "text", text: "a" }]);
    expect(truncateSpans([raw("\x1b[31m🇯🇵🇺🇸\x1b[0m")], 3)).toEqual([{ kind: "raw", text: "🇯🇵" }]);
  });

  test("opens no colour for an empty styled run", () => {
    const rendered = serialize(
      [
        text("one", { fg: parseColor("red") }),
        text("", { fg: parseColor("blue") }),
        text("two", { fg: parseColor("green") }),
      ],
      true,
    );

    expect(rendered).toBe("\x1b[31mone\x1b[32mtwo\x1b[0m");
  });
});

function probeCatalog(color?: "detail") {
  return assembleCatalog([
    defineWidget({
      type: "max_probe",
      color,
      render: (_widget, ctx): StyledText =>
        concat(text("base "), ctx.detail("detail"), text(" tail")),
    }),
  ]);
}

function coloredConfig(): Config {
  return { ...defaultConfig(), color: true };
}

describe("protectLeadingWhitespace", () => {
  test("puts a reset before a leading gap that is followed by content", () => {
    expect(protectLeadingWhitespace("   right")).toBe(`${RESET}   right`);
    expect(protectLeadingWhitespace("  \x1b[32mright\x1b[0m")).toBe(
      `${RESET}  \x1b[32mright\x1b[0m`,
    );
  });

  test("leaves a line that starts with content unchanged", () => {
    expect(protectLeadingWhitespace("left   right")).toBe("left   right");
    expect(protectLeadingWhitespace("\x1b[32mleft\x1b[0m")).toBe("\x1b[32mleft\x1b[0m");
  });

  test("leaves a whitespace-only line unchanged, so the host still drops it", () => {
    expect(protectLeadingWhitespace("   ")).toBe("   ");
    expect(protectLeadingWhitespace(" \t\n ")).toBe(" \t\n ");
  });

  test("leaves an empty line unchanged", () => {
    expect(protectLeadingWhitespace("")).toBe("");
  });
});

describe("widget base style composition", () => {
  test("keeps a span's own background over the base's", () => {
    const blue = parseColor("blue");

    expect(withBase([text("x", { bg: blue })], { bg: parseColor("red") })).toEqual([
      { kind: "text", text: "x", style: { bg: blue } },
    ]);
  });

  test("keeps a span's explicit bold = false over a bold base", () => {
    const spans = withBase([text("x", { bold: false })], { bold: true });

    expect(spans).toEqual([{ kind: "text", text: "x", style: { bold: false } }]);
    expect(serialize(spans, true)).toBe("x");
  });

  test("keeps a span's own dim on top of the base", () => {
    const red = parseColor("red");

    expect(withBase([text("x", { dim: true })], { fg: red, dim: false })).toEqual([
      { kind: "text", text: "x", style: { fg: red, dim: true } },
    ]);
  });

  test("paints a background-only base under an unstyled span", () => {
    const blue = parseColor("blue");

    expect(withBase([text("x")], { bg: blue })).toEqual([
      { kind: "text", text: "x", style: { bg: blue } },
    ]);
  });

  test("serializes a descriptor base applied beneath widget spans", () => {
    const config = coloredConfig();
    const descriptor = { type: "max_probe", fg: "blue" } as const;
    const context = makeWidgetCtx({ config });
    const spanCatalog = assembleCatalog([
      defineWidget({ type: "max_probe", render: () => [text("probe")] }),
    ]);

    expect(hudLine([descriptor], context, 120, "", spanCatalog)).toBe(`\x1b[34mprobe${RESET}`);
  });

  test("renders descriptor fg under a detail run without reopening the base", () => {
    const config = coloredConfig();
    const rendered = hudLine(
      [{ type: "max_probe", fg: "blue" }],
      makeWidgetCtx({ config }),
      120,
      "",
      probeCatalog(),
    );

    expect(rendered).toBe(`\x1b[34mbase ${sgrOf(config.theme.detail)}detail\x1b[34m tail${RESET}`);
    expect(rendered).not.toContain(`${RESET}\x1b[34m`);
  });

  test("uses a widget's declared theme colour when the descriptor has no fg", () => {
    const config = coloredConfig();
    const rendered = hudLine(
      [{ type: "max_probe" }],
      makeWidgetCtx({ config }),
      120,
      "",
      probeCatalog("detail"),
    );

    expect(rendered).toBe(`${sgrOf(config.theme.detail)}base detail tail${RESET}`);
  });
});

// The dense preset's own first pair, `{ type = "model", bold = true }` then `cwd`, with the
// model's effort as its detail run.
function emphasisLine(emphasis: "bold" | "italic") {
  const config = coloredConfig();
  const context = makeWidgetCtx({
    config,
    cwd: "/work/proj",
    snapshot: { modelLabel: "Opus 4.6", modelQualifier: { kind: "effort", value: "high" } },
  });
  const rendered = hudLine([{ type: "model", [emphasis]: true }, { type: "cwd" }], context, 120);
  const cells = paint(rendered);
  const chars = cells.map((cell) => cell.ch).join("");
  const separatorAt = chars.indexOf(" │ ");
  const detailAt = chars.indexOf("high");
  return {
    config,
    chars,
    model: cells.slice(0, separatorAt),
    detail: cells.slice(detailAt, detailAt + "high".length),
    after: cells.slice(separatorAt),
  };
}

describe("bold and italic on a HUD line", () => {
  test.each(["bold", "italic"] as const)(
    "keeps %s on the widget that set it, detail run included, and off the separator and cwd",
    (emphasis) => {
      const { config, chars, model, detail, after } = emphasisLine(emphasis);

      expect(chars).toContain("Opus 4.6 · high │ ");
      expect(chars).toEndWith("proj");
      expect(chars).not.toContain("NaN");
      expect(model).not.toHaveLength(0);
      expect(model.every((cell) => cell[emphasis])).toBe(true);
      // The detail run sets only its own fg; the widget's emphasis is filled in beneath it.
      expect(detail.map((cell) => cell.ch).join("")).toBe("high");
      expect(detail.every((cell) => cell[emphasis] && cell.fg === sgrOf(config.theme.detail))).toBe(
        true,
      );
      expect(after.length).toBeGreaterThan(" │ ".length);
      expect(after.some((cell) => cell.bold || cell.italic)).toBe(false);
    },
  );
});

describe("hyperlink", () => {
  const ESC = "\x1b";
  const BOTH = ["https:", "file:"] as const;

  test("wraps the label in an OSC 8 link to an https: or file: URL, emitted byte for byte", () => {
    expect(hyperlink("acme/widget", "https://github.com/acme/widget", ["https:"])).toBe(
      `${ESC}]8;;https://github.com/acme/widget${ESC}\\acme/widget${ESC}]8;;${ESC}\\`,
    );
    // Not re-serialized: `new URL` would lowercase the host and add a trailing slash.
    expect(hyperlink("x", "https://GitHub.com", ["https:"])).toBe(
      `${ESC}]8;;https://GitHub.com${ESC}\\x${ESC}]8;;${ESC}\\`,
    );
    expect(hyperlink("a b", "file:///work/a%20b", ["file:"])).toBe(
      `${ESC}]8;;file:///work/a%20b${ESC}\\a b${ESC}]8;;${ESC}\\`,
    );
  });

  test.each(["http://github.com/acme/widget", "javascript:alert(1)", "acme/widget", ""])(
    "returns the label alone for %p",
    (url) => {
      expect(hyperlink("label", url, BOTH)).toBe("label");
    },
  );

  test.each([
    ["file://host/share", ["https:"]],
    ["https://a.test", ["file:"]],
  ] as const)("returns the label alone for %p when the call allows only %p", (url, schemes) => {
    expect(hyperlink("label", url, schemes)).toBe("label");
    expect(hyperlink("label", url, BOTH)).not.toBe("label");
  });

  test.each([
    ["ESC", `https://a.test/${ESC}]8;;https://evil.test${ESC}\\`],
    ["C1 CSI", "https://a.test/\x9b31m"],
    ["space", "file:///a b"],
    ["non-ASCII", "https://a.test/日本"],
  ])("returns the label alone for a URL carrying %s", (_, url) => {
    expect(hyperlink("label", url, BOTH)).toBe("label");
  });

  test("links a URL of exactly 2048 bytes and not one of 2049", () => {
    const prefix = "https://a.test/";
    const atLimit = `${prefix}${"a".repeat(2048 - prefix.length)}`;

    expect(hyperlink("label", atLimit, BOTH)).toBe(
      `${ESC}]8;;${atLimit}${ESC}\\label${ESC}]8;;${ESC}\\`,
    );
    expect(hyperlink("label", `${atLimit}a`, BOTH)).toBe("label");
  });

  test("keeps the label's leading and trailing spaces inside the link", () => {
    expect(hyperlink("  label  ", "https://a.test", ["https:"])).toBe(
      `${ESC}]8;;https://a.test${ESC}\\  label  ${ESC}]8;;${ESC}\\`,
    );
  });

  test("strips escapes from the label so it cannot close the link or open another", () => {
    const linked = hyperlink(
      `a${ESC}]8;;${ESC}\\${ESC}]8;;https://evil.test\x07b\x9b`,
      "https://a.test",
      ["https:"],
    );

    expect(linked).toBe(`${ESC}]8;;https://a.test${ESC}\\ab${ESC}]8;;${ESC}\\`);
  });
});
