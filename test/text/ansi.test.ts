import { expect, test } from "bun:test";
import path from "node:path";
import {
  columns,
  strip,
  truncateColumns,
  truncateRawColumns,
  truncateToWidth,
  visibleLen,
} from "../../src/text/ansi";
import { ICON_PACKS } from "../../src/themes/icons";

test("visibleLen strips ANSI escape sequences", () => {
  expect(visibleLen("\x1b[31mhello\x1b[0m")).toBe(5);
  expect(visibleLen("plain")).toBe(5);
});

test("visibleLen ignores terminated OSC-8 hyperlinks and ST-terminated control strings", () => {
  const text = "#42 approved";
  expect(visibleLen(`\x1b]8;;https://example.test/pr/42\x1b\\${text}\x1b]8;;\x1b\\`)).toBe(
    text.length,
  );
  expect(visibleLen(`\x1b]8;;https://example.test/pr/42\x07${text}\x1b]8;;\x07`)).toBe(text.length);
  expect(visibleLen(`\x1b_Ga=T,f=100;AAAA\x1b\\${text}\x1bPq#0\x1b\\`)).toBe(text.length);
  expect(strip(`a\x1bXsos\x1b\\b\x1b^pm\x1b\\c`)).toBe("abc");
});

test("visibleLen counts CJK characters as two columns", () => {
  expect(visibleLen("项目目录测试")).toBe(12);
});

test("visibleLen counts emoji presentation characters as two columns", () => {
  expect(visibleLen("📁")).toBe(2);
});

test("visibleLen ignores combining marks", () => {
  expect(visibleLen("é")).toBe(1);
});

test("visibleLen ignores zero-width formatting characters", () => {
  expect(visibleLen("a\u200Db\uFE0F")).toBe(2);
});

test("visibleLen gives zero-width precedence over East Asian width", () => {
  // U+302A is a combining mark that is also in the East Asian Wide ranges.
  expect(visibleLen("\u302A")).toBe(0);
});

test("visibleLen counts fullwidth characters as two columns", () => {
  expect(visibleLen("ＡＢＣ")).toBe(6);
});

test("truncateToWidth uses the same display-column widths as visibleLen", () => {
  expect(truncateToWidth("界界", 3)).toBe("界");
  expect(visibleLen(truncateToWidth("界界", 3))).toBeLessThanOrEqual(3);
  expect(truncateToWidth("éx", 1)).toBe("é");
  expect(truncateToWidth("📁x", 2)).toBe("📁");
  expect(truncateToWidth("x", 1)).toBe("");
  expect(truncateToWidth("界", 1)).toBe("");
});

test("truncateToWidth preserves fitting bytes and strips only truncated terminal sequences", () => {
  const styled = "\x1b[31m界界\x1b[0m";
  const link = "\x1b]8;;https://example.test/界\x1b\\界界\x1b]8;;\x1b\\";

  expect(truncateToWidth(styled, 4)).toBe(styled);
  expect(truncateToWidth(styled, 0)).toBe(styled);
  expect(truncateToWidth(link, 3)).toBe("界");
});

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function clusters(input: string): Array<string> {
  return Array.from(graphemes.segment(input), ({ segment }) => segment);
}
/** True when `prefix` is a run of `input`'s whole grapheme clusters. */
function endsOnClusterBoundary(input: string, prefix: string): boolean {
  let joined = "";
  for (const cluster of clusters(input)) {
    if (joined === prefix) {
      return true;
    }
    joined += cluster;
  }
  return joined === prefix;
}

test("visibleLen counts VS16 emoji presentation sequences as two columns", () => {
  expect(visibleLen("⚠️")).toBe(2);
  expect(visibleLen("🛡️")).toBe(2);
  expect(visibleLen("⚙️")).toBe(2);
  // The emoji icon pack's glyphs carry VS16 and a trailing space.
  expect(visibleLen(ICON_PACKS.emoji.confirm)).toBe(3);
});

test("visibleLen counts ZWJ, flag and skin-tone sequences as one two-column glyph", () => {
  expect(visibleLen("👩‍💻")).toBe(2);
  expect(visibleLen("🇯🇵")).toBe(2);
  expect(visibleLen("👍🏽")).toBe(2);
  expect(visibleLen("\x1b[33m👩‍💻🇯🇵👍🏽\x1b[0m")).toBe(6);
});

test("visibleLen counts box-drawing and East Asian Ambiguous characters as one column", () => {
  expect(visibleLen("─│┌┐└┘")).toBe(6);
  expect(visibleLen("·±°→…")).toBe(5);
});

