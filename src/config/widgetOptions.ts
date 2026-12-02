/**
 * Descriptor key vocabularies and per-widget option / cross-field validation.
 *
 * Shared descriptor keys (`DESCRIPTOR_KEYS`, `TASK_DESCRIPTOR_KEYS`) and per-widget option checks
 * live here so schema generation, `[widgets.<type>]` defaults, and layout row validation share one
 * source of truth without pulling in the row and breakpoint walkers.
 */

import { quotedList } from "../text/format";
import { WIDGETS } from "../widgets/catalog";
import { lookupWidget } from "../widgets/vocabulary";
import type {
  OptionMessage,
  WidgetCatalog,
  WidgetDefinition,
  WidgetOptionSpec,
} from "../widgets/define";
import { issue } from "./presentationPrimitives";
import type {
  DescriptorKeySpec,
  KeySpec,
  KeyTable,
  PresentationDiagnostic,
} from "./presentationPrimitives";
import type { WidgetDescriptor } from "./types";

/**
 * The descriptor keys every widget accepts, and nothing else.
 *
 * A key only some widgets read is not here: those widgets declare it in their own `options`, and
 * that declaration is the key's one statement. {@link descriptorKeyNames} joins the two.
 */
export const DESCRIPTOR_KEYS: KeyTable<DescriptorKeySpec> = {
  type: { kind: "string", doc: "Which widget renders. The one required key." },
  fg: {
    kind: "string",
    doc: "Foreground colour. `#rgb` or `#rrggbb` hex, `rgb(r, g, b)`, `color(n)`, `ansi256:n`, a bare `n`, a built-in name, `theme.<slot>`, or `palette.<token>`. Every `n`, `r`, `g`, and `b` is 0-255; a value outside that range renders unstyled. An authored `fg` replaces every state and level colour the widget would draw, so a status colour, a counter's own colour and a bar's level colour all take it; the detail tier keeps `detail_fg`.",
  },
  bg: { kind: "string", doc: "Background colour, in every spelling `fg` accepts." },
  detail_fg: {
    kind: "string",
    doc: "Colour of the secondary tier. Defaults to the theme's `detail`.",
  },
  detail: {
    kind: "boolean",
    doc: "Paint qualifiers — a `×14` tally, a `(resets in 2h)` suffix — in a second colour. `false` collapses the widget to one tier.",
  },
  bold: { kind: "boolean", doc: "Render the widget bold." },
  italic: { kind: "boolean", doc: "Render the widget italic." },
  flex: {
    kind: "boolean",
    doc: "Absorb the row's slack. Only a `spacer` flexes, and it always does: `flex = false` is refused on a spacer and `flex = true` on any other widget.",
  },
  priority: {
    kind: "number",
    doc: "Drop order under width pressure: the lowest-priority widget in a row goes first, and a trailing `…` marks the loss.",
  },
};

/**
 * Every key a HUD descriptor may carry: the shared keys in their table's order, then each key some
 * widget in `catalog` declares, alphabetically.
 *
 * The derived vocabulary, so adding an option to one widget's definition is the whole edit that
 * makes it a key: the validator accepts it, and the schema and docs list it, from here.
 */
export function descriptorKeyNames(catalog: WidgetCatalog = WIDGETS): ReadonlyArray<string> {
  const declared = new Set(
    Object.values(catalog).flatMap((definition) => Object.keys(definition.options)),
  );
  const owned = [...declared].filter((key) => !Object.hasOwn(DESCRIPTOR_KEYS, key)).sort();
  return [...Object.keys(DESCRIPTOR_KEYS), ...owned];
}

/**
 * The native task row's descriptor grammar, as data.
 *
 * A separate table from {@link DESCRIPTOR_KEYS} because it is a separate vocabulary: Claude's agent
 * panel takes a deliberately smaller, safe subset (no `command`, no `script`, no `include`), and
 * saying so by listing what it does take is the only way the subset stays a decision rather than an
 * accident. `scripts/generate-config-docs.ts` emits `$defs.subagent_widget` from this.
 *
 * The grammar has no `detail` or `detail_fg` key. `src/widgets/taskWidgets.ts` does not wire
 * `src/widgets/emphasis.ts` in (every one of the eleven task widgets is a single tier, so a
 * second-tier colour has nothing to qualify), and a key the panel accepts but never paints is the
 * exact trap this grammar exists to close for the HUD's own descriptors. `bold` and `italic` are
 * taken instead: {@link DESCRIPTOR_KEYS}'s doc strings "Render the widget bold." and "Render the
 * widget italic." apply unchanged, and `widgetBaseStyle` (`src/widgets/define.ts`) already carries
 * both into the base style a task cell is painted under.
 *
 * `style`, `format`, `text`, `width` and `icon` are each read by only some task widgets, yet sit
 * here for all of them, so `$defs.subagent_widget` stays one flat table. Validation narrows them
 * instead: `TASK_GRAMMAR`'s `widgetReads` has `reportUnreadKey` report one authored on a task
 * widget that never reads it, as the HUD does for its widgets' own options.
 */
