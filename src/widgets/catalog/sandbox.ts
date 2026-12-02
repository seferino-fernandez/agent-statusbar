import { text } from "../../text/styled";
import { defineWidget } from "../define";

export default defineWidget({
  type: "sandbox",
  slots: ["sandbox"],
  icons: ["sandbox"],
  render: (_widget, ctx) => {
    const sandbox = ctx.snapshot.sandbox;
    if (!sandbox || !sandbox.enabled) {
      return [];
    }
    // `SB` is unreadable without the padlock in front of it, so a glyphless cell says `[SB]`.
    const glyph = ctx.glyph("sandbox");
    const label = glyph ? `${glyph}SB` : "[SB]";
    return [text(label, ctx.tone(ctx.config.theme.sandbox))];
  },
});
