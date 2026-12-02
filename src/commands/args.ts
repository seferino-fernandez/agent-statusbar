import { report, writers } from "./report";
import type { CommandContext } from "./types";

/**
 * What one command accepts after its name: the flags that take a value, the flags that stand
 * alone, and how many positionals may follow, optionally from a fixed set.
 */
export interface ArgumentGrammar {
  /** The name errors call the command by: `preview`, `doctor`, `config show`. */
  readonly command: string;
  /** Flags that take a value, as `--flag=value` or `--flag value`. */
  readonly valueFlags?: ReadonlyArray<string>;
  /** Flags that take no value; `--flag=anything` is unknown. */
  readonly booleanFlags?: ReadonlyArray<string>;
  /**
   * Single-dash aliases of value flags, as `{ "-a": "--agent" }`. Only the exact token matches, and
   * it always takes the next token, so `-a=claude` and `-aclaude` are positionals.
   */
  readonly shortFlags?: Readonly<Record<string, string>>;
  /**
   * Which occurrence of a repeated value flag `values` keeps: `"first"` (the default) or `"last"`,
   * the one later in argv.
   */
  readonly repeated?: "first" | "last";
  /** How many positionals may follow. Absent means none. */
  readonly maxPositionals?: number;
  /** The only values a positional may take. Absent means any token that is not a flag. */
  readonly positionalValues?: ReadonlyArray<string>;
}

/** One recognised token, or one value flag and its value, in the order the command line gave it. */
export type ArgumentToken =
  | {
      readonly kind: "value";
      /** The canonical `--` name, even when the flag was written as a short alias. */
      readonly name: string;
      /** The flag as the command line wrote it, without any `=value`: `-a` or `--agent`. */
      readonly written: string;
      readonly value: string;
    }
  | { readonly kind: "boolean"; readonly name: string }
  | { readonly kind: "positional"; readonly value: string };

/** What a command line said, once every token in it has been recognised. */
export interface ParsedArguments {
  /**
   * Each value flag's value, from the occurrence the grammar's `repeated` rule keeps. An explicit
   * `--flag=` is present with the value `""`.
   */
  readonly values: ReadonlyMap<string, string>;
  readonly booleans: ReadonlySet<string>;
  readonly positionals: ReadonlyArray<string>;
  /**
   * Every recognised token in argv order, repeats included, for a command whose distinct flags set
   * the same field, so the later one in argv can decide.
   */
  readonly tokens: ReadonlyArray<ArgumentToken>;
}

type ArgumentParse =
  | { readonly ok: true; readonly parsed: ParsedArguments }
  | { readonly ok: false; readonly error: string };

interface ParseContext {
  readonly command: string;
  readonly valueFlags: ReadonlySet<string>;
  readonly booleanFlags: ReadonlySet<string>;
  readonly shortFlags: ReadonlyMap<string, string>;
  readonly keepsLast: boolean;
  readonly values: Map<string, string>;
  readonly booleans: Set<string>;
  readonly tokens: Array<ArgumentToken>;
}

function recordValue(ctx: ParseContext, name: string, written: string, value: string): void {
  if (ctx.keepsLast || !ctx.values.has(name)) {
    ctx.values.set(name, value);
  }
  ctx.tokens.push({ kind: "value", name, written, value });
}

function parseLongFlag(
  ctx: ParseContext,
  args: ReadonlyArray<string>,
  index: number,
  token: string,
):
  | { readonly ok: true; readonly nextIndex: number }
  | { readonly ok: false; readonly error: string } {
  const equals = token.indexOf("=");
  const name = equals === -1 ? token : token.slice(0, equals);
  if (ctx.valueFlags.has(name)) {
    if (equals !== -1) {
      recordValue(ctx, name, name, token.slice(equals + 1));
      return { ok: true, nextIndex: index };
    }
    const next = args[index + 1];
    if (next === undefined) {
      return { ok: false, error: missingValueError(ctx.command, name) };
    }
    recordValue(ctx, name, name, next);
    return { ok: true, nextIndex: index + 1 };
  }
  if (equals === -1 && ctx.booleanFlags.has(name)) {
    ctx.booleans.add(name);
    ctx.tokens.push({ kind: "boolean", name });
    return { ok: true, nextIndex: index };
  }
  return { ok: false, error: unknownArgumentError(ctx.command, token) };
}

