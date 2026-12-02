import { text } from "../../text/styled";
import { defineWidget } from "../define";

export default defineWidget({
  type: "tool_confirmation",
  color: "tool_confirm",
  slots: ["tool_confirm"],
  icons: ["confirm"],
  render: (_widget, ctx) => {
    if (!ctx.snapshot.toolConfirmationPending) {
      return [];
    }
    // `Confirm` is unreadable as a bare word on the line, so a glyphless cell says `[CONFIRM]`.
    const glyph = ctx.glyph("confirm");
    return [text(glyph ? `${glyph}Confirm` : "[CONFIRM]")];
  },
});
