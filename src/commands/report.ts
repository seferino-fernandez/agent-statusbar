import { visibleControlEscapes } from "../text/sanitize";
import { serialize, text } from "../text/styled";
import type { TextStyle } from "../text/styled";
import type { CommandContext } from "./types";

/**
 * Text a command may write to the terminal. Only this module makes one, through {@link report},
 * {@link rendered}, {@link painted} and {@link joinReports}, so a value that is a `Report` has
 * either had every interpolated value escaped or been named as output that is itself the product.
 *
 * The text sits in a `#private` field, so an object shaped `{ text }` is not a `Report` to the
 * type checker. At runtime `report` checks only for a `number` and a `string`, and takes what is
 * left to be a `Report`.
 */
class Report {
  readonly #text: string;

  constructor(text: string) {
    this.#text = text;
  }

  /** The bytes the writer hands to the sink. */
  get text(): string {
    return this.#text;
  }
}

export type { Report };

/** What {@link report} accepts between its literal parts; anything else fails typecheck. */
type ReportValue = string | number | Report;

/**
 * One piece of command output: the literal parts pass as written, a `string` value is passed
 * through `visibleControlEscapes`, a `number` through `String`, and a `Report` value contributes
 * its text as is.
 *
 * @remarks
 * The escape covers LF and TAB too, so text the program authors that spans lines is written in the
 * literal parts or interpolated as a `Report`, never as a `string`. Escaping is per value, not per
 * line, so a newline the template writes still ends the line.
 */
export function report(
  literals: TemplateStringsArray,
  ...values: ReadonlyArray<ReportValue>
): Report {
  let output = literals[0] ?? "";
  values.forEach((value, index) => {
    output += reportText(value) + (literals[index + 1] ?? "");
  });
  return new Report(output);
}

function reportText(value: ReportValue): string {
  if (typeof value === "number") {
    return String(value);
  }
  if (typeof value === "string") {
    return visibleControlEscapes(value);
  }
  return value.text;
}

/**
 * The one named pass-through: output that is itself the product, written unescaped. Its kinds are
 * HUD rows (`statusline`, `agent-panel`, `preview`'s rows), `renderConfigToml` output,
 * `config show --raw` JSON, and `config get`'s value. Each call names which one it is.
 */
export function rendered(output: string): Report {
  return new Report(output);
}

/**
 * Command chrome in `style`: `str` is escaped first, then serialized through the one ANSI
 * serializer, so the colour codes are the only control bytes in the result. With
 * `enabled` false it is the escaped text alone.
 */
export function painted(str: string, style: TextStyle, enabled: boolean): Report {
  return new Report(serialize([text(visibleControlEscapes(str), style)], enabled));
}

/** `parts` joined by `separator`, without passing through a plain string. */
export function joinReports(parts: ReadonlyArray<Report>, separator: Report): Report {
  return new Report(parts.map((part) => part.text).join(separator.text));
}

/** A command's two writers. */
export interface ReportWriters {
  readonly out: (output: Report) => void;
  readonly err: (output: Report) => void;
}

/**
 * The writers every command prints through, and the only code that calls `ctx.stdout` and
 * `ctx.stderr`.
 */
export function writers(ctx: CommandContext): ReportWriters {
  return {
    out: (output) => ctx.stdout(output.text),
    err: (output) => ctx.stderr(output.text),
  };
}
