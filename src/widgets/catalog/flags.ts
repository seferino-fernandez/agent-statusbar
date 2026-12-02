import { text } from "../../text/styled";
import { defineWidget } from "../define";

export default defineWidget({
  type: "flags",
  color: "execution_mode",
  render: (_widget, ctx) => {
    const payload = ctx.snapshot;
    const flags: Array<string> = [];
    if (payload.fastMode) {
      flags.push("FAST");
    }
    if (payload.thinking?.enabled) {
      flags.push("THINKING");
    }
    if (payload.exceeds200kTokens === true) {
      flags.push("200K+");
    }
    // Each flag is its own fact, joined by the frame's delimiter in the detail tier; no brackets.
    const detail = ctx.detail;
    return flags.flatMap((flag, index) =>
      index === 0 ? [text(flag)] : [detail.join(), text(flag)],
    );
  },
});
