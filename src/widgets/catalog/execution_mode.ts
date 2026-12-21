import { title } from "../../text/format";
import { text } from "../../text/styled";
import { defineWidget } from "../define";

export function executionModeLabel(raw: string): string {
  switch (raw.toLowerCase().trim()) {
    // Antigravity's `cycle_mode` values, and Claude's `plan` and `acceptEdits`.
    case "plan":
      return "Plan";
    case "accept-edits":
    case "acceptedits":
      return "Accept-Edits";
    // Claude's permission modes, which reach us from the transcript rather than the payload.
    case "bypasspermissions":
      return "Bypass";
    case "auto":
      return "Auto";
    default:
      return title(raw);
  }
}

export default defineWidget({
  type: "execution_mode",
  color: "execution_mode",
  slots: ["execution_mode"],
  icons: ["execution_mode"],
  // Antigravity supplies the mode in the payload; Claude Code does not, so fall back to the
  // transcript only when the payload left it empty rather than scanning on every render.
  needs: (_widget, snapshot) => (snapshot?.executionMode?.trim() ? [] : ["sessionMeta"]),
  render: (_widget, ctx) => {
    // Antigravity sends the mode in the payload as `cycle_mode`; Claude Code sends none at all, so
    // there it comes from the transcript's permission-mode records instead.
    const mode = ctx.snapshot.executionMode || ctx.readings.sessionMeta?.permissionMode;
    if (!mode || mode.trim() === "" || mode.toLowerCase() === "default") {
      return [];
    }
    const modeLabel = executionModeLabel(mode);
    const glyph = ctx.glyph("execution_mode");
    return [text(`${glyph}[${modeLabel}]`)];
  },
});
