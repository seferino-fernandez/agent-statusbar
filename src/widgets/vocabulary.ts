/**
 * The one builder of a compositor {@link Vocabulary}, for both status-line lifecycles.
 *
 * The HUD catalog and the task row's table stay apart: two tables, two contexts, and
 * `Need = never` on the task side. What they share is the adapter between a table and the
 * compositor (descriptor `priority` over the entry's over the vocabulary's default, the helpers
 * bound to each cell, the render plus its base style, and the lookup), and that is stated here
 * once, so the two cannot drift. The default priority and `defer` are data the caller passes,
 * because they are what differs.
 */

import { descriptorColor } from "../config/colorTokens";
import type { Config, WidgetDescriptor } from "../config/types";
import type { RenderedCell, Vocabulary } from "../statusline/layout";
import type { StyledText } from "../text/styled";
import type { ThemeSlot } from "../themes/slots";
import { forCell } from "./context";
import { widgetBaseStyle } from "./define";
import type { CellHelpers } from "./types";

/**
 * What the builder reads from one table entry: its priority, default colour and renderer. The
 * renderer is called with the vocabulary's context plus the helpers bound to its cell.
 */
interface VocabularyEntry<Ctx> {
  readonly priority: number;
  readonly color?: ThemeSlot;
  readonly render: (widget: WidgetDescriptor, ctx: Ctx & CellHelpers) => StyledText;
}

/**
 * The one place a descriptor's `type` becomes a table entry.
 *
 * The grammar folds a widget's type once, when it reads one in `normalizeWidget`
 * (`src/config/widgetGrammar.ts`), so every resolved descriptor already carries its canonical
 * type. The lookup folds again only for a descriptor built by hand, in code or a test, so a
 * hand-built `STATUS` still finds its entry.
 *
 * `Object.hasOwn` is what keeps the lookup to the table's own names. A record lookup inherits
 * `Object.prototype`, so `type = "constructor"` would otherwise resolve to a function with no
 * `render` and throw on the call.
 */
export function lookupWidget<Entry>(
  table: Readonly<Record<string, Entry>>,
  type: string | undefined,
): Entry | undefined {
  if (type === undefined || type === "") {
    return undefined;
  }
  if (Object.hasOwn(table, type)) {
    return table[type];
  }
  const name = foldWidgetType(type);
  return name !== type && Object.hasOwn(table, name) ? table[name] : undefined;
}

/**
 * The one case rule for a widget name: the grammar applies it to every type it reads, and the lookup
 * and catalog assembly share it.
 */
export function foldWidgetType(type: string): string {
  return type.trim().toLowerCase();
}

/**
 * One descriptor rendered against its entry, with the base style the compositor paints under it.
 *
 * This is where a cell is assembled, and so where the three colour levels meet: the renderer is
 * handed a `tone` bound to this descriptor ({@link forCell}), and the base carries the entry's
 * declared colour under the descriptor's own styling. Nothing downstream re-decides either.
 */
export function renderCell<Ctx extends { readonly config: Config }>(
  table: Readonly<Record<string, VocabularyEntry<Ctx>>>,
  descriptor: WidgetDescriptor,
  ctx: Ctx,
): RenderedCell {
  const entry = lookupWidget(table, descriptor.type);
  const resolvedFg = descriptorColor(descriptor.fg, ctx.config) ?? null;
  return {
    text: entry?.render(descriptor, forCell(ctx, descriptor, resolvedFg)) ?? [],
    base: widgetBaseStyle(
      descriptor,
      entry?.color ? ctx.config.theme[entry.color] : undefined,
      ctx.config,
      resolvedFg,
    ),
  };
}

/**
 * A table as the compositor sees it.
 *
 * `defer` is passed through only when given: a vocabulary without one stages every cell in one
 * pass, and the task row, whose `Need` is `never`, has no way to supply one.
 */
export function buildVocabulary<Ctx extends { readonly config: Config }, Need = never>(
  table: Readonly<Record<string, VocabularyEntry<Ctx>>>,
  defaultPriority: number,
  defer?: (descriptor: WidgetDescriptor, ctx: Ctx) => ReadonlyArray<Need>,
): Vocabulary<Ctx, Need> {
  const priority = (descriptor: WidgetDescriptor): number =>
    typeof descriptor.priority === "number"
      ? descriptor.priority
      : (lookupWidget(table, descriptor.type)?.priority ?? defaultPriority);
  const render = (descriptor: WidgetDescriptor, ctx: Ctx): RenderedCell =>
    renderCell(table, descriptor, ctx);
  return defer === undefined ? { priority, render } : { priority, render, defer };
}