test("visibleLen counts Nerd Font private-use glyphs in every private-use plane as one column", () => {
  expect(visibleLen("")).toBe(2);
  expect(visibleLen("\u{F0000}\u{100000}")).toBe(2);
});

test("visibleLen counts each C0 control, DEL and C1 control as one column", () => {
  expect(visibleLen("\n")).toBe(1);
  expect(visibleLen("\t")).toBe(1);
  expect(visibleLen("\x07")).toBe(1);
  expect(visibleLen("\x7f")).toBe(1);
  expect(visibleLen("\x85")).toBe(1);
  expect(visibleLen("a\r\nb")).toBe(4);
  for (let code = 0; code <= 0x9f; code++) {
    if (code > 0x1f && code < 0x7f) {
      continue;
    }
    expect(visibleLen(`x${String.fromCharCode(code)}`)).toBe(2);
  }
});

test("visibleLen still counts the bytes of an unterminated escape sequence", () => {
  expect(visibleLen("\x1b[31")).toBe(4);
});

test("truncateToWidth drops a whole emoji sequence rather than splitting it", () => {
  expect(truncateToWidth("👩‍💻x", 1)).toBe("");
  expect(truncateToWidth("x👩‍💻y", 2)).toBe("x");
  expect(truncateToWidth("👩‍💻👩‍💻", 3)).toBe("👩‍💻");
  expect(truncateToWidth("🇯🇵🇺🇸", 3)).toBe("🇯🇵");
  expect(truncateToWidth("👍🏽👍🏽", 3)).toBe("👍🏽");
  expect(truncateToWidth("a⚠️b", 2)).toBe("a");
  expect(truncateToWidth("a⚠️b", 3)).toBe("a⚠️");
  expect(truncateToWidth("𠀋𠀋", 3)).toBe("𠀋");
});

test("truncateToWidth never exceeds its budget or ends inside a grapheme cluster", () => {
  const inputs = [
    "👩‍💻 🇯🇵 👍🏽 ⚠️ 🛡️ ⚙️ 项目 é 𠀋 ─│ x",
    "\x1b[36m⚠️ 项目📁\x1b[0m 🇯🇵🇺🇸",
    "\x1b]8;;https://example.test\x1b\\👩‍💻👩‍💻 link\x1b]8;;\x1b\\",
  ];
  for (const input of inputs) {
    const plain = input.replaceAll(
      /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g,
      "",
    );
    for (let width = 1; width <= visibleLen(input) + 1; width++) {
      const cut = truncateToWidth(input, width);
      expect(visibleLen(cut)).toBeLessThanOrEqual(width);
      if (cut !== input) {
        expect(endsOnClusterBoundary(plain, cut)).toBe(true);
      }
    }
  }
});

test("visibleLen counts each lone surrogate as the one-column U+FFFD it is drawn as", () => {
  expect(visibleLen("\ud83d")).toBe(1);
  expect(visibleLen("\udc00")).toBe(1);
  expect(visibleLen("ab\ud83dcd\udc00ef")).toBe(8);
  expect(visibleLen("\x1b[31m\ud83d\x1b[0m")).toBe(1);
});

