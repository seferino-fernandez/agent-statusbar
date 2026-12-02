/**
 * Validation of authored `[widgets.<type>]` defaults tables against the HUD descriptor grammar.
 */

import { closestName } from "../text/closestName";
import { WIDGETS } from "../widgets/catalog";
import { TASK_WIDGET_TYPES } from "../widgets/taskWidgets";
import type { WidgetCatalog, WidgetDefinition } from "../widgets/define";
import { foldWidgetType, lookupWidget } from "../widgets/vocabulary";
import { copyTable, issue } from "./presentationPrimitives";
import type { PresentationDiagnostic } from "./presentationPrimitives";
import { isTable } from "./types";
import type { RawObject, WidgetDefaultsTable, WidgetDescriptor } from "./types";
import {
  checkColorFields,
  HUD_GRAMMAR,
  unknownWidget,
  validateDescriptorKeys,
} from "./widgetGrammar";
import { crossFieldIssue, validateWidgetOptions } from "./widgetOptions";

/**
 * Returns all widget-default diagnostics together with normalized defaults only when no error was
 * found. Warnings do not suppress the table.
 */
interface WidgetDefaultsResolution {
  value: WidgetDefaultsTable | null;
  diagnostics: ReadonlyArray<PresentationDiagnostic>;
}

/** Reports a `[widgets.<type>]` heading that names no HUD widget. */
function reportNonHudHeading(
  diagnostics: Array<PresentationDiagnostic>,
  knownWidgets: ReadonlyArray<string>,
  name: string,
  type: string,
  path: string,
): void {
  // A task-row name is not a near-miss for a HUD widget, it is the wrong vocabulary: several
  // of the eleven (`status`, `identity`, `elapsed`) exist only on Claude's agent panel, which
  // this table deliberately does not reach. Saying "unknown widget" about a widget that plainly
  // exists would send the author looking for a typo they did not make.
  if (TASK_WIDGET_TYPES.includes(type)) {
    diagnostics.push(
      issue(
        "presentation.widgets.task_row",
        path,
        `Widget defaults cover HUD widgets only; '${name}' is a task-row widget.`,
      ),
    );
    return;
  }
  diagnostics.push(unknownWidget(HUD_GRAMMAR, path, name, closestName(name, knownWidgets)));
}

/**
 * Warns about two headings for one type, which only case or surrounding whitespace can produce.
 *
 * Every heading that names a HUD widget is passed here; the warning fires only for a type an
 * earlier heading already named. TOML rejects an exact repeat of `[widgets.context]` before
 * {@link resolveWidgetDefaults} ever sees it, so the only way to reach the warning is a case or
 * whitespace slip (`[widgets.Context]` beside `[widgets.context]`), and the type is folded because
 * the grid folds a widget's type to the same canonical name when it reads one. Merged key by key,
 * later keys winning, rather than rejected: unlike a duplicate breakpoint width, which is two
 * complete replacement grids claiming one threshold and has no reading at all, two tables for one
 * widget have exactly one obvious reading, and it is the same one every other layer of this cascade
 * already uses. So this is a warning and not an error: the document still resolves, and the author
 * is told rather than left wondering where the first table's `fg` went. Silently keeping only the
 * later table, which is what a plain assignment of it would do, is the one outcome nobody could
 * want.
 */
function warnDuplicateHeading(
  diagnostics: Array<PresentationDiagnostic>,
  named: ReadonlySet<string>,
  name: string,
  type: string,
  path: string,
): void {
  if (!named.has(type)) {
    return;
  }
  diagnostics.push(
    issue(
      "presentation.widgets.duplicate",
      path,
      `[widgets.${name}] is set more than once in this scope; entries are merged, later keys win.`,
      "warning",
    ),
  );
}

/**
 * Checks one `[widgets.<type>]` entry: refuses a `type` key, then runs the grid's own checks, all
 * but the widget's own cross-field check, which needs the descriptor the entry merges into.
 */
function validateWidgetDefaultsEntry(
  diagnostics: Array<PresentationDiagnostic>,
  entry: RawObject,
  name: string,
  type: string,
  path: string,
): void {
  // `type` inside an entry is not an unknown key: it is a real descriptor key used to say
  // something the heading has already said, and possibly to contradict it. The heading wins,
  // and the author is told rather than left with a table that silently means something else.
  if (Object.hasOwn(entry, "type")) {
    diagnostics.push(
      issue(
        "presentation.widgets.key.type",
        `${path}.type`,
        `'type' cannot be set in [widgets.${name}]; the table names the type.`,
      ),
    );
  }

  validateDescriptorKeys(entry, path, HUD_GRAMMAR, type, diagnostics);
  const descriptor = { ...copyTable(entry), type } as WidgetDescriptor;
  checkColorFields(descriptor, path, HUD_GRAMMAR, diagnostics);
  validateWidgetOptions(diagnostics, path, descriptor, type, WIDGETS, false);
}

