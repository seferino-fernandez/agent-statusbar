import { hyperlink, text as span } from "../../text/styled";
import { defineWidget } from "../define";
import { linksEnabled, safeMetaText } from "../shared";

export default defineWidget({
  type: "pr",
  // The branch colour is the badge's own; a review state is a tone over it.
  color: "git_branch",
  options: {
    format: {
      kind: "string",
      doc: "`hyperlink` wraps the number in an OSC 8 link to the PR.",
    },
  },
  render: (widget, ctx) => {
    const pr = ctx.snapshot.pr;
    if (!pr) {
      return [];
    }
    const number = pr.number;
    if (typeof number !== "number" || !Number.isFinite(number)) {
      return [];
    }

    const reviewState = safeMetaText(pr.reviewState);
    // Claude sets `kind: "mr"` for a GitLab merge request and shows it as `!N`, as GitLab does.
    // Only that exact string switches the prefix; absent or anything else is a pull request.
    const text = `${pr.kind === "mr" ? "!" : "#"}${number}${reviewState ? ` ${reviewState}` : ""}`;
    // Only an `https:` URL links. An `http:` one is refused along with the rest, and a `file:` one
    // is a payload naming a path or a remote share, never a PR page.
    const linkedText =
      widget.format === "hyperlink" && linksEnabled(ctx)
        ? hyperlink(text, safeMetaText(pr.url), ["https:"])
        : text;
    const normalizedState = reviewState.toLowerCase().replaceAll("-", "_");
    const stateFg =
      normalizedState === "approved"
        ? ctx.config.palette.success
        : normalizedState === "pending"
          ? ctx.config.palette.warning
          : normalizedState === "changes_requested"
            ? ctx.config.palette.danger
            : normalizedState === "draft"
              ? ctx.config.palette.muted
              : undefined;
    return [span(linkedText, stateFg === undefined ? undefined : ctx.tone(stateFg))];
  },
});