test("truncation never exceeds its budget on input with lone surrogates", () => {
  const inputs = [
    "\ud83d".repeat(5) + "abcdef",
    "\udc00x\ud83d项",
    "👩\u200d\ud83d👩‍💻\udc00\u200d💻",
    "\x1b[32m\ud83d\u200d👍🏽\udc00\x1b[0m",
  ];
  for (const input of inputs) {
    for (let width = 1; width <= visibleLen(input) + 1; width++) {
      const cut = truncateToWidth(input, width);
      expect(visibleLen(cut)).toBeLessThanOrEqual(width);
      if (cut !== input) {
        expect(cut.isWellFormed()).toBe(true);
      }
    }
    for (let max = 0; max <= visibleLen(input) + 1; max++) {
      const plain = input.replaceAll(/\x1b\[[0-9;]*m/g, "");
      expect(visibleLen(truncateColumns(plain, max, "…"))).toBeLessThanOrEqual(max);
    }
  }
  expect(truncateColumns("\ud83d".repeat(5) + "abcdef", 6, "…")).toBe("\ufffd".repeat(5) + "…");
  expect(truncateToWidth("a\ud83db", 2)).toBe("a\ufffd");
});

test("truncateColumns returns text that fits unchanged", () => {
  expect(truncateColumns("项目", 4, "…")).toBe("项目");
  expect(truncateColumns("👩‍💻", 2, "...")).toBe("👩‍💻");
  expect(truncateColumns("", 0, "…")).toBe("");
});

test("truncateColumns keeps a CJK cap within its columns including the ellipsis", () => {
  expect(truncateColumns("项目目录测试", 5, "…")).toBe("项目…");
  expect(truncateColumns("项目目录测试", 6, "...")).toBe("项...");
  expect(truncateColumns("项目目录测试", 5)).toBe("项目");
});

test("truncateColumns cuts only between grapheme clusters", () => {
  expect(truncateColumns("👩‍💻👩‍💻👩‍💻", 4, "…")).toBe("👩‍💻…");
  expect(truncateColumns("🇯🇵🇺🇸🇫🇷", 4, "…")).toBe("🇯🇵…");
  expect(truncateColumns("👍🏽👍🏽👍🏽", 4, "…")).toBe("👍🏽…");
  expect(truncateColumns("𠀋𠀋𠀋", 4, "…")).toBe("𠀋…");
  expect(truncateColumns("é".normalize("NFD").repeat(5), 3, "…")).toBe(
    "é".normalize("NFD").repeat(2) + "…",
  );
});

/** The longest run of whole grapheme clusters of well-formed `input` that fits in `maxColumns`. */
function clusterCut(input: string, maxColumns: number): string {
  let kept = "";
  for (const cluster of clusters(input)) {
    if (columns(kept + cluster) > maxColumns) {
      break;
    }
    kept += cluster;
  }
  return kept;
}

test("truncateColumns cuts a printable-ASCII run exactly where the grapheme walk would", () => {
  const inputs = ["abcdef", "abéxyz", "ab1️⃣cd", "abc‍👩", "abc👍🏽de", "ab̀", "ab​cd", "abc项目"];
  for (const input of inputs) {
    for (let max = 0; max <= columns(input) + 1; max++) {
      expect(truncateColumns(input, max), `${JSON.stringify(input)} at ${max}`).toBe(
        clusterCut(input, max),
      );
    }
  }
  expect(truncateColumns("abéxyz", 3)).toBe("abé");
});

test("builds no grapheme segmenter until text that is not printable ASCII is cut", () => {
  const script = `
    let built = 0;
    const Original = Intl.Segmenter;
    Object.defineProperty(Intl, "Segmenter", {
      value: class extends Original {
        constructor(...args) { super(...args); built++; }
      },
    });
    const ansi = await import("./src/text/ansi.ts");
    const counts = [built];
    ansi.truncateColumns("abcdefgh", 4, "…");
    ansi.truncateToWidth("\\x1b[1mabcdefgh\\x1b[0m", 3);
    ansi.truncateRawColumns("abcdefgh", 3);
    ansi.visibleLen("abc");
    counts.push(built);
    ansi.truncateColumns("项目目录", 3);
    ansi.truncateColumns("项目目录", 5);
    counts.push(built);
    console.log(JSON.stringify(counts));
  `;
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: path.resolve(import.meta.dir, "../.."),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual([0, 0, 1]);
});

test("truncateColumns cuts an ellipsis wider than the whole budget", () => {
  expect(truncateColumns("abcdef", 2, "...")).toBe("..");
  expect(truncateColumns("abcdef", 0, "...")).toBe("");
});

test("truncateColumns never exceeds its budget for any cap", () => {
  const input = "👩‍💻 项目 ⚠️ 🇯🇵 👍🏽 𠀋 é─x";
  for (const ellipsis of ["", "…", "..."]) {
    for (let max = 0; max <= visibleLen(input) + 1; max++) {
      const capped = truncateColumns(input, max, ellipsis);
      expect(visibleLen(capped)).toBeLessThanOrEqual(max);
      expect(capped.isWellFormed()).toBe(true);
    }
  }
});

/** Spacing extend characters that `Bun.stringWidth` lets a variation selector swallow. */
const SPACING_EXTENDS = ["\uFF9E", "\u0E33", "\u1B44", "\uA8B4", "\u{11000}"];

function clusterSum(input: string): number {
  return clusters(input).reduce((total, cluster) => total + columns(cluster), 0);
}

test("columns never measures a variation selector run narrower than its clusters", () => {
  expect(columns("\u200B\uFE0F\uFF9E")).toBe(1);
  for (const extend of SPACING_EXTENDS) {
    for (const selector of ["\uFE0E", "\uFE0F"]) {
      for (const lead of ["\u200B", "\x01", "\n", "x"]) {
        const zeroWidthFirst = `${lead}${selector}${extend}`;
        const extendFirst = `${lead}${extend}${selector}`;
        for (const input of [zeroWidthFirst, extendFirst]) {
          expect(columns(input)).toBeGreaterThanOrEqual(clusterSum(input));
        }
      }
    }
  }
});

test("columns never lets a ZWJ join a pictograph to a symbol that is not one", () => {
  expect(columns("\u{1F600}\u200D\u2605")).toBe(3);
  expect(columns("\u26A0\u200D\u{1F0C4}")).toBe(3);
  expect(columns("\u2605\u200D\u{1F600}\uFE0F")).toBe(3);
  expect(columns("\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}")).toBe(2);
});

test("columns never falls below the sum of its grapheme clusters on a seeded random corpus", () => {
  const alphabet = [
    "a",
    "b",
    " ",
    "~",
    "\u9879",
    "\u754C",
    "\u{1F4C1}",
    "\u26A0",
    "\u{1F680}",
    "\u{1F44D}\u{1F3FD}",
    "\u{1F1EF}\u{1F1F5}",
    "\u{1F3FD}",
    "\u2605",
    "\u{1F0C4}",
    "\u200B",
    "\u200D",
    "\x01",
    "\n",
    "\x7f",
    "\x85",
    "\uFE0E",
    "\uFE0F",
    "\u20E3",
    "\u{E0C63}",
    ...SPACING_EXTENDS,
  ];
  let seed = 122;
  const next = () => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
    return seed / 2 ** 32;
  };
  for (let i = 0; i < 5000; i++) {
    let input = "";
    const length = 1 + Math.floor(next() * 12);
    for (let k = 0; k < length; k++) {
      input += alphabet[Math.floor(next() * alphabet.length)];
    }
    expect(columns(input)).toBeGreaterThanOrEqual(clusterSum(input));
  }
});

