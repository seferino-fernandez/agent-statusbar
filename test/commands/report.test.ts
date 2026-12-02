import { describe, expect, test } from "bun:test";
import { joinReports, painted, rendered, report, writers } from "../../src/commands/report";
import type { Report } from "../../src/commands/report";
import { parseColor } from "../../src/text/color";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";

const SEQUENCE = "\x1b]0;PWNED\x07";
const SHOWN = "\\u001b]0;PWNED\\u0007";

describe("report", () => {
  test("literal parts pass as written", () => {
    expect(report`line one\nline\ttwo\n`.text).toBe("line one\nline\ttwo\n");
  });

  test("a string value is passed through visibleControlEscapes, LF and TAB included", () => {
    expect(report`[${SEQUENCE}]`.text).toBe(`[${SHOWN}]`);
    expect(report`[${"a\nb\tc\u202e"}]`.text).toBe("[a\\u000ab\\u0009c\\u202e]");
    expect(report`[${"plain text ✓"}]`.text).toBe("[plain text ✓]");
  });

  test("a number value goes through String", () => {
    expect(report`${3} file(s), ${0.5}, ${-1}`.text).toBe("3 file(s), 0.5, -1");
  });

  test("a Report value contributes its text as is", () => {
    const inner = rendered(`row${SEQUENCE}\n`);
    expect(report`<${inner}>`.text).toBe(`<row${SEQUENCE}\n>`);
    expect(report`<${report`a\nb`}>`.text).toBe("<a\nb>");
  });

  test("escaping an already-escaped value again changes nothing", () => {
    const once = report`${SEQUENCE}`.text;
    expect(report`${once}`.text).toBe(once);
  });
});

describe("painted", () => {
  test("keeps its SGR codes inside report while its text's ESC is escaped", () => {
    const fragment = painted(`x${SEQUENCE}`, { fg: parseColor("green") }, true);
    expect(report`[${fragment}]`.text).toBe(`[\x1b[32mx${SHOWN}\x1b[0m]`);
  });

  test("with colour off, is the escaped text alone", () => {
    expect(painted(`x${SEQUENCE}`, { bold: true }, false).text).toBe(`x${SHOWN}`);
  });
});

describe("joinReports", () => {
  test("joins report parts without escaping them", () => {
    const parts = [painted("a", { bold: true }, true), report`b\n`];
    expect(joinReports(parts, report``).text).toBe("\x1b[1ma\x1b[0mb\n");
    expect(joinReports(parts, report`, `).text).toBe("\x1b[1ma\x1b[0m, b\n");
    expect(joinReports([], report`, `).text).toBe("");
  });
});

describe("writers", () => {
  test("hand each Report's text to the context's sinks", () => {
    const chunks: Array<string> = [];
    const { out, err } = writers({
      args: [],
      runtime: new MockPlatformRuntime(),
      stdout: (chunk) => chunks.push(`out:${chunk}`),
      stderr: (chunk) => chunks.push(`err:${chunk}`),
    });
    out(report`a ${SEQUENCE}\n`);
    err(rendered("b\n"));
    expect(chunks).toEqual([`out:a ${SHOWN}\n`, "err:b\n"]);
  });
});

describe("the writers' types", () => {
  test("refuse anything but a Report", () => {
    const { out } = writers({
      args: [],
      runtime: new MockPlatformRuntime(),
      stdout: () => {},
      stderr: () => {},
    });
    // Never called: `bun run typecheck` reads this file, and each `@ts-expect-error` fails it
    // unless the line below it really is a type error.
    const refused = (): Report => {
      // @ts-expect-error a plain string is not a Report
      out("x");
      // @ts-expect-error an object shaped like one is not a Report either
      out({ text: "x" });
      // @ts-expect-error report takes only strings, numbers and Reports
      return report`${undefined}`;
    };
    expect(refused).toBeInstanceOf(Function);
  });
});
