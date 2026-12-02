/**
 * Two-tier emphasis inside a single widget.
 *
 * A widget's output is rarely uniform in importance. `Bash ×14` is a name and a tally;
 * `code-reviewer: Review the diff (<1s)` is an identity, a description, and a duration. Painting
 * all of it one colour makes every character compete for attention, so a dense line reads as a
 * wall. Splitting it into a base tier (the thing you scan for) and a detail tier (the qualifier
 * you read only once the base caught your eye) is what lets a line be dense and still legible.
 *
 * Renderers express that distinction as spans. Which run is which is the renderer's call: it is
 * the only thing that knows what the text means. Whether the split is drawn at all, and in what
 * colour, is the user's: `detail: false` collapses a widget back to one tier, and `detail_fg`
 * recolours the second one. The default is the active theme's `detail`, so each theme can keep
 * qualifiers secondary without making them illegible.
 */

import { paints } from "../text/color";
import type { Color } from "../text/color";
import type { Config, WidgetDescriptor } from "../config/types";
import { descriptorColor } from "../config/colorTokens";
import { join as joinSpan, text as textSpan } from "../text/styled";
import type { DetailSpanner } from "./types";

const PLAIN: DetailSpanner = Object.assign((text: string) => textSpan(text), {
  join: () => joinSpan(),
});

/**
 * The colour this descriptor's detail tier is drawn in, or `undefined` when the tier is collapsed.
 *
 * `detail: false` collapses the widget to a single tier and `detail_fg` recolours the second one.
 * A `detail_fg` that names no colour is the same answer as no colour at all.
 */
function detailColor(widget: WidgetDescriptor, config: Config): Color | undefined {
  if (!config.color || widget.detail === false) {
    return undefined;
  }
  const color = descriptorColor(widget.detail_fg, config) ?? config.theme.detail;
  return paints(color) ? color : undefined;
}

/**
 * The detail tier as a span.
 *
 * The run names its own `fg` and nothing else, so the base style the engine paints under the
 * widget still supplies the background and the attributes, and the serializer emits only the
 * terminal state changes needed to enter and leave the run.
 *
 * Its `join()` is the same tier for the delimiter between two facts: navigation rather than data,
 * so `detail = false` and `detail_fg` reach it exactly as they reach a label or a suffix.
 */
export function detailSpanner(widget: WidgetDescriptor, config: Config): DetailSpanner {
  const color = detailColor(widget, config);
  if (color === undefined) {
    return PLAIN;
  }
  const style = { fg: color };
  return Object.assign((text: string) => textSpan(text, style), { join: () => joinSpan(style) });
}
