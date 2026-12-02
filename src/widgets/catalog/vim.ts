import { sanitizeDisplayText } from "../../text/sanitize";
import { text } from "../../text/styled";
import { defineWidget } from "../define";

/**
 * The agent's Vim mode, on both providers.
 *
 * A custom status line replaces Antigravity's built-in Vim badge, and `setup claude` hides Claude's
 * native indicator when the layout draws this widget at every width, so on either provider this is
 * the only place the mode shows.
 *
 * Priority 95 ranks it above context (90), cwd and usage, and below only the model (100), so it is
 * among the last facts degradation drops on a narrow or crowded row. It renders only while Vim
 * mode is on, so it costs everyone else nothing; for a Vim user the mode is the fact they act on
 * with every keystroke, and with Claude's native indicator hidden there is no other place to see it.
 */
export default defineWidget({
  type: "vim",
  color: "execution_mode",
  priority: 95,
  render: (_widget, ctx) => {
    const mode = ctx.snapshot.vim?.mode;
    if (!mode) {
      return [];
    }
    return [text(`VIM: ${sanitizeDisplayText(mode, { mode: "strip" })}`)];
  },
});
