import { closestName } from "../text/closestName";
import { quotedList } from "../text/format";
import { WIDGETS, getRegisteredWidgetTypes } from "../widgets/catalog";
import { TASK_WIDGET_READS, TASK_WIDGET_TYPES } from "../widgets/taskWidgets";
import { foldWidgetType, lookupWidget } from "../widgets/vocabulary";
import type { WidgetCatalog, WidgetOptionSpec } from "../widgets/define";
import { classifyColor, isValidColor } from "./colorTokens";
import { copyTable, issue, unknownColor } from "./presentationPrimitives";
import type {
  AuthoredPresentation,
  KeySpec,
  PresentationDiagnostic,
} from "./presentationPrimitives";
import { isTable, markAuthoredKeys, markWrittenAt } from "./types";
import type { LayoutBreakpoint, RawObject, WidgetDescriptor } from "./types";
import {
  DESCRIPTOR_KEYS,
  numberConstraintPhrase,
  TASK_DESCRIPTOR_KEYS,
  validateWidgetOptions,
} from "./widgetOptions";

const COLOR_FIELDS = ["fg", "bg", "detail_fg"] as const;

/**
 * One authored vocabulary, as data.
 *
 * The HUD grid and Claude's native task row are the same grammar (rows of descriptors, complete
 * replacements at width breakpoints) over two different vocabularies. One set of walkers checks
 * both, and each finding has one code whichever surface it is found on: the surface is named in the
 * message, from the words below, and never in the code. This says what differs and nothing else.
 */
interface Grammar {
  /** Names this vocabulary in its widget findings: `widget`, or `task widget`. */
  readonly label: string;
  /** Names one breakpoint entry in its findings: `layout breakpoint`, or `breakpoint`. */
  readonly breakpointNoun: string;
  /**
   * Whether a type, range or members finding about a descriptor key's value, other than `type`'s,
   * names the key's owner (`Widget key 'width'`) or the key alone (`'width'`).
   */
  readonly namesKeyOwner: boolean;
  /** The authored key that carries the rows: `lines` for the HUD, `line` for a task row. */
  readonly rowsKey: string;
  /**
   * How many rows that key carries. A task row is one row, addressed without a row index, so it
   * has no per-row findings: its rows key is the row.
   */
  readonly maxLines?: number;
  /**
   * Whether the rows key must be present. A required rows key reports its own absence, so this
   * grammar never also says that `breakpoints` needs a base.
   */
  readonly rowsRequired: boolean;
  /** Whether an empty `breakpoints` array is a finding, or just no breakpoints. */
  readonly breakpointsNonEmpty: boolean;
  /** Whether a colour field that will not resolve is warned about. */
  readonly warnsUnknownColors: boolean;
  /** The legal widget names, lowercased. A function because the HUD's is the frozen catalog's. */
  readonly widgetTypes: () => ReadonlyArray<string>;
  /** Whether an unknown name is offered a near neighbour. */
  readonly suggest: boolean;
  /**
   * The descriptor keys this vocabulary accepts, and the value each takes. Where
   * {@link catalog} is set, each catalog widget's own options are keys too.
   */
  readonly descriptorKeys: Readonly<Record<string, KeySpec>>;
  /** Where a finding about an unknown `type` is reported, per entry form. */
  readonly unknownTypePath: (path: string, form: "string" | "object") => string;
  /** Where a finding about a missing or non-string `type` is reported. */
  readonly badTypePath: (path: string) => string;
  /** The widgets whose own options are keys too, and narrow them, where the vocabulary has any. */
  readonly catalog?: WidgetCatalog;
  /**
   * Each widget's name, mapped to the {@link descriptorKeys} it reads beyond the ones every widget
   * takes, where a vocabulary with no {@link catalog} still narrows its keys per widget: a key some
   * widget reads is unread on a widget that does not. Unlike `catalog`, it adds no keys and turns
   * on no option checks.
   */
  readonly widgetReads?: Readonly<Record<string, ReadonlyArray<string>>>;
}

/** Breakpoint entry keys are `min_width` plus whatever the vocabulary calls its rows. */
export function breakpointKeys(grammar: Grammar): ReadonlySet<string> {
  return new Set(["min_width", grammar.rowsKey]);
}

/**
 * The HUD grid: a scope's `layout.lines` and `layout.breakpoints`, over the widget catalog.
 *
 * Exported for `scripts/generate-config-docs.ts`, which reads the breakpoint keys off it rather
 * than restating them. It is data, not an entry point: the HUD has no fragment form, and a scope's
 * rows are walked where the scope writes them, by `validateConfigDocument`
 * (`src/config/documentGrammar.ts`).
 */
