import { hyperlink, text } from "../../text/styled";
import { defineWidget } from "../define";
import { forgeUrl, linksEnabled, safeMetaText } from "../shared";

export default defineWidget({
  type: "repo",
  color: "detail",
  options: {
    format: { kind: "string", doc: "`long` prefixes the forge host." },
    hyperlink: {
      kind: "boolean",
      default: false,
      doc: "Wrap the name in an OSC 8 link to `https://<host>/<owner>/<name>` when the host is known.",
    },
  },
  render: (widget, ctx) => {
    const host = safeMetaText(ctx.snapshot.workspace?.repo?.host);
    const owner = safeMetaText(ctx.snapshot.workspace?.repo?.owner);
    const name = safeMetaText(ctx.snapshot.workspace?.repo?.name);
    if (!owner || !name) {
      return [];
    }
    const value =
      widget.format === "long" && host ? `${host}/${owner}/${name}` : `${owner}/${name}`;
    const url = widget.hyperlink === true && linksEnabled(ctx) ? forgeUrl(host, owner, name) : "";
    return [text(url ? hyperlink(value, url, ["https:"]) : value)];
  },
});
