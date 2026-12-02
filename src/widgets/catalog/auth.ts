import { truncateColumns } from "../../text/ansi";
import type { AuthInfo } from "../../providers/auth";
import { text as span } from "../../text/styled";
import { defineWidget } from "../define";
import { safeMetaText } from "../shared";

/** Columns a profile name may take: eight of text and the `…` that marks a cut. */
const AUTH_DISPLAY_NAME_MAX_COLUMNS = 9;

function truncateAuthDisplayName(value: string): string {
  return truncateColumns(value, AUTH_DISPLAY_NAME_MAX_COLUMNS, "…");
}

/** Formats the auth fields without reading Claude Code's local configuration. */
export function formatAuthSegment(info: AuthInfo | null | undefined): string {
  if (!info) {
    return "";
  }

  const plan = safeMetaText(info.plan);
  const tier = safeMetaText(info.tier);
  const method = safeMetaText(info.method);
  const identity =
    safeMetaText(info.displayEmail) ||
    (safeMetaText(info.displayName) ? truncateAuthDisplayName(safeMetaText(info.displayName)) : "");
  const label = [plan, tier].filter(Boolean).join(" ") || method;
  return [label, identity].filter(Boolean).join(" · ");
}

export default defineWidget({
  type: "auth",
  color: "detail",
  // The account comes from the rendering provider's reading, never from a read of its own: a
  // widget that opened Claude's configuration would show Claude's account on every provider.
  needs: ["account"],
  render: (widget, ctx) => {
    const text = formatAuthSegment(ctx.readings.account);
    return text ? [span(text)] : [];
  },
});