export const TASK_DESCRIPTOR_KEYS: KeyTable<KeySpec> = {
  type: { kind: "string" },
  style: { kind: "string" },
  format: { kind: "string" },
  text: { kind: "string" },
  fg: { kind: "string" },
  bg: { kind: "string" },
  bold: { kind: "boolean" },
  italic: { kind: "boolean" },
  priority: { kind: "number", min: 0 },
  icon: { kind: "boolean" },
  width: { kind: "number", min: 0, integer: true },
  flex: { kind: "boolean" },
};

/**
 * Renders the offending value the way its diagnostic names it.
 *
 * Deliberately JavaScript's own string coercion, what `${value}` gives, and deliberately not
 * `JSON.stringify`. An author who writes `include = [nan]` has to read `Unknown counter 'NaN'`: the
 * token they typed. `JSON.stringify` renders both `NaN` and `Infinity` as `null`, which names
 * something that was never in the file, and renders an inline table as `{"a":1}` where the coercion
 * says `[object Object]`.
 */
function offendingValue(value: unknown): string {
  return typeof value === "object" && value !== null
    ? (value as { toString(): string }).toString()
    : String(value);
}

/** Resolves an option spec's diagnostic prose, which may depend on the offending value. */
function optionMessage(message: OptionMessage, value: unknown): string {
  return typeof message === "function" ? message(offendingValue(value)) : message;
}

/**
 * Renders a number option's constraint as the phrase its diagnostic carries.
 *
 * A widget that declares `min: 0, integer: true` for `width` gets `a non-negative integer`,
 * composed from the constraint rather than hard-coded beside a field name.
 */
export function numberConstraintPhrase(spec: {
  min?: number;
  max?: number;
  integer?: boolean;
}): string {
  const noun = spec.integer === true ? "integer" : "number";
  const article = spec.integer === true ? "an" : "a";
  if (spec.min === 0 && spec.max === undefined) {
    return `a non-negative ${noun}`;
  }
  if (spec.min !== undefined && spec.max !== undefined) {
    return `${article} ${noun} between ${spec.min} and ${spec.max}`;
  }
  if (spec.min !== undefined) {
    return `${article} ${noun} of at least ${spec.min}`;
  }
  if (spec.max !== undefined) {
    return `${article} ${noun} of at most ${spec.max}`;
  }
  return `${article} ${noun}`;
}

/**
 * One authored option under check: whose it is, what it is called, where it sits, and its value.
 *
 * The three per-kind checks below each need all four, and passing them as one record keeps every
 * signature about the check rather than about the plumbing.
 */
interface AuthoredOption {
  readonly widgetType: string;
  readonly field: string;
  readonly path: string;
  readonly value: unknown;
}

/**
 * Reports one refused value against the members its option declares.
 *
 * `enum` and `string-array` differ in what they refuse (the whole value, or one entry of it) but
 * not in how they say so, and the widget's optional `message` overrides the shared form for both.
 * What was refused and where it sits are therefore parameters rather than read off `option`: an
 * array entry is reported at its own index, not at the option's path.
 */
function reportNotAMember(
  diagnostics: Array<PresentationDiagnostic>,
  option: AuthoredOption,
  refusedPath: string,
  refused: unknown,
  members: ReadonlyArray<string>,
  message: OptionMessage | undefined,
): void {
  diagnostics.push(
    issue(
      "presentation.widget.value.enum",
      refusedPath,
      message === undefined
        ? `${option.widgetType} widget '${option.field}' must be ${quotedList(members)}.`
        : optionMessage(message, refused),
    ),
  );
}

/** Checks an `enum` option's value against the members its widget declares. */
function checkEnumOption(
  diagnostics: Array<PresentationDiagnostic>,
  option: AuthoredOption,
  spec: Extract<WidgetOptionSpec, { kind: "enum" }>,
): void {
  if ((spec.members as ReadonlyArray<unknown>).includes(option.value)) {
    return;
  }
  reportNotAMember(diagnostics, option, option.path, option.value, spec.members, spec.message);
}

/**
 * Checks every entry of a `string-array` option against the members its widget declares.
 *
 * A members list on an array option checks each entry: the offending name has to be named, and its
 * index is the only way the author can find it in a long list. An option with no members list has
 * nothing to check an entry against, and a value that is not an array at all was already reported
 * by the descriptor grammar.
 */
function checkStringArrayOption(
  diagnostics: Array<PresentationDiagnostic>,
  option: AuthoredOption,
  spec: Extract<WidgetOptionSpec, { kind: "string-array" }>,
): void {
  if (spec.members === undefined || !Array.isArray(option.value)) {
    return;
  }
  for (const [index, entry] of option.value.entries()) {
    if ((spec.members as ReadonlyArray<unknown>).includes(entry)) {
      continue;
    }
    reportNotAMember(
      diagnostics,
      option,
      `${option.path}[${index}]`,
      entry,
      spec.members,
      spec.message,
    );
  }
}