function parseShortFlag(
  ctx: ParseContext,
  args: ReadonlyArray<string>,
  index: number,
  token: string,
  longName: string,
):
  | { readonly ok: true; readonly nextIndex: number }
  | { readonly ok: false; readonly error: string } {
  const value = args[index + 1];
  if (value === undefined) {
    return { ok: false, error: missingValueError(ctx.command, token) };
  }
  recordValue(ctx, longName, token, value);
  return { ok: true, nextIndex: index + 1 };
}

/**
 * Recognise every token in `args`, or name the first one that cannot be.
 *
 * @remarks
 * A token that starts with `--` is a flag. A value flag splits on its first `=` only, so
 * `--preset=a=b` is the name `a=b`; written bare, it takes the next token whatever that token looks
 * like, so `--width -5` is the width `-5` for the command to reject. A short alias is matched as a
 * whole token and always takes the next token. In `values`, a repeated flag keeps the occurrence
 * the grammar's `repeated` rule names, its first by default; `tokens` keeps every occurrence in
 * order. Flag names are looked up in Sets and Maps, never with `in`, so `--constructor` is as
 * unknown as any other misspelling.
 */
export function parseArguments(
  args: ReadonlyArray<string>,
  grammar: ArgumentGrammar,
): ArgumentParse {
  const allowedPositionals =
    grammar.positionalValues === undefined ? undefined : new Set(grammar.positionalValues);
  const maxPositionals = grammar.maxPositionals ?? 0;
  const ctx: ParseContext = {
    command: grammar.command,
    valueFlags: new Set(grammar.valueFlags),
    booleanFlags: new Set(grammar.booleanFlags),
    shortFlags: new Map(Object.entries(grammar.shortFlags ?? {})),
    keepsLast: grammar.repeated === "last",
    values: new Map<string, string>(),
    booleans: new Set<string>(),
    tokens: [],
  };
  const positionals: Array<string> = [];

  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (token === undefined) {
      break;
    }
    if (token.startsWith("--")) {
      const result = parseLongFlag(ctx, args, index, token);
      if (!result.ok) {
        return result;
      }
      index = result.nextIndex;
      continue;
    }
    const longName = ctx.shortFlags.get(token);
    if (longName !== undefined && ctx.valueFlags.has(longName)) {
      const result = parseShortFlag(ctx, args, index, token, longName);
      if (!result.ok) {
        return result;
      }
      index = result.nextIndex;
      continue;
    }
    if (
      positionals.length >= maxPositionals ||
      (allowedPositionals !== undefined && !allowedPositionals.has(token))
    ) {
      return { ok: false, error: unknownArgumentError(grammar.command, token) };
    }
    positionals.push(token);
    ctx.tokens.push({ kind: "positional", value: token });
  }

  return {
    ok: true,
    parsed: { values: ctx.values, booleans: ctx.booleans, positionals, tokens: ctx.tokens },
  };
}

/** The error for a token the grammar does not accept, quoted as the command line wrote it. */
export function unknownArgumentError(command: string, token: string): string {
  return `error: unknown ${command} argument '${token}'`;
}

/** The error for a value flag given no value, naming the flag as the command line wrote it. */
export function missingValueError(command: string, written: string): string {
  return `error: missing value for ${command} argument '${written}'`;
}

/**
 * Print an argument error and the command's usage to stderr, and answer exit code 1. Every
 * command that parses with {@link parseArguments} reports its argument errors this way.
 *
 * @remarks
 * An argument error quotes a command-line token, so the error is written through `report`, which
 * escapes it: ESC, BEL and bidi code points read as `\u001b` text instead of reaching the
 * terminal. The errors handed in (`parseArguments`'s, and `readSetupValue`'s) are built raw and
 * escaped only here, once.
 */
export function reportArgumentError(ctx: CommandContext, error: string, usage: string): number {
  const { err } = writers(ctx);
  err(report`${error}\n`);
  err(report`usage: agent-statusbar ${usage}\n`);
  return 1;
}