export const HUD_GRAMMAR: Grammar = {
  label: "widget",
  breakpointNoun: "layout breakpoint",
  namesKeyOwner: true,
  rowsKey: "lines",
  rowsRequired: false,
  breakpointsNonEmpty: true,
  warnsUnknownColors: true,
  widgetTypes: () => getRegisteredWidgetTypes().map((type) => type.toLowerCase()),
  suggest: true,
  descriptorKeys: DESCRIPTOR_KEYS,
  unknownTypePath: (path, form) => (form === "object" ? `${path}.type` : path),
  badTypePath: (path) => `${path}.type`,
  catalog: WIDGETS,
};

/**
 * Claude's native task row.
 *
 * One row, eleven widget names, and no colour warnings, no per-widget options and no near-neighbour
 * suggestions. `maxLines: 1` is why its key is `line`, singular, and stays singular: a task row is
 * one row and the configuration should say so.
 *
 * It narrows its shared keys per widget all the same, through `widgetReads` rather than `catalog`:
 * a catalog would also bring the HUD's option checks and the `[widgets.<type>]` mark, and neither
 * belongs to a task row.
 */
export const TASK_GRAMMAR: Grammar = {
  label: "task widget",
  breakpointNoun: "breakpoint",
  namesKeyOwner: false,
  rowsKey: "line",
  maxLines: 1,
  rowsRequired: true,
  breakpointsNonEmpty: false,
  warnsUnknownColors: false,
  widgetTypes: () => TASK_WIDGET_TYPES,
  suggest: false,
  descriptorKeys: TASK_DESCRIPTOR_KEYS,
  unknownTypePath: (path) => `${path}.type`,
  badTypePath: (path) => path,
  widgetReads: TASK_WIDGET_READS,
};

/**
 * The keys `agent_panel` accepts: its one row, and the breakpoints that replace it.
 *
 * The task row is the grammar's one fragment (its rows sit at its own root, not under a `layout`),
 * so it is the one vocabulary with a root key set. Exported for `scripts/generate-config-docs.ts`,
 * which emits `$defs.agent_panel` from it.
 */
export const TASK_ROW_KEYS: ReadonlySet<string> = new Set([TASK_GRAMMAR.rowsKey, "breakpoints"]);

