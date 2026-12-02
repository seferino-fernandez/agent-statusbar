import { describe, expect, test } from "bun:test";
import {
  PRUNED_DEPTH_MAX,
  PRUNED_STRING_BYTES,
  pruneLine,
  resumeRecordPruner,
  startRecordPruner,
} from "../../src/session/recordPruner";
import type { PrunerSkip } from "../../src/session/recordPruner";

/**
 * The record pruner on its own: what it keeps of a line, what it rejects, and that where a line is
 * split between feeds, with the pruner persisted and rebuilt at every split, changes nothing.
 */

/** A cap small enough that a few kilobytes freeze, so every offset can be split cheaply. */
const CAP = 4096;

/** Feed `line` in pieces ending at `splits`, persisting and resuming the pruner between pieces. */
function pruneInPieces(line: string, splits: Array<number>, maxBytes = CAP): string | null {
  const bytes = Buffer.from(line);
  let pruner = startRecordPruner(maxBytes);
  let from = 0;
  for (const split of [...splits, bytes.length]) {
    const fed = pruner.feed(bytes.subarray(from, split));
    if (fed.kind === "rejected") {
      return null;
    }
    const persisted: [Uint8Array, PrunerSkip] = [Buffer.from(pruner.skeleton), pruner.skip];
    const resumed = resumeRecordPruner(...persisted, maxBytes);
    expect(resumed.resumable).toBe(true);
    pruner = resumed.pruner;
    from = split;
  }
  return pruner.handOver();
}

/** Every byte offset of `line` but its ends. */
const everyOffset = (line: string) =>
  Array.from({ length: Buffer.byteLength(line) - 1 }, (_, index) => index + 1);

/** A line that prunes without freezing, holding each kind of point a split may fall on. */
const copiedAndCut = [
  `{"copied":"a\\nb\\u00e9c\u00e9d\u4e2d\u{1F600}",`,
  `"cut":"${"c".repeat(1500)}\\"${"c".repeat(500)}",`,
  `"n":[1,-2.5e3,true,false,null],"k${"k".repeat(1100)}":{}}`,
].join("");

/** A line that freezes under {@link CAP} even with every string cut. */
const freezing = JSON.stringify({
  lead: "l".repeat(2000),
  lines: Array.from({ length: 400 }, (_, index) => `line ${index}`),
});

describe("what a pruned record keeps", () => {
  test("bytes outside strings are copied as they are, and keys are cut like values", () => {
    expect(pruneInPieces(copiedAndCut, [])).toBe(
      [
        `{"copied":"a\\nb\\u00e9c\u00e9d\u4e2d\u{1F600}",`,
        `"cut":"${"c".repeat(PRUNED_STRING_BYTES)}",`,
        `"n":[1,-2.5e3,true,false,null],"${"k".repeat(PRUNED_STRING_BYTES)}":{}}`,
      ].join(""),
    );
  });

  test.each([
    ["\\u00e9", 1020, "\\u00e9"],
    ["an escaped backslash", 1023, "\\\\"],
    ["a 3-byte code point", 1022, "\u4e2d"],
    ["a 4-byte code point", 1021, "\u{1F600}"],
  ])("a cut that would split %s falls before it, and the record parses", (_, kept, unit) => {
    const line = `{"a":"${"x".repeat(kept)}${unit}tail"}`;
    const pruned = pruneLine(line, CAP);
    expect(pruned).toBe(`{"a":"${"x".repeat(kept)}"}`);
    expect(JSON.parse(pruned!)).toEqual({ a: "x".repeat(kept) });
  });

  test("a unit that fits exactly is kept whole", () => {
    const pruned = pruneLine(`{"a":"${"x".repeat(1018)}\\u00e9tail"}`, CAP);
    expect(JSON.parse(pruned!)).toEqual({ a: `${"x".repeat(1018)}\u00e9` });
  });

  test("a record over the cap freezes within it at a value boundary, closing what is open", () => {
    const pruned = pruneLine(freezing, CAP)!;
    expect(Buffer.byteLength(pruned)).toBeLessThanOrEqual(CAP);
    const { lead, lines } = JSON.parse(pruned) as { lead: string; lines: Array<string> };
    expect(lead).toBe("l".repeat(PRUNED_STRING_BYTES));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines).toEqual(Array.from({ length: lines.length }, (_, index) => `line ${index}`));
  });

  test("nesting deeper than the depth cap freezes at it", () => {
    const line = `${"[".repeat(PRUNED_DEPTH_MAX + 6)}1${"]".repeat(PRUNED_DEPTH_MAX + 6)}`;
    expect(pruneLine(line, CAP)).toBe(
      `${"[".repeat(PRUNED_DEPTH_MAX)}${"]".repeat(PRUNED_DEPTH_MAX)}`,
    );
  });
});

