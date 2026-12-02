import { text as span } from "../../text/styled";
import { defineWidget } from "../define";
import { safeMetaText } from "../shared";

export default defineWidget({
  type: "output_style",
  color: "detail",
  render: (widget, ctx) => {
    const text = safeMetaText(ctx.snapshot.outputStyle?.name);
    return text && text !== "default" ? [span(text)] : [];
  },
});
