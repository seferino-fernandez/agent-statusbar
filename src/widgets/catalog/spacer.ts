import type { StyledText } from "../../text/styled";
import { defineWidget } from "../define";

/**
 * The one widget that renders nothing on purpose.
 *
 * A spacer is a layout instruction, not content: the compositor reads its presence to split a
 * row into runs and pushes the runs apart. Its empty output is what keeps that instruction from
 * also being a character on the line.
 *
 * Exported apart from the definition, and taking no context at all, so the native task row shares
 * this statement rather than restating it.
 */
export function renderSpacer(): StyledText {
  return [];
}

export default defineWidget({
  type: "spacer",
  render: renderSpacer,
});