/** `widget` becomes `Widget`: a vocabulary's label where it opens a sentence. */
function sentenceCase(words: string): string {
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The one spelling of an unknown widget name, on either surface. */
export function unknownWidget(
  grammar: Grammar,
  path: string,
  value: string,
  suggestion: string | null,
): PresentationDiagnostic {
  return issue(
    "presentation.widget.unknown",
    path,
    suggestion
      ? `Unknown ${grammar.label} '${value}'. Did you mean '${suggestion}'?`
      : `Unknown ${grammar.label} '${value}'.`,
  );
}

/** The one spelling of a descriptor table whose `type` is absent or blank, on either surface. */
function missingWidgetType(grammar: Grammar, path: string): PresentationDiagnostic {
  return issue(
    "presentation.widget.type",
    grammar.badTypePath(path),
    `${sentenceCase(grammar.label)} descriptor must contain a non-empty string 'type'.`,
  );
}

/** Names a descriptor key in a value finding, with or without its owner, as the grammar says. */
function keySubject(grammar: Grammar, key: string): string {
  return grammar.namesKeyOwner ? `${sentenceCase(grammar.label)} key '${key}'` : `'${key}'`;
}

/** Per-catalog index of option keys declared by any widget in that catalog. */
const CATALOG_OPTION_KEYS = new WeakMap<WidgetCatalog, ReadonlySet<string>>();

/**
 * Whether some widget in `catalog` declares `key` as one of its own options.
 *
 * Indexed lazily per catalog instance in a `WeakMap` so custom test catalogs stay isolated and
 * `WIDGETS` is indexed once instead of re-scanned on every descriptor key.
 */
function catalogOwnsKey(catalog: WidgetCatalog, key: string): boolean {
  let keys = CATALOG_OPTION_KEYS.get(catalog);
  if (!keys) {
    keys = new Set(Object.values(catalog).flatMap((definition) => Object.keys(definition.options)));
    CATALOG_OPTION_KEYS.set(catalog, keys);
  }
  return keys.has(key);
}

/** Whether `key` is in the vocabulary at all: a shared key, or some catalog widget's option. */
function isDescriptorKey(grammar: Grammar, key: string): boolean {
  if (Object.hasOwn(grammar.descriptorKeys, key)) {
    return true;
  }
  return grammar.catalog !== undefined && catalogOwnsKey(grammar.catalog, key);
}

/**
 * The plain type a widget option's value has: an `enum` holds a string, and its members are the
 * widget's narrowing, which {@link validateWidgetOptions} checks. So are `min`, `max` and
 * `integer`, which is why none of them is carried over.
 */
function optionKind(spec: WidgetOptionSpec): KeySpec["kind"] {
  return spec.kind === "enum" ? "string" : spec.kind;
}

/**
 * The spec a known descriptor key's value is type-checked against, or `undefined` for none.
 *
 * A shared key's is its row. A widget's own key is governed by the widget's own declaration. On a
 * descriptor whose widget is not known (no `type`, or one no widget has), no declaration governs,
 * so the key takes the type every widget declaring it agrees on, and no type check where they
 * disagree: the descriptor gets its own finding about its `type`.
 *
 * Only reached for a key {@link isDescriptorKey} accepted and {@link reportUnreadKey} let through,
 * so a known widget here is one that declares the key.
 */
function descriptorKeySpec(
  grammar: Grammar,
  widgetType: string | undefined,
  key: string,
): KeySpec | undefined {
  if (Object.hasOwn(grammar.descriptorKeys, key)) {
    return grammar.descriptorKeys[key];
  }
  const catalog = grammar.catalog ?? {};
  const governing = widgetType === undefined ? undefined : lookupWidget(catalog, widgetType);
  const declarations = governing ? [governing] : Object.values(catalog);
  const kinds = new Set(
    declarations.flatMap((definition) => {
      const option = Object.hasOwn(definition.options, key) ? definition.options[key] : undefined;
      return option === undefined ? [] : [optionKind(option)];
    }),
  );
  const [kind] = kinds;
  return kinds.size === 1 && kind !== undefined ? { kind } : undefined;
}

/**
 * What each flat descriptor-key kind accepts, and what it is called when it refuses.
 *
 * One row per kind, so a kind's test and the phrase explaining its refusal cannot drift apart. Both
 * halves of every row are ordinary values (a predicate and a string), so nothing but this table
 * holds `boolean`'s test beside `boolean`'s phrase; split across two dispatches, a swapped pair
 * typechecks and reads as prose. `test/config/widgetGrammar.test.ts`'s "the descriptor grammar's
 * type check, per kind" pins a case for every row.
 *
 * `enum` has no row: its members are the check, and {@link checkDescriptorKey} answers it before
 * reaching here.
 */
const FLAT_KEY_KINDS: Readonly<
  Record<
    Exclude<KeySpec["kind"], "enum">,
    { readonly accepts: (entry: unknown) => boolean; readonly phrase: string }
  >
> = {
  string: { accepts: (entry) => typeof entry === "string", phrase: "a string" },
  number: {
    accepts: (entry) => typeof entry === "number" && Number.isFinite(entry),
    phrase: "a finite number",
  },
  boolean: { accepts: (entry) => typeof entry === "boolean", phrase: "a boolean" },
  "string-array": {
    accepts: (entry) => Array.isArray(entry) && entry.every((item) => typeof item === "string"),
    phrase: "an array of strings",
  },
};

/**
 * Reports a key that is real but not this widget's to set, and says whether it did.
 *
 * A key that is some *other* widget's own option (`context`'s `format`, `cwd`'s `depth`) authored
 * on a widget that never declared it. Distinct from the unknown-key check its caller makes first:
 * the key is real and the vocabulary accepts it, so without this rule it would render nothing and
 * say nothing. That is the failure mode a removed key produces, closed here for a key that is
 * not this widget's to begin with.
 *
 * The HUD reads who owns a key off `grammar.catalog`. The task row has no catalog (no per-widget
 * options, and none of {@link validateWidgetOptions}'s checks), so it states the same thing as
 * `grammar.widgetReads`: `width` on `status` is unread because `context` reads it and `status` does
 * not. Keys every widget takes, such as `fg` or `priority`, are never unread. An unrecognised
 * `widgetType` has no entry in either, so it falls through to the widget-name finding
 * `normalizeDescriptorTable` pushes after the key walk instead of being reported a second time
 * here.
 */
function reportUnreadKey(
  diagnostics: Array<PresentationDiagnostic>,
  grammar: Grammar,
  widgetType: string | undefined,
  key: string,
  entryPath: string,
): boolean {
  if (widgetType === undefined || !leavesUnread(grammar, widgetType, key)) {
    return false;
  }
  diagnostics.push(
    issue(
      "presentation.widget.key.unread",
      entryPath,
      `${sentenceCase(grammar.label)} '${widgetType}' does not read '${key}'.`,
    ),
  );
  return true;
}

/** Whether `key` is some widget's to read and not `widgetType`'s, by whichever table the grammar has. */
function leavesUnread(grammar: Grammar, widgetType: string, key: string): boolean {
  if (grammar.catalog) {
    const definition = lookupWidget(grammar.catalog, widgetType);
    return (
      definition !== undefined &&
      !Object.hasOwn(definition.options, key) &&
      catalogOwnsKey(grammar.catalog, key)
    );
  }
  if (!grammar.widgetReads) {
    return false;
  }
  const reads = lookupWidget(grammar.widgetReads, widgetType);
  return (
    reads !== undefined &&
    !reads.includes(key) &&
    Object.values(grammar.widgetReads).some((keys) => keys.includes(key))
  );
}

/**
 * Checks one key's value against the spec its vocabulary gives that key.
 *
 * The three rules are ordered, and the order is the grammar's rather than any vocabulary's: members
 * first, then a bound the vocabulary states flatly, then the key's plain type. A number key the
 * vocabulary bounds flatly is a range check and not a type check: `width = "x"` and `width = 2.5`
 * are the same mistake to an author who was asked for a column count, and both get the phrase
 * naming the bound rather than the phrase naming the type.
 *
 * Neither shipped vocabulary has a flat `enum` key: every enum is some widget's own option, which
 * {@link validateWidgetOptions} checks against that widget's members.
 */
function checkDescriptorKey(
  diagnostics: Array<PresentationDiagnostic>,
  grammar: Grammar,
  spec: KeySpec,
  key: string,
  entry: unknown,
  entryPath: string,
): void {
  if (spec.kind === "enum") {
    const members = spec.members ?? [];
    if (typeof entry !== "string" || !members.includes(entry)) {
      diagnostics.push(
        issue(
          "presentation.widget.value.enum",
          entryPath,
          `${keySubject(grammar, key)} must be ${quotedList(members)}.`,
        ),
      );
    }
    return;
  }
  if (spec.kind === "number" && (spec.min !== undefined || spec.integer !== undefined)) {
    const ok = spec.integer === true ? Number.isInteger(entry) : Number.isFinite(entry);
    if (!ok || (spec.min !== undefined && (entry as number) < spec.min)) {
      diagnostics.push(
        issue(
          "presentation.widget.value.range",
          entryPath,
          `${keySubject(grammar, key)} must be ${numberConstraintPhrase(spec)}.`,
        ),
      );
    }
    return;
  }
  const kind = FLAT_KEY_KINDS[spec.kind];
  if (kind.accepts(entry)) {
    return;
  }
  diagnostics.push(
    issue(
      "presentation.widget.value.type",
      entryPath,
      `${keySubject(grammar, key)} must be ${kind.phrase}.`,
    ),
  );
}

/**
 * Checks every key on one authored table against the vocabulary's descriptor grammar.
 *
 * Shared with {@link normalizeDescriptorTable} and `resolveWidgetDefaults`
 * (`src/config/widgetDefaults.ts`) because a `[widgets.<type>]` entry is a descriptor table with
 * the `type` key taken away and the row position taken away, and nothing else. Sharing this loop is
 * what makes `width = "x"` in the table produce the byte-identical sentence it produces in the
 * grid, where a second copy of the loop would agree with it only by hand.
 *
 * The loop is the three questions asked of every key, in order: is it a key at all, is it this
 * widget's, and is its value what the key takes. Each answer is its own function.
 *
 * `type` is never checked here: the grid checks it against the vocabulary's name list afterwards,
 * and the table names the type in its own heading.
 */
export function validateDescriptorKeys(
  value: RawObject,
  path: string,
  grammar: Grammar,
  widgetType: string | undefined,
  diagnostics: Array<PresentationDiagnostic>,
): void {
  for (const [key, entry] of Object.entries(value)) {
    if (key === "type") {
      continue;
    }
    const entryPath = `${path}.${key}`;
    if (!isDescriptorKey(grammar, key)) {
      diagnostics.push(
        issue(
          "presentation.widget.key.unknown",
          entryPath,
          `Unknown ${grammar.label} key '${key}'.`,
        ),
      );
      continue;
    }
    if (reportUnreadKey(diagnostics, grammar, widgetType, key, entryPath)) {
      continue;
    }
    const spec = descriptorKeySpec(grammar, widgetType, key);
    if (spec) {
      checkDescriptorKey(diagnostics, grammar, spec, key, entry, entryPath);
    }
    if (key === "flex") {
      reportFlexIssue(diagnostics, entry, widgetType, entryPath);
    }
  }
}

/**
 * Checks every key on one HUD descriptor table against the vocabulary `catalog` derives.
 *
 * The grid's own key walk, with the catalog as a parameter for the reason
 * {@link validateWidgetOptions} has one: a test can show that a widget's option is a key because
 * the widget declares it, against a catalog assembled for the test. `widgetType` is the folded
 * type, or `undefined` for a table with none.
 */
export function validateWidgetKeys(
  diagnostics: Array<PresentationDiagnostic>,
  path: string,
  table: RawObject,
  widgetType: string | undefined,
  catalog: WidgetCatalog = WIDGETS,
): void {
  validateDescriptorKeys(table, path, { ...HUD_GRAMMAR, catalog }, widgetType, diagnostics);
}

/**
 * A `flex` that contradicts the compositor, in a row, a task row or a `[widgets.<type>]` table.
 *
 * Only a spacer flexes, and it always does (`src/statusline/layout.ts isSpacer`, the one
 * statement of the rule). `flex = false` on a spacer is refused, because a spacer that does not
 * absorb slack is no widget at all: it renders nothing. `flex = true` on any other widget is
 * refused, because the compositor draws that widget's content and gives it none of the row's
 * slack. Accepting either would print a configuration the render does not follow.
 * The other two combinations say what is true anyway and stay valid. `widgetType` is the folded
 * type the descriptor will carry, so a `Spacer` is a spacer; a table whose type is missing or not
 * a string gets no finding here, since what it is cannot be told.
 */
function reportFlexIssue(
  diagnostics: Array<PresentationDiagnostic>,
  entry: unknown,
  widgetType: string | undefined,
  path: string,
): void {
  if (widgetType === undefined) {
    return;
  }
  if (entry === false && widgetType === "spacer") {
    diagnostics.push(
      issue(
        "presentation.spacer.flex",
        path,
        "A spacer always flexes; 'flex = false' is not allowed.",
      ),
    );
  }
  if (entry === true && widgetType !== "spacer") {
    diagnostics.push(
      issue(
        "presentation.widget.flex",
        path,
        `Only a spacer flexes; 'flex = true' is not allowed on '${widgetType}'.`,
      ),
    );
  }
}

/** Warns about a colour field this descriptor or table entry names that will not resolve. */
export function checkColorFields(
  descriptor: WidgetDescriptor,
  path: string,
  grammar: Grammar,
  diagnostics: Array<PresentationDiagnostic>,
): void {
  if (!grammar.warnsUnknownColors) {
    return;
  }
  for (const field of COLOR_FIELDS) {
    const color = descriptor[field];
    // The same classifier `parseColor` (`src/text/color.ts`) renders through, so a warning here is
    // exactly a value that renders unstyled or falls back: an unknown one paints nothing of its
    // own, and an empty one reads as absent (an empty `fg` falls back to the widget's declared
    // colour, an empty `detail_fg` to `config.theme.detail`, and an empty `bg` draws no
    // background).
    if (typeof color === "string" && !isValidColor(classifyColor(color))) {
      diagnostics.push(unknownColor(`${path}.${field}`, field, color));
    }
  }
}

/**
 * Reports a type the vocabulary has no widget for, and says whether it did.
 *
 * The grammar decides where the finding sits for each form of entry, and whether a near neighbour
 * is offered at all. `type` is the folded type the vocabulary is searched by; the finding quotes
 * `written`, the trimmed string the author wrote, so a `Txet` is reported as `Txet`.
 */
function reportUnknownType(
  diagnostics: Array<PresentationDiagnostic>,
  grammar: Grammar,
  knownWidgets: ReadonlyArray<string>,
  type: string,
  written: string,
  form: "string" | "object",
  path: string,
): boolean {
  if (knownWidgets.includes(type)) {
    return false;
  }
  const suggestion = grammar.suggest ? closestName(written, knownWidgets) : null;
  diagnostics.push(
    unknownWidget(grammar, grammar.unknownTypePath(path, form), written, suggestion),
  );
  return true;
}

/**
 * Checks and normalizes a widget given as a bare type string.
 *
 * The `type` mark this writes shows in no resolved configuration. Its only reader is the
 * widget-defaults pass, `applyWidgetDefaults` (`src/config/cascade.ts`), which consults it only for
 * a key some `[widgets.<type>]` entry sets, and an entry that sets `type` is refused with an error,
 * which withholds its whole table. The mark is written because it is the true answer to which keys
 * the author wrote.
 */
function normalizeBareType(
  value: string,
  path: string,
  grammar: Grammar,
  knownWidgets: ReadonlyArray<string>,
  diagnostics: Array<PresentationDiagnostic>,
  markAuthored: boolean,
): WidgetDescriptor | null {
  const written = value.trim();
  if (!written) {
    diagnostics.push(
      issue(
        "presentation.widget.type",
        path,
        `${sentenceCase(grammar.label)} type must not be empty.`,
      ),
    );
    return null;
  }
  const type = foldWidgetType(value);
  if (reportUnknownType(diagnostics, grammar, knownWidgets, type, written, "string", path)) {
    return null;
  }
  // A bare name states one key, and the descriptor carries that one key: whether it flexes is the
  // compositor's rule, not a default written onto it here. Its type is folded here, once, so every
  // reader of a resolved descriptor compares it as it is.
  const bare: WidgetDescriptor = { type };
  if (markAuthored) {
    markAuthoredKeys(bare, ["type"]);
  }
  return bare;
}

/**
 * Checks and normalizes a widget given as a descriptor table.
 *
 * Its keys are walked before `type` is checked, whatever `type` turns out to be: a table whose
 * `type` is missing, not a string, or unknown still has its other keys checked, and their findings
 * come ahead of the one about `type`.
 */
function normalizeDescriptorTable(
  value: RawObject,
  path: string,
  grammar: Grammar,
  knownWidgets: ReadonlyArray<string>,
  diagnostics: Array<PresentationDiagnostic>,
  markAuthored: boolean,
): WidgetDescriptor | null {
  // `type` is checked below, against the vocabulary's own name list, rather than as one more
  // string key, so this walk is only about the options a descriptor carries.
  const type = typeof value.type === "string" ? foldWidgetType(value.type) : undefined;
  validateDescriptorKeys(value, path, grammar, type, diagnostics);

  if (value.type === undefined) {
    diagnostics.push(missingWidgetType(grammar, path));
    return null;
  }
  if (typeof value.type !== "string") {
    diagnostics.push(
      issue(
        "presentation.widget.value.type",
        grammar.badTypePath(path),
        `${sentenceCase(grammar.label)} key 'type' must be a string.`,
      ),
    );
    return null;
  }
  if (!type) {
    diagnostics.push(missingWidgetType(grammar, path));
    return null;
  }
  const written = value.type.trim();
  if (reportUnknownType(diagnostics, grammar, knownWidgets, type, written, "object", path)) {
    return null;
  }

  // The descriptor carries the folded type, as a bare name's does.
  const descriptor = { ...copyTable(value), type } as WidgetDescriptor;
  if (markAuthored) {
    markAuthoredKeys(descriptor, Object.keys(value));
  }
  checkColorFields(descriptor, path, grammar, diagnostics);
  if (grammar.catalog) {
    validateWidgetOptions(diagnostics, path, descriptor, type, grammar.catalog);
  }
  return descriptor;
}

/**
 * Checks and normalizes one descriptor against the vocabulary it was authored in.
 *
 * One walk for both. What the vocabulary decides is which keys exist, which names are legal, and
 * the words its findings name it by: not their codes, and not the order the checks happen in,
 * both of which are the grammar's.
 */
function normalizeWidget(
  value: unknown,
  path: string,
  grammar: Grammar,
  knownWidgets: ReadonlyArray<string>,
  diagnostics: Array<PresentationDiagnostic>,
  /**
   * Whether the descriptors this walk returns carry the authored-key mark.
   *
   * Off by default, and deliberately not a {@link Grammar} field, because the same HUD grammar
   * validates two different things: a document the user wrote, whose keys outrank
   * `[widgets.<type>]`, and a preset, whose keys do not. Only `config.toml`'s rules,
   * `CONFIG_DOCUMENT_RULES` (`src/config/authoredEngine.ts`), turn it on.
   */
  markAuthored = false,
): WidgetDescriptor | null {
  if (typeof value === "string") {
    return normalizeBareType(value, path, grammar, knownWidgets, diagnostics, markAuthored);
  }
  if (!isTable(value)) {
    diagnostics.push(
      issue(
        "presentation.widget.type",
        path,
        `${sentenceCase(grammar.label)} must be a type string or descriptor object.`,
      ),
    );
    return null;
  }
  return normalizeDescriptorTable(value, path, grammar, knownWidgets, diagnostics, markAuthored);
}

/**
 * Walks the rows one vocabulary's rows key carries.
 *
 * `maxLines: 1` is the whole difference in shape between the two: a task row's `line` is one row
 * and is addressed without a row index, so `$.line[0]` names its first widget where the HUD's
 * `$.layout.lines[0][0]` names a widget in its first row.
 */
function validateRows(
  value: unknown,
  grammar: Grammar,
  diagnostics: Array<PresentationDiagnostic>,
  path: string,
  markAuthored = false,
): Array<Array<WidgetDescriptor>> | undefined {
  const single = grammar.maxLines === 1;
  const key = grammar.rowsKey;
  if (!Array.isArray(value)) {
    diagnostics.push(
      issue(
        "presentation.value.type",
        path,
        single
          ? `'${key}' must be a non-empty array.`
          : `'${key}' must be an array of line arrays.`,
      ),
    );
    return undefined;
  }
  if (value.length === 0) {
    diagnostics.push(
      issue(
        "presentation.lines.empty",
        path,
        single ? `'${key}' must be a non-empty array.` : `'${key}' must contain at least one row.`,
      ),
    );
    if (single) {
      return undefined;
    }
  }

  const knownWidgets = grammar.widgetTypes();
  const readRow = (row: ReadonlyArray<unknown>, rowPath: string): Array<WidgetDescriptor> =>
    row.flatMap((widget, index) => {
      const widgetPath = `${rowPath}[${index}]`;
      const normalized = normalizeWidget(
        widget,
        widgetPath,
        grammar,
        knownWidgets,
        diagnostics,
        markAuthored,
      );
      if (!normalized) {
        return [];
      }
      // Only the HUD's rows meet `[widgets.<type>]`, and only they are settled of the mark.
      if (grammar.catalog) {
        markWrittenAt(normalized, widgetPath);
      }
      return [normalized];
    });

  if (single) {
    return [readRow(value, path)];
  }
  return value.map((row, rowIndex) => {
    const rowPath = `${path}[${rowIndex}]`;
    if (!Array.isArray(row)) {
      diagnostics.push(
        issue(
          "presentation.lines.row.type",
          rowPath,
          "LineLayout row must be an array of widgets.",
        ),
      );
      return [];
    }
    if (row.length === 0) {
      diagnostics.push(
        issue(
          "presentation.lines.row.empty",
          rowPath,
          "LineLayout row must contain at least one widget.",
        ),
      );
    }
    return readRow(row, rowPath);
  });
}

/** Complete replacement rows, each activated at its own minimum width. One walk for both. */
function validateBreakpoints(
  value: unknown,
  grammar: Grammar,
  diagnostics: Array<PresentationDiagnostic>,
  path: string,
  markAuthored = false,
): Array<LayoutBreakpoint> | undefined {
  const noun = grammar.breakpointNoun;
  if (!Array.isArray(value)) {
    diagnostics.push(issue("presentation.value.type", path, "'breakpoints' must be an array."));
    return undefined;
  }
  if (value.length === 0 && grammar.breakpointsNonEmpty) {
    diagnostics.push(
      issue(
        "presentation.breakpoints.empty",
        path,
        `'breakpoints' must contain at least one ${noun}.`,
      ),
    );
  }

  const keys = breakpointKeys(grammar);
  const seenWidths = new Set<number>();
  const breakpoints = value.flatMap((entry, index): Array<LayoutBreakpoint> => {
    const entryPath = `${path}[${index}]`;
    if (!isTable(entry)) {
      diagnostics.push(
        issue(
          "presentation.breakpoints.entry.type",
          entryPath,
          `${sentenceCase(noun)} must be an object.`,
        ),
      );
      return [];
    }
    for (const key of Object.keys(entry)) {
      if (keys.has(key)) {
        continue;
      }
      diagnostics.push(
        issue(
          "presentation.breakpoints.key.unknown",
          `${entryPath}.${key}`,
          `Unknown ${noun} key '${key}'.`,
        ),
      );
    }

    const minWidth = entry.min_width;
    if (typeof minWidth !== "number" || !Number.isInteger(minWidth) || minWidth < 1) {
      diagnostics.push(
        issue(
          "presentation.breakpoints.width.range",
          `${entryPath}.min_width`,
          "'min_width' must be a positive integer.",
        ),
      );
    } else if (seenWidths.has(minWidth)) {
      diagnostics.push(
        issue(
          "presentation.breakpoints.width.duplicate",
          `${entryPath}.min_width`,
          `Duplicate ${noun} width ${minWidth}.`,
        ),
      );
    } else {
      seenWidths.add(minWidth);
    }

    const lines = validateRows(
      entry[grammar.rowsKey],
      grammar,
      diagnostics,
      `${entryPath}.${grammar.rowsKey}`,
      markAuthored,
    );
    return typeof minWidth === "number" && Number.isInteger(minWidth) && minWidth >= 1 && lines
      ? [{ min_width: minWidth, lines }]
      : [];
  });
  return breakpoints.sort((left, right) => left.min_width - right.min_width);
}

/**
 * Validate one layout's rows and breakpoints into `value`, reporting each at the path it was
 * written at.
 *
 * Both vocabularies' rows go through here. A configuration scope (`config.toml`'s or a preset
 * file's) carries the HUD's in its `layout` table, so they sit at `$.layout.lines`, exactly as the
 * author wrote them; the task row carries its one row at its own root, so it sits at `$.line`.
 * Reading the rows where they were written is what spares every caller a copy into a synthetic
 * fragment and a rewrite of every path the walk reports.
 */
export function resolveLayoutRows(
  value: AuthoredPresentation,
  layout: RawObject | undefined,
  layoutPath: string,
  grammar: Grammar,
  /**
   * Whether every descriptor this resolves remembers which keys the author wrote.
   *
   * The provenance question, and the reason it is a parameter rather than a `Grammar`
   * field: the same grammar validates rows the user wrote in `config.toml`, whose keys outrank
   * `[widgets.<type>]`, and rows a preset contributed, whose keys do not.
   */
  markAuthored: boolean,
  diagnostics: Array<PresentationDiagnostic>,
): void {
  const rowsPath = `${layoutPath}.${grammar.rowsKey}`;
  const rows = layout?.[grammar.rowsKey];
  if (rows !== undefined || grammar.rowsRequired) {
    value.lines = validateRows(rows, grammar, diagnostics, rowsPath, markAuthored);
  }
  const breakpointsPath = `${layoutPath}.breakpoints`;
  if (layout?.breakpoints !== undefined) {
    value.breakpoints = validateBreakpoints(
      layout.breakpoints,
      grammar,
      diagnostics,
      breakpointsPath,
      markAuthored,
    );
    // A required rows key has already reported its own absence at its own path.
    if (rows === undefined && !grammar.rowsRequired) {
      diagnostics.push(
        issue(
          "presentation.breakpoints.base_required",
          breakpointsPath,
          `'breakpoints' requires base '${grammar.rowsKey}' in the same layout.`,
        ),
      );
    }
  }
}

/**
 * Returns all presentation diagnostics together with a normalized value only when no error was
 * found. Warnings do not suppress the value.
 */
interface PresentationResolution {
  value: AuthoredPresentation | null;
  diagnostics: ReadonlyArray<PresentationDiagnostic>;
}

/** A presentation and its findings, with the presentation withheld if any finding is an error. */
export function settled(
  value: AuthoredPresentation,
  diagnostics: Array<PresentationDiagnostic>,
): PresentationResolution {
  return {
    value: diagnostics.some((entry) => entry.severity === "error") ? null : value,
    diagnostics,
  };
}

/**
 * Validate and normalize Claude's task row, `agent_panel`: the grammar's one fragment.
 *
 * Its rows key and `breakpoints` sit at its own root, so its root is checked here (that it is a
 * table, and that it holds nothing else) before its rows are walked over {@link TASK_GRAMMAR}. The
 * HUD has no fragment: a configuration scope writes its rows under `layout`, and goes through
 * `resolveScopePresentation` (`src/config/documentGrammar.ts`). The returned descriptors
 * intentionally retain semantic colour tokens; the cascade resolves the theme once, after every
 * layer, and `descriptorColor` (`src/config/colorTokens.ts`) resolves each against it where the
 * colour is read.
 */
export function resolveAgentPanel(raw: unknown): PresentationResolution {
  if (!isTable(raw)) {
    return {
      value: null,
      diagnostics: [issue("presentation.root.type", "$", "'agent_panel' must be an object.")],
    };
  }

  const diagnostics: Array<PresentationDiagnostic> = [];
  for (const key of Object.keys(raw)) {
    if (TASK_ROW_KEYS.has(key)) {
      continue;
    }
    diagnostics.push(
      issue("presentation.key.unknown", `$.${key}`, `Unknown agent-panel key '${key}'.`),
    );
  }
  const value: AuthoredPresentation = {};
  resolveLayoutRows(value, raw, "$", TASK_GRAMMAR, false, diagnostics);
  return settled(value, diagnostics);
}
