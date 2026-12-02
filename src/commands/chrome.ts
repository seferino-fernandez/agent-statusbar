import { defaultColorEnabled } from "../config/cascade";
import type { PlatformRuntime } from "../platform/platformRuntime";
import type { TextStyle } from "../text/styled";
import { painted } from "./report";
import type { Report } from "./report";

/**
 * Writes one fragment of command chrome (a heading, a tag, a swatch) in its style, its text
 * escaped first, as a `Report` to interpolate into `report`.
 */
export type ChromePaint = (str: string, style: TextStyle) => Report;

/**
 * The painter for chrome whose colour is `enabled`, so headings, tags and swatches reach the
 * terminal through the one ANSI serializer. `legend` keys it on each scope's resolved
 * `color`, the setting the HUD draws that agent with.
 *
 * Paint one fragment per call. A lone span serializes as its open sequence, the text, then a full
 * reset: that is a fragment's byte contract. Spans serialized together share a state machine
 * instead: a plain span after a coloured one closes it with a default-colour code rather than a
 * reset, which would change chrome bytes that tests and the preview golden pin.
 */
export function chromePainterFor(enabled: boolean): ChromePaint {
  return (str, style) => painted(str, style, enabled);
}

/**
 * The painter for chrome that follows the same `NO_COLOR` decision as the HUD's default colour
 * (`defaultColorEnabled`): every command's chrome except `legend`'s, which follows each scope's
 * resolved `color` through {@link chromePainterFor}.
 */
export function chromePainter(runtime: PlatformRuntime): ChromePaint {
  return chromePainterFor(defaultColorEnabled(runtime));
}
