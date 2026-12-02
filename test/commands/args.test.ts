import { describe, expect, test } from "bun:test";
import { parseArguments, reportArgumentError } from "../../src/commands/args";
import type { ArgumentGrammar } from "../../src/commands/args";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";

const GRAMMAR: ArgumentGrammar = {
  command: "demo",
  valueFlags: ["--preset"],
  booleanFlags: ["--force"],
};

/** The parse as plain data, so one `toEqual` pins every field of it. */
function parse(args: Array<string>, grammar: ArgumentGrammar = GRAMMAR) {
  const result = parseArguments(args, grammar);
  if (!result.ok) {
    return { error: result.error };
  }
  return {
    values: Object.fromEntries(result.parsed.values),
    booleans: [...result.parsed.booleans],
    positionals: [...result.parsed.positionals],
  };
}

describe("parseArguments", () => {
  test("reads a value flag written with `=`", () => {
    expect(parse(["--preset=minimal"])).toEqual({
      values: { "--preset": "minimal" },
      booleans: [],
      positionals: [],
    });
  });

  test("reads a value flag written as two tokens", () => {
    expect(parse(["--preset", "minimal", "--force"])).toEqual({
      values: { "--preset": "minimal" },
      booleans: ["--force"],
      positionals: [],
    });
  });

  test("the space form takes the next token whatever it looks like", () => {
    expect(parse(["--preset", "-5"])).toEqual({
      values: { "--preset": "-5" },
      booleans: [],
      positionals: [],
    });
    expect(parse(["--preset", "--force"])).toEqual({
      values: { "--preset": "--force" },
      booleans: [],
      positionals: [],
    });
  });

  test("splits on the first `=` only", () => {
    expect(parse(["--preset=a=b"])).toEqual({
      values: { "--preset": "a=b" },
      booleans: [],
      positionals: [],
    });
  });

  test("an explicit empty `=` value is present and empty", () => {
    expect(parse(["--preset="])).toEqual({
      values: { "--preset": "" },
      booleans: [],
      positionals: [],
    });
  });

  test("the first occurrence of a repeated value flag wins", () => {
    expect(parse(["--preset=first", "--preset", "second"])).toEqual({
      values: { "--preset": "first" },
      booleans: [],
      positionals: [],
    });
  });

  test("a short alias is the whole token and takes the next token", () => {
    const grammar: ArgumentGrammar = {
      command: "demo",
      valueFlags: ["--agent"],
      shortFlags: { "-a": "--agent" },
    };
    expect(parse(["-a", "claude"], grammar)).toEqual({
      values: { "--agent": "claude" },
      booleans: [],
      positionals: [],
    });
    expect(parse(["-a", "--agent"], grammar)).toEqual({
      values: { "--agent": "--agent" },
      booleans: [],
      positionals: [],
    });
    expect(parse(["-a"], grammar)).toEqual({
      error: "error: missing value for demo argument '-a'",
    });
    expect(parse(["-a=claude"], grammar)).toEqual({
      error: "error: unknown demo argument '-a=claude'",
    });
    expect(parse(["-aclaude"], grammar)).toEqual({
      error: "error: unknown demo argument '-aclaude'",
    });
    expect(parse(["-constructor"], grammar)).toEqual({
      error: "error: unknown demo argument '-constructor'",
    });
  });

  test("tokens keep every occurrence in argv order, with the flag as written", () => {
    const result = parseArguments(["-a", "x", "--force", "--agent=y", "pos", "--agent", "z"], {
      command: "demo",
      valueFlags: ["--agent"],
      booleanFlags: ["--force"],
      shortFlags: { "-a": "--agent" },
      maxPositionals: 1,
    });
    expect(result.ok && result.parsed.tokens).toEqual([
      { kind: "value", name: "--agent", written: "-a", value: "x" },
      { kind: "boolean", name: "--force" },
      { kind: "value", name: "--agent", written: "--agent", value: "y" },
      { kind: "positional", value: "pos" },
      { kind: "value", name: "--agent", written: "--agent", value: "z" },
    ]);
    expect(result.ok && Object.fromEntries(result.parsed.values)).toEqual({ "--agent": "x" });
  });

  test("a grammar that keeps the last occurrence keeps the later value", () => {
    const grammar: ArgumentGrammar = { ...GRAMMAR, repeated: "last" };
    expect(parse(["--preset=first", "--preset", "second"], grammar)).toEqual({
      values: { "--preset": "second" },
      booleans: [],
      positionals: [],
    });
  });

  test("a bare value flag with no next token is a missing value", () => {
    expect(parse(["--force", "--preset"])).toEqual({
      error: "error: missing value for demo argument '--preset'",
    });
  });

  test("an unknown flag is named in full, `=` value included", () => {
    expect(parse(["--prest=minimal"])).toEqual({
      error: "error: unknown demo argument '--prest=minimal'",
    });
    expect(parse(["--forse"])).toEqual({ error: "error: unknown demo argument '--forse'" });
    expect(parse(["--"])).toEqual({ error: "error: unknown demo argument '--'" });
  });

  test("an `=` on a boolean flag is unknown", () => {
    expect(parse(["--force=yes"])).toEqual({ error: "error: unknown demo argument '--force=yes'" });
    expect(parse(["--force="])).toEqual({ error: "error: unknown demo argument '--force='" });
  });

  test("a positional where none is taken is unknown", () => {
    expect(parse(["stray"])).toEqual({ error: "error: unknown demo argument 'stray'" });
  });

  test("a positional past the maximum is unknown", () => {
    const grammar: ArgumentGrammar = { command: "demo get", maxPositionals: 1 };
    expect(parse(["key"], grammar)).toEqual({ values: {}, booleans: [], positionals: ["key"] });
    expect(parse(["key", "extra"], grammar)).toEqual({
      error: "error: unknown demo get argument 'extra'",
    });
  });

  test("a positional outside its fixed values is unknown", () => {
    const grammar: ArgumentGrammar = {
      command: "doctor",
      booleanFlags: ["--fix"],
      maxPositionals: 1,
      positionalValues: ["claude", "antigravity"],
    };
    expect(parse(["--fix", "claude"], grammar)).toEqual({
      values: {},
      booleans: ["--fix"],
      positionals: ["claude"],
    });
    expect(parse(["--fix", "cluade"], grammar)).toEqual({
      error: "error: unknown doctor argument 'cluade'",
    });
    expect(parse(["claude", "antigravity"], grammar)).toEqual({
      error: "error: unknown doctor argument 'antigravity'",
    });
    expect(parse(["constructor"], grammar)).toEqual({
      error: "error: unknown doctor argument 'constructor'",
    });
  });

  test("a prototype name is not a flag", () => {
    for (const token of [
      "--constructor",
      "--__proto__",
      "--toString",
      "--hasOwnProperty",
      "--constructor=x",
      "--__proto__=x",
    ]) {
      expect(parse([token])).toEqual({ error: `error: unknown demo argument '${token}'` });
    }
  });
});

/** The stderr `reportArgumentError` prints for the error `args` earn, and its exit code. */
function report(args: Array<string>) {
  const result = parseArguments(args, GRAMMAR);
  if (result.ok) {
    throw new Error(`expected ${JSON.stringify(args)} to be refused`);
  }
  let stderr = "";
  const code = reportArgumentError(
    {
      args,
      runtime: new MockPlatformRuntime(),
      stdout: () => {},
      stderr: (chunk) => (stderr += chunk),
    },
    result.error,
    "demo [--force]",
  );
  return { code, stderr };
}

describe("reportArgumentError", () => {
  test("prints a quoted token's control code points as visible escapes", () => {
    expect(report(["--bogus\x1b]0;PWNED\x07"])).toEqual({
      code: 1,
      stderr:
        "error: unknown demo argument '--bogus\\u001b]0;PWNED\\u0007'\n" +
        "usage: agent-statusbar demo [--force]\n",
    });
  });

  test("prints a token with no control or bidi code point byte for byte", () => {
    expect(report(["--bögus 'x\" \\ é"])).toEqual({
      code: 1,
      stderr:
        "error: unknown demo argument '--bögus 'x\" \\ é'\n" +
        "usage: agent-statusbar demo [--force]\n",
    });
  });
});
