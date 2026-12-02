import { text as span } from "../../text/styled";
import { defineWidget } from "../define";
import { safeMetaText } from "../shared";

export default defineWidget({
  type: "version",
  color: "detail",
  render: (widget, ctx) => {
    const text = safeMetaText(ctx.snapshot.version);
    return text ? [span(text)] : [];
  },
});
