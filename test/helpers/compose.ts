/**
 * Composing a HUD line in one call, for tests.
 *
 * These wrappers have no production caller, so they live at the seam that wants them, and the
 * compositor's exported surface stays the four calls production makes.
 *
 * The width fallback is a convenience of this helper too: a non-positive width becomes the
 * standard terminal width. No production caller can reach that case (`resolveTerminalWidth`
 * always answers a positive width, and a task row's width is Claude's validated `columns`), and
 * the task path forbids it.
 */

import { STANDARD_TERMINAL_WIDTH } from "../../src/platform/terminalWidth";
import { frameFor, planLines } from "../../src/statusline/layout";
import type { LinePlan, LineWidgets } from "../../src/statusline/layout";
import { WIDGETS, hudWidgets } from "../../src/widgets/catalog";
import type { WidgetCatalog, WidgetDataNeed } from "../../src/widgets/define";
import type { WidgetRenderContext } from "../../src/widgets/types";

/** Stages `lines` the way `ProviderRegistry` does, with an explicit deferred-reading set. */
export function hudPlan(
  lines: ReadonlyArray<LineWidgets>,
  ctx: WidgetRenderContext,
  width: number,
  separator: string = " │ ",
  deferred: ReadonlySet<WidgetDataNeed> = new Set(),
  catalog: WidgetCatalog = WIDGETS,
): LinePlan<WidgetRenderContext, WidgetDataNeed> {
  const framed = width > 0 ? width : STANDARD_TERMINAL_WIDTH;
  // No widget reads a width, so the frame is the only place this one goes.
  return planLines(
    lines,
    ctx,
    frameFor(ctx.config, framed, { separator }),
    hudWidgets(catalog, deferred),
  );
}

/** Every line, composed and joined: one HUD render. */
export function hudLines(
  lines: ReadonlyArray<LineWidgets>,
  ctx: WidgetRenderContext,
  width: number,
  separator: string = " │ ",
  catalog: WidgetCatalog = WIDGETS,
): string {
  return hudPlan(lines, ctx, width, separator, new Set(), catalog).finish(ctx);
}

/** One line, composed. */
export function hudLine(
  line: LineWidgets,
  ctx: WidgetRenderContext,
  width: number,
  separator: string = " │ ",
  catalog: WidgetCatalog = WIDGETS,
): string {
  return hudLines([line], ctx, width, separator, catalog);
}
