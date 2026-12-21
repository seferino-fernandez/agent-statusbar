import { text } from "../../text/styled";
import { defineWidget } from "../define";
import { sanitizeWidgetText } from "../shared";

export default defineWidget({
  type: "session_name",
  color: "detail",
  // The payload's own name is enough when it carries one; only a nameless payload pays for a scan.
  needs: (_widget, snapshot) => (snapshot?.sessionName?.trim() ? [] : ["sessionMeta"]),
  render: (widget, ctx) => {
    const payloadName = ctx.snapshot.sessionName;
    const sessionName = sanitizeWidgetText(
      payloadName?.trim() || ctx.readings.sessionMeta?.sessionName?.trim() || "",
    );
    return sessionName ? [text(sessionName)] : [];
  },
});
