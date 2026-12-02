import type { WidgetDescriptor } from "../config/types";
import { quoteShellArg } from "../platform/primitives";
import { truncateRawColumns } from "../text/ansi";
import { READINGS } from "../readings/registry";
import type { FencedReadingDefinition, ReadingStore } from "../readings/registry";
import { sanitizeDisplayText, sanitizeRawText } from "../text/sanitize";
import { raw, text as span } from "../text/styled";
import type { StyledText } from "../text/styled";
import type { WidgetOptionSpec } from "./define";
import type { WidgetRenderContext, WidgetRenderer } from "./types";

/** Seconds a cached value stays fresh when the descriptor names no `interval`. */
const DEFAULT_INTERVAL_SECONDS = 10;

/** Execution timeout for detached command refreshes. Commands exceeding this are killed and cleaned up. */
const DETACHED_TIMEOUT_MS = 30_000;

/**
 * Milliseconds that all of one render's blocking (`timeout_ms`) runs may take together.
 *
 * Both hosts kill a status line at about 5 s. Antigravity's statusline docs say the CLI "stops
 * any run that takes longer than 5 seconds" (https://antigravity.google/docs/cli/statusline), and agy
 * SIGKILLs it and counts the kill toward its failure limit. Claude Code's docs name no timeout; a
 * 5.0 s SIGTERM was measured on Claude Code 2.1.288. A per-widget bound cannot keep
 * a render under that, because the runs are sequential and their bounds add up. So each run gets
 * the smaller of its own `timeout_ms` and what is left of this budget, and a widget reached once
 * the budget is spent renders empty without spawning. The 1 s left under the kill is headroom for
 * process start, collection and the render itself.
 *
 * The clock starts at the first blocking run, read from `ctx.runtime.now()`: that is the simplest
 * correct anchor, since a render with no blocking widget then never touches the budget at all.
 */
export const RENDER_INLINE_BUDGET_MS = 4000;

/**
 * What one blocking run may take: its own `timeout_ms`, cut at the render's shared deadline. Zero
 * or less means the budget is spent and the run must not start.
 */
function inlineTimeoutMs(requestedMs: number, ctx: WidgetRenderContext): number {
  const nowMs = ctx.runtime.now().getTime();
  const budget = ctx.inlineBudget;
  budget.deadlineMs ??= nowMs + RENDER_INLINE_BUDGET_MS;
  return Math.min(requestedMs, budget.deadlineMs - nowMs);
}

/**
 * Ceiling, in UTF-8 bytes, on the command output one run hands on: what a background refresh may
 * publish, and what an inline `timeout_ms` run passes to presentation.
 *
 * The output is captured from the child rather than redirected into the cache file, so a command
 * that prints a gigabyte never writes a gigabyte, and the bound is cheap to state and cheap to
 * enforce; presentation truncates far below it on every render.
 *
 * An inline run is not cached, so without the cap every render would run the newline replace, the
 * sanitize passes and the column count over everything the command printed. On that path
 * the cap bounds presentation's work, not memory: the synchronous spawn still buffers the child's
 * whole stdout before the cap sees it.
 */
const MAX_CAPTURED_BYTES = 64 * 1024;

/** Safety cap, in columns, on presented output. The layout still fits the row; this bounds it first. */
const MAX_OUTPUT_COLUMNS = 512;

/**
 * Characters that mean something to a shell. `command` splits a bare string on whitespace, which
 * silently mangles any of these, so their presence is an error pointing at `script` instead.
 */
