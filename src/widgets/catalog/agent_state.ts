import type { Color } from "../../text/color";
import type { Theme } from "../../themes/types";
import { text } from "../../text/styled";
import { defineWidget } from "../define";

function stateColor(label: string, theme: Theme): Color {
  switch (label) {
    case "Idle":
      return theme.state_idle;
    case "Working":
    case "Tool Use":
    case "Init":
    case "Reviewing":
      return theme.state_busy;
    case "Auth":
      return theme.state_auth;
    case "Error":
      return theme.state_error;
    default:
      return theme.state_unknown;
  }
}

export default defineWidget({
  type: "agent_state",
  priority: 85,
  slots: [
    "state_idle",
    "state_busy",
    "state_auth",
    "state_unknown",
    "state_error",
    "state_needs_input",
  ],
  render: (_widget, ctx) => {
    const config = ctx.config;
    /**
     * Attention is a provider-neutral agent state. Either normalized signal means the
     * agent is blocked on the user, so it must outrank a provider's ordinary state label.
     */
    if (
      ctx.snapshot.toolConfirmationPending === true ||
      (ctx.snapshot.pendingInputCount ?? 0) > 0
    ) {
      return [text("Needs input", ctx.tone(config.theme.state_needs_input))];
    }
    const stateLabel = ctx.snapshot.stateLabel ?? "";
    if (!stateLabel) {
      return [];
    }
    return [text(stateLabel, ctx.tone(stateColor(stateLabel, config.theme)))];
  },
});