const ESC = "\x1b";
const LINK_OPEN = `${ESC}]8;;https://example.test/pr/42${ESC}\\`;
const LINK_CLOSE = `${ESC}]8;;${ESC}\\`;

test("truncateRawColumns returns input that fits unchanged", () => {
  const input = `${ESC}[31m${LINK_OPEN}#42${LINK_CLOSE}${ESC}[0m 项目`;
  expect(truncateRawColumns(input, 8)).toBe(input);
  expect(truncateRawColumns(input, 100)).toBe(input);
  expect(truncateRawColumns("", 0)).toBe("");
});

test("truncateRawColumns closes an OSC 8 link it cuts inside", () => {
  const input = `see ${LINK_OPEN}#42 approved${LINK_CLOSE} now`;
  expect(truncateRawColumns(input, 7)).toBe(`see ${LINK_OPEN}#42${LINK_CLOSE}`);
  // A cut after the link closed has nothing to close.
  expect(truncateRawColumns(input, 17)).toBe(`see ${LINK_OPEN}#42 approved${LINK_CLOSE} `);
  // BEL-terminated links are tracked the same way.
  const bel = `${ESC}]8;id=1;https://example.test\x07label${ESC}]8;;\x07`;
  expect(truncateRawColumns(bel, 2)).toBe(`${ESC}]8;id=1;https://example.test\x07la${LINK_CLOSE}`);
});

test("truncateRawColumns closes an OSC 8 link left open even when the input fits", () => {
  expect(truncateRawColumns(`see ${LINK_OPEN}#42`, 80)).toBe(`see ${LINK_OPEN}#42${LINK_CLOSE}`);
  const bel = `${ESC}]8;id=1;https://example.test\x07label`;
  expect(truncateRawColumns(bel, 80)).toBe(`${bel}${LINK_CLOSE}`);
  // The last OSC 8 command decides: a link closed and reopened is still open.
  expect(truncateRawColumns(`${LINK_OPEN}a${LINK_CLOSE}${LINK_OPEN}b`, 80)).toBe(
    `${LINK_OPEN}a${LINK_CLOSE}${LINK_OPEN}b${LINK_CLOSE}`,
  );
  // A closer with no link open is kept as it is, with nothing appended.
  expect(truncateRawColumns(`link${ESC}]8;;\x07`, 80)).toBe(`link${ESC}]8;;\x07`);
});

test("truncateRawColumns keeps a sequence right before the cut whole", () => {
  expect(truncateRawColumns(`ab${ESC}[38;5;196mcdef`, 2)).toBe(`ab${ESC}[38;5;196m`);
  expect(truncateRawColumns(`${ESC}[1mabc`, 0)).toBe(`${ESC}[1m`);
});

