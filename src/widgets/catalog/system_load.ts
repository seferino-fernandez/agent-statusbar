import { text } from "../../text/styled";
import { defineWidget } from "../define";

export default defineWidget({
  type: "system_load",
  color: "detail",
  render: (_widget, ctx) => {
    const loads = ctx.runtime.loadAverage();
    const load1 = loads[0] !== undefined ? loads[0].toFixed(2) : "0.00";
    const label = `ld:${load1}`;
    return [text(label)];
  },
});
