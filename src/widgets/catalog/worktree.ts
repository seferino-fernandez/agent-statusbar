import { text as span } from "../../text/styled";
import { defineWidget } from "../define";
import { safeMetaText } from "../shared";

export default defineWidget({
  type: "worktree",
  color: "git_branch",
  options: {
    format: {
      kind: "string",
      doc: "`long` appends the branch the worktree was cut from.",
    },
  },
  render: (widget, ctx) => {
    const worktree = ctx.snapshot.worktree;
    const name =
      safeMetaText(worktree?.name) ||
      safeMetaText(worktree?.branch) ||
      safeMetaText(ctx.snapshot.workspace?.gitWorktree);
    if (!name) {
      return [];
    }

    const originalBranch = safeMetaText(worktree?.originalBranch);
    const text = widget.format === "long" && originalBranch ? `${name} ← ${originalBranch}` : name;
    return [span(text)];
  },
});
