import type { Config, WidgetDescriptor } from "../../config/types";
import { sanitizeDisplayText } from "../../text/sanitize";
import { DEFAULT_SEPARATOR, text } from "../../text/styled";
import type { StyledText } from "../../text/styled";
import { defineWidget } from "../define";

/**
 * Draws the glyph run that stands between two widgets.
 *
 * Exported apart from the definition, and typed against the one member it reads rather than a whole
 * `WidgetRenderContext`, so the native task row can draw its separators with this exact rule
 * instead of a second copy of it. A parameter type this loose is still assignable to
 * `WidgetRenderer`, so the catalog entry below uses it as it is.
 *
 * The run is authored text whatever its source, so it goes through `sanitizeDisplayText` like the
 * `text` widget's template: an escape sequence or a bidi override in it would otherwise reach the
 * terminal as bytes. `trim: false` keeps the padding that makes `" │ "` a separator.
 */
export function renderSeparator(
  widget: WidgetDescriptor,
  ctx: { readonly config: Config },
): StyledText {
  const config = ctx.config;
  const sep =
    typeof widget.text === "string" ? widget.text : (config.separator ?? DEFAULT_SEPARATOR);
  return [text(sanitizeDisplayText(sep, { mode: "strip", trim: false }))];
}

export default defineWidget({
  type: "separator",
  options: {
    text: { kind: "string", doc: "The glyph run to draw. Defaults to the layout's separator." },
  },
  render: renderSeparator,
});
