import { text } from "../../text/styled";
import { defineWidget } from "../define";

export default defineWidget({
  type: "host_info",
  color: "detail",
  icons: ["host"],
  options: { icon: { kind: "boolean", default: true, doc: "Draw the host glyph." } },
  render: (_widget, ctx) => {
    const hostname = ctx.runtime.hostname().split(".")[0] || "localhost";
    return [text(`${ctx.glyph("host")}${hostname}`)];
  },
});