/**
 * Checks a `number` option against the `min`, `max`, and `integer` its widget declares.
 *
 * A value that is not a finite number is not this check's to report. `validateDescriptorKeys` has
 * already refused it as a type (the key's plain `number`), and this bound is narrower than that, so
 * a second finding here would only repeat one the author has.
 */
function checkNumberOption(
  diagnostics: Array<PresentationDiagnostic>,
  option: AuthoredOption,
  spec: Extract<WidgetOptionSpec, { kind: "number" }>,
): void {
  const value = option.value;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return;
  }
  const outOfRange =
    (spec.integer === true && !Number.isInteger(value)) ||
    (spec.min !== undefined && value < spec.min) ||
    (spec.max !== undefined && value > spec.max);
  if (!outOfRange) {
    return;
  }
  diagnostics.push(
    issue(
      "presentation.widget.value.range",
      option.path,
      `Widget key '${option.field}' must be ${numberConstraintPhrase(spec)}.`,
    ),
  );
}

/**
 * Runs the widget's own check of fields no single option can speak for.
 *
 * `command` needs an executable, and shell syntax in it is refused only without `args`: neither
 * field alone can say whether the pair is coherent. A failure the widget reports against no field
 * lands on the descriptor itself.
 */
function checkWidgetCrossField(
  diagnostics: Array<PresentationDiagnostic>,
  path: string,
  definition: WidgetDefinition,
  descriptor: WidgetDescriptor,
): void {
  const failure = definition.check?.(descriptor);
  if (failure) {
    diagnostics.push(crossFieldIssue(path, failure.path, failure.message));
  }
}

/** A widget's own check failing, at `field` under `path`, or at `path` itself for no field. */
export function crossFieldIssue(
  path: string,
  field: string,
  message: string,
): PresentationDiagnostic {
  return issue(
    "presentation.command.invalid",
    field === "" ? path : `${path}.${field}`,
    message,
    "warning",
  );
}

/**
 * Checks one descriptor's options against the grammar its own catalog file declares.
 *
 * The members and the prose live in `WIDGETS[type].options`, beside the renderer that reads them,
 * and this walks them; no widget's allowed values are restated here. Each kind's rule is its own
 * function above, so this is the walk and the dispatch and nothing else.
 *
 * The derived facts are each option's allowed members, numeric constraints, diagnostic message,
 * and any cross-field check. `HUD_GRAMMAR` (`src/config/widgetGrammar.ts`) captures `WIDGETS` in a
 * table evaluated at module scope, so the catalog must finish initialization before that module is
 * evaluated.
 *
 * Every `WidgetOptionSpec` variant a widget can narrow is read here, including every `min`, `max`,
 * and `integer` a catalog file declares. A spec nothing reads is documentation that cannot be
 * wrong, which is the same thing as documentation that cannot be right.
 *
 * `boolean` and `string` have no arm because they carry no constraint beyond their type, which
 * `validateDescriptorKeys` has already checked with the same code and the same prose.
 */
export function validateWidgetOptions(
  diagnostics: Array<PresentationDiagnostic>,
  path: string,
  descriptor: WidgetDescriptor,
  widgetType: string,
  /**
   * The catalog to read the widget's options from. Production passes the active grammar's catalog
   * explicitly; the frozen default keeps direct calls convenient, and the parameter lets tests
   * drive validation against a catalog assembled for the test. `WIDGETS` cannot be extended.
   */
  catalog: WidgetCatalog = WIDGETS,
  /**
   * Whether to run the widget's cross-field check.
   *
   * True for a grid descriptor, which is a complete statement of one widget. False for a
   * `[widgets.<type>]` entry, which is a fragment: `command`'s check asks whether the
   * executable/args *pair* is coherent, and a table that sets only `interval` has not made that
   * pair incoherent: the descriptor in the grid still supplies it. Running the check there would
   * report a widget that renders nothing about a widget that renders fine. The entry is checked
   * where it lands instead, on each descriptor it merges with (`judgeWidgetDefaults` in
   * `src/config/widgetDefaults.ts`).
   */
  crossField = true,
): void {
  const definition = lookupWidget(catalog, widgetType);
  if (!definition) {
    return;
  }
  const fields = descriptor as unknown as Record<string, unknown>;

  for (const [field, spec] of Object.entries(definition.options)) {
    const value = fields[field];
    if (value === undefined) {
      continue;
    }
    const option: AuthoredOption = { widgetType, field, path: `${path}.${field}`, value };

    if (spec.kind === "enum") {
      checkEnumOption(diagnostics, option, spec);
    } else if (spec.kind === "string-array") {
      checkStringArrayOption(diagnostics, option, spec);
    } else if (spec.kind === "number") {
      checkNumberOption(diagnostics, option, spec);
    }
  }

  if (crossField) {
    checkWidgetCrossField(diagnostics, path, definition, descriptor);
  }
}
