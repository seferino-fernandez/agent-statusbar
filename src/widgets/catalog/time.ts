import { text as span } from "../../text/styled";
import { defineWidget } from "../define";

export default defineWidget({
  type: "time",
  color: "detail",
  priority: 40,
  render: (widget, ctx) => {
    const now = ctx.now;
    const hours = String(now.getHours()).padStart(2, "0");
    const minutes = String(now.getMinutes()).padStart(2, "0");
    const text = `${hours}:${minutes}`;
    return [span(text)];
  },
});
