import { text } from "../../text/styled";
import { defineWidget } from "../define";

// Reads the transcript unconditionally: being in the grid is the whole request, and a need that
// a flag could withhold would let a preset render a blank row at its defaults.
export default defineWidget({
  type: "token_speed",
  color: "detail",
  priority: 55,
  needs: ["sessionMeta"],
  render: (widget, ctx) => {
    const outputTokensPerSec = ctx.readings.sessionMeta?.outputTokensPerSec;
    return outputTokensPerSec === undefined ? [] : [text(`${outputTokensPerSec.toFixed(1)} tok/s`)];
  },
});
