import { text as span } from "../../text/styled";
import { defineWidget } from "../define";
import { safeMetaText } from "../shared";

export default defineWidget({
  type: "agent_name",
  color: "detail",
  render: (widget, ctx) => {
    const text = safeMetaText(ctx.snapshot.agent?.name);
    return text ? [span(text)] : [];
  },
});