/**
 * Validate an authored `[widgets.<type>]` table against the grid's own descriptor grammar.
 *
 * The table's grammar is deliberately not a new one. An entry is a descriptor with two things
 * removed (its `type`, which the table heading already names, and its position in a row), so
 * everything an author can get wrong inside one is a mistake the grid already has words for, and
 * it is spelled with the grid's words at the table's path. `validateDescriptorKeys` and
 * `validateWidgetOptions` are the same calls `normalizeDescriptorTable` makes; the four findings
 * this function owns are the four the grid has no equivalent of. The widget's own check runs on the
 * merged descriptor, once the grid is known ({@link judgeWidgetDefaults}).
 *
 * Presence is not among them. There is no `hide` key and never will be one: a
 * widget's presence is its membership in the grid and nothing else, so a table for a type that
 * appears nowhere in the resolved grid is valid and does nothing, exactly like a table for a type
 * that appears in a breakpoint the terminal is too narrow to reach.
 */
export function resolveWidgetDefaults(raw: unknown): WidgetDefaultsResolution {
  const diagnostics: Array<PresentationDiagnostic> = [];
  if (!isTable(raw)) {
    diagnostics.push(
      issue("presentation.widgets.type", "$.widgets", "'widgets' must be a table of widget types."),
    );
    return { value: null, diagnostics };
  }

  const knownWidgets = HUD_GRAMMAR.widgetTypes();
  const table: Record<string, Record<string, unknown>> = {};
  const named = new Set<string>();

  for (const [name, entry] of Object.entries(raw)) {
    const path = `$.widgets.${name}`;
    const type = foldWidgetType(name);

    if (!knownWidgets.includes(type)) {
      reportNonHudHeading(diagnostics, knownWidgets, name, type, path);
      continue;
    }
    warnDuplicateHeading(diagnostics, named, name, type, path);
    named.add(type);

    if (!isTable(entry)) {
      diagnostics.push(
        issue("presentation.widgets.type", path, `[widgets.${name}] must be a table.`),
      );
      continue;
    }
    validateWidgetDefaultsEntry(diagnostics, entry, name, type, path);

    // Merged key by key into whatever an earlier heading for this type left, later keys winning.
    table[type] = { ...table[type], ...copyTable(entry) };
  }

  return {
    value: diagnostics.some((entry) => entry.severity === "error") ? null : table,
    diagnostics,
  };
}

type CheckFailure = ReturnType<NonNullable<WidgetDefinition["check"]>>;

function sameFailure(left: CheckFailure, right: CheckFailure): boolean {
  return left?.path === right?.path && left?.message === right?.message;
}

/**
 * What `[widgets.<type>]` did to one grid descriptor, by the widget's own check
 * (`checkWidgetCrossField` in `src/config/widgetOptions.ts`) run on the descriptor as written and
 * again as merged.
 *
 * Paths are relative: `withdrawn` to the descriptor, `introduced` to the table.
 */
interface WidgetDefaultsVerdict {
  /**
   * The finding the descriptor as written gets and the merged one does not: the grid's `{ type =
   * "command" }` whose `command` a table supplies renders, so its as-written warning is withdrawn.
   */
  readonly withdrawn?: PresentationDiagnostic;
  /** The finding the merged descriptor gets and the one as written does not, at {@link by}. */
  readonly introduced?: PresentationDiagnostic;
  /**
   * The table key that introduced the fault, or `""` for the table itself. It is the key the check
   * names when the table set it; otherwise the first set key whose reversal changes the verdict, so
   * `command`'s pair check, which names no field, still lands on the key that broke the pair.
   */
  readonly by?: string;
}

/**
 * Judges one merged descriptor. A failure the descriptor as written already has is the grid's own,
 * already reported where it was written, so a table that leaves it as it was says nothing.
 *
 * @param supplied - The keys a table set on the descriptor, in the order the table holds them.
 */
export function judgeWidgetDefaults(
  written: WidgetDescriptor,
  merged: WidgetDescriptor,
  supplied: ReadonlyArray<string>,
  catalog: WidgetCatalog = WIDGETS,
): WidgetDefaultsVerdict {
  const check = lookupWidget(catalog, written.type)?.check;
  if (!check) {
    return {};
  }
  const before = check(written);
  const after = check(merged);
  if (sameFailure(before, after)) {
    return {};
  }
  const withdrawn = before ? { withdrawn: crossFieldIssue("$", before.path, before.message) } : {};
  if (!after) {
    return withdrawn;
  }

  const reverted = (key: string): WidgetDescriptor => {
    const copy = { ...merged } as unknown as RawObject;
    if (Object.hasOwn(written, key)) {
      copy[key] = (written as unknown as RawObject)[key];
    } else {
      delete copy[key];
    }
    return copy as unknown as WidgetDescriptor;
  };
  const by = supplied.includes(after.path)
    ? after.path
    : (supplied.find((key) => !sameFailure(check(reverted(key)), after)) ?? "");
  return {
    ...withdrawn,
    introduced: crossFieldIssue("$", by, after.message),
    by,
  };
}
