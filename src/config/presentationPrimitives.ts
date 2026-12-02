import { visibleControlEscapes } from "../text/sanitize";
import { createFinding } from "./finding";
import { isTable } from "./types";
import type {
  AuthoredTheme,
  LayoutBreakpoint,
  PowerlineConfig,
  RawObject,
  WidgetDescriptor,
} from "./types";

/**
 * Carries the validated presentation one scope of a configuration document contributes, whether
 * `config.toml` or a preset file wrote it. Semantic color values remain authored strings: the
 * cascade resolves the theme, and `descriptorColor` (`src/config/colorTokens.ts`) resolves each
 * against it where the colour is read.
 */
export interface AuthoredPresentation {
  separator?: string;
  theme?: AuthoredTheme;
  powerline?: PowerlineConfig;
  lines?: Array<Array<WidgetDescriptor>>;
  breakpoints?: Array<LayoutBreakpoint>;
}

/** Identifies every structured finding the HUD and task-row presentation grammars can emit. */
export type PresentationDiagnosticCode =
  | "presentation.root.type"
  | "presentation.key.unknown"
  | "presentation.value.type"
  // Authored presentation text (`separator`, a glyph) that holds a control or bidi code point: it
  // would reach the terminal as a control sequence, so it is refused rather than drawn.
  | "presentation.value.control"
  | "presentation.value.enum"
  | "presentation.widget.value.range"
  | "presentation.theme.empty"
  | "presentation.theme.key.unknown"
  | "presentation.theme.icons.unknown"
  | "presentation.powerline.key.unknown"
  | "presentation.lines.empty"
  | "presentation.lines.row.type"
  | "presentation.lines.row.empty"
  | "presentation.breakpoints.empty"
  | "presentation.breakpoints.entry.type"
  | "presentation.breakpoints.key.unknown"
  | "presentation.breakpoints.width.range"
  | "presentation.breakpoints.width.duplicate"
  | "presentation.breakpoints.base_required"
  | "presentation.widget.type"
  | "presentation.widget.unknown"
  | "presentation.widget.value.type"
  | "presentation.widget.value.enum"
  | "presentation.widget.key.unknown"
  // A key that is some widget's own option (`context`'s `format`, `cwd`'s `depth`)
  // authored on a widget that never declared it. Distinct from `.key.unknown`, whose key is not
  // in the descriptor vocabulary at all: this key is real, just not this widget's to set, so the
  // reader is told the option exists and where it does not apply rather than that it is a typo.
  | "presentation.widget.key.unread"
  // The widget-defaults table's four findings that the grid has no equivalent of. Everything else a
  // `[widgets.<type>]` entry can get wrong is a descriptor mistake and is spelled as one, in the
  // grid's own words, so that the same typo reads the same in both places.
  | "presentation.widgets.type"
  | "presentation.widgets.key.type"
  | "presentation.widgets.task_row"
  | "presentation.widgets.duplicate"
  | "presentation.color.unknown"
  | "presentation.command.invalid"
  // A spacer is the widget that absorbs the row's slack, and the only one: the compositor flexes
  // it whatever its `flex` says and flexes nothing else, so `flex = false` on a spacer and
  // `flex = true` on any other widget would each be a statement the render does not follow.
  | "presentation.spacer.flex"
  | "presentation.widget.flex";

/**
 * Describes one presentation finding at a path relative to the scope or task row being validated.
 * The shared presentation validator has no source or configuration-scope context; the document
 * walker adds those when it promotes a finding to a `ConfigDiagnostic`.
 */
export interface PresentationDiagnostic {
  code: PresentationDiagnosticCode;
  severity: "error" | "warning";
  path: string;
  message: string;
}

/** A grammar's keys by name, each with the spec of the values it accepts. */
export interface KeyTable<Spec> {
  readonly [key: string]: Spec;
}

/**
 * The shape a descriptor key's value must have, where a vocabulary states it flatly.
 *
 * A HUD descriptor's keys are stated in two places and nowhere else: the keys every widget accepts,
 * in `DESCRIPTOR_KEYS`, and each widget's own keys, with their kind, members, range, default
 * and prose, in `WIDGETS[type].options`. The vocabulary a descriptor may carry is the two together
 * (`descriptorKeyNames`); `scripts/generate-config-docs.ts` emits the schema and the docs
 * from them, and `normalizeWidget` validates against them, so all three say the same thing because
 * they are the same statement.
 *
 * Closed: a key the grammar does not have is an error, never an inert survivor in the resolved
 * descriptor that nobody reads, or a renamed option would be indistinguishable from one quietly
 * ceasing to work.
 */
export interface KeySpec {
  readonly kind: "string" | "number" | "boolean" | "string-array" | "enum";
  /** Present only on `enum`. */
  readonly members?: ReadonlyArray<string>;
  /** Least value a number key accepts, where its vocabulary bounds it flatly. */
  readonly min?: number;
  /** Whether a number key must be whole, where its vocabulary says so flatly. */
  readonly integer?: boolean;
}

/**
 * Adds the caller-facing prose used by generated configuration documentation to a descriptor key's
 * shared validation shape.
 */
export interface DescriptorKeySpec extends KeySpec {
  /** Prose for the generated configuration docs row. */
  readonly doc: string;
}

/**
 * Copies an authored table: its nested tables and arrays are copied, every other value is kept.
 *
 * Not `structuredClone`, which throws `DataCloneError` on the `Temporal` object `Bun.TOML.parse`
 * returns for a TOML date or time. A copy is taken before the findings that refuse such a value are
 * read, so it must not throw on one: this copy cannot throw on any authored value. Entries are
 * defined rather than assigned, so an authored `__proto__` key stays an own key.
 */
export function copyTable(value: RawObject): RawObject {
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, copyAuthoredValue(entry)]),
  );
}

function copyAuthoredValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(copyAuthoredValue);
  }
  return isTable(value) ? copyTable(value) : value;
}

/**
 * Makes one `PresentationDiagnostic`, an error unless `severity` says otherwise: the one
 * constructor the grammar modules build a presentation finding with. It goes through
 * `createFinding` (`src/config/finding.ts`), so each control or bidi code point in `path` or
 * `message` is shown as a visible escape.
 */
export function issue(
  code: PresentationDiagnosticCode,
  path: string,
  message: string,
  severity: PresentationDiagnostic["severity"] = "error",
): PresentationDiagnostic {
  return createFinding({ code, severity, path, message });
}

/**
 * The finding for authored presentation text that holds a control or bidi code point, or nothing.
 *
 * The set is `visibleControlEscapes`'s, stated once in `src/text/sanitize.ts`: text it changes holds a
 * code point that would reach the terminal as a control sequence. The message quotes the value, and
 * {@link issue} shows each such code point in it as a visible escape.
 */
export function controlCodeIssue(
  value: string,
  path: string,
  where: string,
): PresentationDiagnostic | undefined {
  if (visibleControlEscapes(value) === value) {
    return undefined;
  }
  return issue(
    "presentation.value.control",
    path,
    `'${where}' must not hold a control or bidi code point; it is '${value}'.`,
  );
}

/** The one spelling of a colour that will render unstyled, wherever a colour is authored. */
export function unknownColor(path: string, where: string, color: string): PresentationDiagnostic {
  return issue(
    "presentation.color.unknown",
    path,
    `Unrecognized color '${color}' in '${where}'; it will render unstyled.`,
    "warning",
  );
}