describe("feeding a line in pieces", () => {
  test.each([
    ["a pruned line", copiedAndCut],
    ["a frozen line", freezing],
  ])("%s fed whole, byte by byte, or split at every offset gives the same output", (_, line) => {
    const whole = pruneLine(line, CAP);
    expect(whole).not.toBeNull();
    expect(pruneInPieces(line, [])).toBe(whole);
    expect(pruneInPieces(line, everyOffset(line))).toBe(whole);
    for (const offset of everyOffset(line)) {
      expect(pruneInPieces(line, [offset])).toBe(whole);
    }
  });
});

describe("what a pruner rejects or hands over as null", () => {
  test.each([
    ["x", `x{"a":1}`],
    ["é", `\u00e9{"a":1}`],
    ["a quote", '"a"'],
  ])("a line starting with %s is not JSON", (_, line) => {
    expect(pruneLine(line, CAP)).toBeNull();
    expect(startRecordPruner(CAP).feed(Buffer.from(line)).kind).toBe("rejected");
  });

  test("a raw control byte inside a string is not JSON", () => {
    expect(startRecordPruner(CAP).feed(Buffer.from('{"a":"b\u0001c"}')).kind).toBe("rejected");
  });

  test.each([
    ["a closer that does not match", '{"a":[1}'],
    ["anything but whitespace after the top-level value", '{"a":1} x'],
    ["a byte no JSON token holds", '{"a":1;}'],
  ])("%s is not JSON", (_, line) => {
    expect(startRecordPruner(CAP).feed(Buffer.from(line)).kind).toBe("rejected");
  });

  test("a line led by more whitespace than the cap is not JSON", () => {
    const line = `${" ".repeat(CAP + 1)}{}`;
    expect(startRecordPruner(CAP).feed(Buffer.from(line)).kind).toBe("rejected");
  });

  test.each([
    ["an open container", '{"a":[1,2'],
    ["a cut string", `{"a":"${"x".repeat(2000)}`],
  ])("a line that ends inside %s, with no overflow, gives null", (_, line) => {
    const pruner = startRecordPruner(CAP);
    expect(pruner.feed(Buffer.from(`${line}\n`))).toEqual({
      kind: "ended",
      record: null,
      next: Buffer.byteLength(line) + 1,
    });
    expect(pruneLine(line, CAP)).toBeNull();
  });
});

describe("resuming from a persisted skeleton", () => {
  test.each<[string, string, PrunerSkip, boolean]>([
    ["an empty skeleton", "", "none", true],
    ["a valid prefix", '{"a":[1,', "none", true],
    ["a cut string", '{"a":"xx', "string", true],
    ["a cut string after an escaping backslash", '{"a":"xx', "escape", true],
    ["a frozen record", '{"a":[1]}', "rest", true],
    ["bytes the lexer rejects", "xyz", "none", false],
    ["a raw control byte inside a string", '{"a":"bad\x01"', "none", false],
    ["a raw newline inside a cut string", '{"a":"bad\n', "string", false],
    ["a cut string's skip outside a string", '{"a":1', "string", false],
    ["a frozen skip on an open record", '{"a":"xx', "rest", false],
  ])("%s is resumable: %p", (_, skeleton, skip, resumable) => {
    expect(resumeRecordPruner(Buffer.from(skeleton), skip, CAP).resumable).toBe(resumable);
  });

  test("the lexer enforces no cap: a skeleton over it still resumes", () => {
    const skeleton = Buffer.from(`{"a":[${"1,".repeat(CAP)}`);
    expect(resumeRecordPruner(skeleton, "none", CAP).resumable).toBe(true);
  });
});