test("truncateRawColumns drops an unterminated OSC and everything after it", () => {
  expect(truncateRawColumns(`ok${ESC}]8;;https://example.test`, 80)).toBe("ok");
  expect(truncateRawColumns(`ok${ESC}]0;title${ESC}[31mred`, 80)).toBe("ok");
  // The link opened before the unterminated command is still closed.
  expect(truncateRawColumns(`${LINK_OPEN}ok${ESC}]0;title`, 80)).toBe(
    `${LINK_OPEN}ok${LINK_CLOSE}`,
  );
});

test("truncateRawColumns drops an unterminated control string (DCS/SOS/PM/APC) and everything after it", () => {
  expect(truncateRawColumns(`ok${ESC}_Ga=T,f=100;AAAA`, 80)).toBe("ok");
  expect(truncateRawColumns(`ok${ESC}Pq#0;2;0;0;0`, 80)).toBe("ok");
  expect(truncateRawColumns(`ok${ESC}Xsos`, 80)).toBe("ok");
  expect(truncateRawColumns(`ok${ESC}^pm`, 80)).toBe("ok");
  expect(truncateRawColumns(`${LINK_OPEN}ok${ESC}_Ga=T`, 80)).toBe(`${LINK_OPEN}ok${LINK_CLOSE}`);
});

test("truncateRawColumns drops a CSI with no final byte", () => {
  expect(truncateRawColumns(`ok${ESC}[38;5;19`, 80)).toBe("ok");
  expect(truncateRawColumns(`ok${ESC}[`, 80)).toBe("ok");
  expect(truncateRawColumns(`ok${ESC}[31\x07more`, 80)).toBe("ok");
});

test("truncateRawColumns never splits a wide character or grapheme cluster at the boundary", () => {
  expect(truncateRawColumns(`${ESC}[32m项目目录`, 5)).toBe(`${ESC}[32m项目`);
  expect(truncateRawColumns(`${ESC}[32m项目目录`, 4)).toBe(`${ESC}[32m项目`);
  expect(truncateRawColumns("a👨‍👩‍👧‍👦b", 2)).toBe("a");
  expect(truncateRawColumns("a👨‍👩‍👧‍👦b", 3)).toBe("a👨‍👩‍👧‍👦");
});

test("truncateRawColumns measures a grapheme cluster a sequence sits inside as one", () => {
  // VS16 after a CSI still widens the ☺ before it to two columns.
  expect(truncateRawColumns(`☺${ESC}[0m\uFE0Fxx`, 2)).toBe(`☺${ESC}[0m\uFE0F`);
  expect(truncateRawColumns(`☺${ESC}[0m\uFE0Fxx`, 1)).toBe("");
  // A ZWJ sequence split by a CSI is kept or dropped whole.
  expect(truncateRawColumns(`👩${ESC}[0m\u200D💻xx`, 3)).toBe(`👩${ESC}[0m\u200D💻x`);
  expect(truncateRawColumns(`👩${ESC}[0m\u200D💻xx`, 2)).toBe(`👩${ESC}[0m\u200D💻`);
  expect(truncateRawColumns(`👩${ESC}[0m\u200D💻xx`, 1)).toBe("");
  // So is a regional-indicator flag.
  expect(truncateRawColumns(`🇯${ESC}[31m🇵x`, 2)).toBe(`🇯${ESC}[31m🇵`);
  expect(truncateRawColumns(`🇯${ESC}[31m🇵x`, 1)).toBe("");
});

test("truncateRawColumns keeps the visible text the plain cut keeps, within its cap", () => {
  const pieces = [
    "a",
    " ",
    "项",
    "☺",
    "\uFE0F",
    "\u200D",
    "👩",
    "💻",
    "🇯",
    "🇵",
    "e",
    "\u0301",
    `${ESC}[31m`,
    `${ESC}[0m`,
    LINK_OPEN,
    LINK_CLOSE,
    `${ESC}]0;title\x07`,
  ];
  let seed = 7;
  const next = () => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
    return seed / 2 ** 32;
  };
  const inputs = [`${ESC}[31m${LINK_OPEN}项目 approved 👩‍💻${LINK_CLOSE}${ESC}[0m tail`];
  for (let i = 0; i < 2000; i++) {
    let input = "";
    const length = 1 + Math.floor(next() * 10);
    for (let k = 0; k < length; k++) {
      input += pieces[Math.floor(next() * pieces.length)];
    }
    inputs.push(input);
  }
  for (const input of inputs) {
    const visible = strip(input);
    for (let cap = 0; cap <= visibleLen(input) + 1; cap++) {
      const cut = truncateRawColumns(input, cap);
      expect(visibleLen(cut)).toBeLessThanOrEqual(cap);
      expect(strip(cut)).toBe(truncateColumns(visible, cap));
    }
  }
});