const SHELL_METACHARACTERS = /[|&;<>()$`\\"'\n*?[\]{}~#]/;

type Invocation = { shell: string } | { error: string };

/** A descriptor's `args` as strings, non-string entries dropped; `undefined` when it has none. */
function stringArgs(widget: WidgetDescriptor): Array<string> | undefined {
  return Array.isArray(widget.args)
    ? widget.args.filter((arg): arg is string => typeof arg === "string")
    : undefined;
}

/**
 * Turns a descriptor into the single shell string a refresh runs.
 *
 * `script` passes through verbatim (asking for a shell is the point of that type), followed by
 * any `args`, each single-quoted, so they become arguments of its last command. `command` never
 * lets user text reach the shell as syntax: every argv element is single-quoted here, so the
 * shell we spawn to capture output cannot reinterpret it.
 *
 * Only a `command` with no `args` is split on whitespace. An empty `args` is still an argv, so the
 * whole trimmed `command` is one executable name: the one spelling for a path containing
 * whitespace that takes no arguments.
 */
export function resolveInvocation(widget: WidgetDescriptor): Invocation {
  if (widget.type === "script") {
    const source = typeof widget.script === "string" ? widget.script : undefined;
    if (typeof source !== "string" || source.trim() === "") {
      return { error: "script widget needs a 'script' string" };
    }
    const args = stringArgs(widget);
    if (!args || args.length === 0) {
      return { shell: source };
    }
    // `trimEnd` keeps a multi-line source's trailing newline from making the args a new command.
    return { shell: `${source.trimEnd()} ${args.map(quoteShellArg).join(" ")}` };
  }

  const source = typeof widget.command === "string" ? widget.command.trim() : "";
  if (source === "") {
    return { error: "command widget needs a 'command' string" };
  }

  const explicitArgs = stringArgs(widget);

  if (explicitArgs) {
    return { shell: [source, ...explicitArgs].map(quoteShellArg).join(" ") };
  }

  if (SHELL_METACHARACTERS.test(source)) {
    return {
      error: `command '${source}' contains shell syntax; use type 'script', or split it into 'command' and 'args'`,
    };
  }

  return { shell: source.split(/\s+/).map(quoteShellArg).join(" ") };
}

/**
 * What one cached command reading is: the invocation, the directory it runs in, and how long its
 * output stays fresh.
 *
 * `cwd` is part of the key because the same widget in two repositories is two different readings;
 * `intervalMs` is not, because changing a widget's `interval` changes when its value expires, not
 * which value it is.
 */
export interface CommandReadingInput {
  shell: string;
  cwd: string;
  intervalMs: number;
}

/**
 * Command-widget output as a fenced `ReadingDefinition`.
 *
 * The child runs the command, caps what it captures, and hands the value to the store, which
 * writes it 0o600 under a 0o700 directory through the runtime; the value never reaches disk
 * except through the one publication path, so no shell and no umask is involved.
 *
 * Its name and owner TTL are its declaration in the store's `READINGS`; the owner TTL is the
 * throttle on how long a refresh may be in flight before another render may start one.
 */
export function commandReading(): FencedReadingDefinition<string, CommandReadingInput> {
  const { name, ownerTtlMs } = READINGS.command;
  return {
    name,
    ownerTtlMs,
    version: 2,
    key: (input) => JSON.stringify([input.cwd, input.shell]),
    decode: (raw) => (typeof raw === "string" ? raw : null),
    freshness: {
      ttlMs: (_value, input) => (Number.isFinite(input.intervalMs) ? input.intervalMs : 0),
    },
    collect: (input, runtime) => {
      const output = runtime.execFileSync("sh", ["-c", input.shell], {
        timeoutMs: DETACHED_TIMEOUT_MS,
        cwd: input.cwd,
        // A widget's command is not a probe that has to succeed to have meant something: `rg`
        // with no match and `git diff --quiet` print their answer and exit non-zero. Publishing
        // only on exit 0 would leave those entries permanently cold, refreshing once per owner TTL
        // forever.
        allowNonZeroExit: true,
      });
      // Null means the child was killed, so its stdout is a prefix. The
      // previous reading stays, and the first render after the owner TTL tries again.
      return output === null ? null : capCapturedOutput(output);
    },
  };
}

/**
 * The first `MAX_CAPTURED_BYTES` of `output`'s UTF-8 encoding; `output` itself when it fits.
 *
 * Only a prefix of `MAX_CAPTURED_BYTES` UTF-16 code units is encoded: each code unit encodes to at
 * least one byte, so the bytes kept always lie inside it, and output far over the cap costs no
 * second full-size copy.
 *
 * A cut through a multi-byte sequence decodes to one U+FFFD at the end, which re-encodes to up to
 * two bytes over the cap. Presentation does not strip it, so it shows whenever the cut lands inside
 * the columns presentation keeps.
 */
function capCapturedOutput(output: string): string {
  const head = output.slice(0, MAX_CAPTURED_BYTES);
  const bytes = Buffer.from(head, "utf8");
  if (head === output && bytes.byteLength <= MAX_CAPTURED_BYTES) {
    return output;
  }
  return new TextDecoder().decode(bytes.subarray(0, MAX_CAPTURED_BYTES));
}

function presentOutput(raw: string, widget: WidgetDescriptor): string {
  const maxLength = typeof widget.width === "number" && widget.width > 0 ? widget.width : undefined;
  const trim = widget.trim !== false;

  // When `trim = false`, strip at most one trailing line ending first so standard
  // newline-terminated stdout (such as a row of aligned art) does not gain a trailing space when
  // internal control whitespace is flattened below.
  const withoutTrailingNewline = trim ? raw : raw.replace(/\r?\n$/, "");

  // Newlines, tabs and a lone CR, VT or FF become spaces in both modes: strip mode would delete
  // them, gluing `3\t5` into `35`, and in raw mode they would move the cursor where the layout
  // never measured (a tab stop, column 0, the next line). CRLF is one newline, so one space.
  const spaced = withoutTrailingNewline.replaceAll(/\r\n|[\n\r\t\v\f]/g, " ");

  // `raw` keeps a command's deliberate colour (SGR) and hyperlinks (OSC 8), and nothing else: any
  // other sequence or control or bidi character would move the cursor or reach the terminal where
  // the layout never measured it. It is cleaned before the trim, so a removed control cannot leave
  // a space at the edge. The cut never falls inside a kept sequence, and a hyperlink still open at
  // the end is closed, whether the cut, an opener never closed, or a closer cut short or removed
  // as unclean left it open, so it cannot link the widgets drawn after it.
  if (widget.raw === true) {
    const cleaned = sanitizeRawText(spaced);
    const presented = trim ? cleaned.trim() : cleaned;
    return truncateRawColumns(presented, maxLength ?? MAX_OUTPUT_COLUMNS);
  }

  return sanitizeDisplayText(spaced, {
    mode: "strip",
    trim,
    maxLength: maxLength ?? MAX_OUTPUT_COLUMNS,
  });
}

/**
 * Reads a shell-backed cached value; the store hands the next refresh to a detached child when it
 * is not fresh. Callers remain responsible for choosing the invocation and presenting the value.
 *
 * This never blocks. A miss renders empty and starts a refresh whose result lands
 * in the cache for the *next* render.
 *
 * `readingStore` is the render's store accessor (`WidgetRenderContext.readingStore`), so every
 * cached widget in one render reads one store on the render clock, and two widgets sharing an
 * entry cannot disagree about whether it is stale.
 */
export function cachedCommandValue(options: {
  shell: string;
  cwd: string;
  intervalMs: number;
  readingStore: () => ReadingStore;
}): string {
  const input: CommandReadingInput = {
    shell: options.shell,
    cwd: options.cwd,
    intervalMs: options.intervalMs,
  };
  return options.readingStore().open(commandReading()).current(input) ?? "";
}

/**
 * Renders a `command` or `script` widget.
 *
 * The default path never blocks: it prints the cached value and, when that value has aged past
 * `interval`, starts a refresh for the next render. A widget that would rather pay for freshness
 * sets `timeout_ms`, which runs the command inline under that bound instead, cut at the render's
 * shared `RENDER_INLINE_BUDGET_MS`.
 */
export const renderCommandWidget: WidgetRenderer = (
  widget: WidgetDescriptor,
  ctx: WidgetRenderContext,
): StyledText => {
  const invocation = resolveInvocation(widget);
  if ("error" in invocation) {
    // Config mistakes are reported by `config validate`. Rendering the message into the row
    // would make every statusline for the rest of the session an error message.
    return [];
  }

  const cwd = ctx.cwd || ctx.runtime.cwd();
  const intervalSeconds =
    typeof widget.interval === "number" && widget.interval >= 0
      ? widget.interval
      : DEFAULT_INTERVAL_SECONDS;

  const timeoutMs = typeof widget.timeout_ms === "number" ? widget.timeout_ms : 0;
  if (timeoutMs > 0) {
    const boundedMs = inlineTimeoutMs(timeoutMs, ctx);
    // A spent budget renders empty exactly as a timeout does, without spawning a child to kill.
    if (boundedMs <= 0) {
      return [];
    }
    const output = ctx.runtime.execFileSync("sh", ["-c", invocation.shell], {
      timeoutMs: boundedMs,
      cwd,
      allowNonZeroExit: true,
    });
    // Treat timeout/error (null) as empty output.
    const text = presentOutput(output === null ? "" : capCapturedOutput(output), widget);
    return text ? [widget.raw === true ? raw(text) : span(text)] : [];
  }

  const cached = cachedCommandValue({
    shell: invocation.shell,
    cwd,
    intervalMs: intervalSeconds * 1000,
    readingStore: ctx.readingStore,
  });

  const text = presentOutput(cached, widget);
  return text ? [widget.raw === true ? raw(text) : span(text)] : [];
};

/** Options shared by both `command` and `script` widgets. */
export const SHARED_COMMAND_OPTIONS = {
  width: {
    kind: "number",
    integer: true,
    min: 0,
    doc: "Truncate the output to this many columns. `0` leaves it whole.",
  },
  interval: { kind: "number", min: 0, doc: "Seconds between background refreshes." },
  timeout_ms: {
    kind: "number",
    min: 0,
    doc: "Budget for a blocking inline run (bypasses the cache; ignores `interval`), cut at the render's shared 4 s inline budget.",
  },
  raw: {
    kind: "boolean",
    default: false,
    doc: "Keep the output's colour (SGR) and hyperlink (OSC 8) escape sequences; other control characters and sequences are removed.",
  },
  trim: {
    kind: "boolean",
    default: true,
    doc: "Trim leading and trailing whitespace from the output. Set to `false` to strip only a trailing newline and preserve padding for aligned output or Unicode art.",
  },
} as const satisfies Readonly<Record<string, WidgetOptionSpec>>;

/** Cross-field invocation and scheduling check shared by `command` and `script`. */
export function checkCommandDescriptor(
  descriptor: WidgetDescriptor,
): { readonly path: string; readonly message: string } | null {
  const invocation = resolveInvocation(descriptor);
  if ("error" in invocation) {
    return { path: "", message: `${invocation.error}; it will render nothing.` };
  }
  if (
    typeof descriptor.interval === "number" &&
    Number.isFinite(descriptor.interval) &&
    descriptor.interval >= 0 &&
    typeof descriptor.timeout_ms === "number" &&
    Number.isFinite(descriptor.timeout_ms) &&
    descriptor.timeout_ms > 0
  ) {
    return {
      path: "interval",
      message:
        "'interval' is ignored when 'timeout_ms' is positive; inline runs bypass the cache. Remove 'interval', or omit 'timeout_ms' to use the non-blocking cache.",
    };
  }
  return null;
}
