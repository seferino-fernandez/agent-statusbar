import { text } from "../../text/styled";
import { defineWidget } from "../define";

// Reads the transcript unconditionally: being in the grid is the whole request, and a need that
// a flag could withhold would let a preset render a blank row at its defaults.
export default defineWidget({
  type: "compactions",
  color: "detail",
  priority: 55,
  needs: ["session"],
  render: (widget, ctx) => {
    const compactions = ctx.readings.session?.compactions;
    return compactions === undefined || compactions <= 0
      ? []
      : [text(`Compactions: ${compactions}`)];
  },
});
