import { columns } from "../../text/ansi";
import { hyperlink, text as span } from "../../text/styled";
import { BRANCH_NAME_MAX_COLUMNS } from "../../workspace/gitInfo";
import { defineWidget } from "../define";
import type { WidgetRenderContext } from "../types";
import { forgeUrl, linksEnabled, safeMetaText, sanitizeWidgetText } from "../shared";

/**
 * The branch's page on the forge Claude's `workspace.repo` names, or "" when there is none to link.
 *
 * Only the hosts whose branch-page path is known link: github.com (`/tree/`), gitlab.com and
 * `gitlab.*` hosts (`/-/tree/`), and bitbucket.org (`/src/`). Any other host (a Forgejo, Gitea or
 * GitHub Enterprise one) renders unlinked, because a guessed path is a link that may 404.
 *
 * The branch keeps its slashes as path separators and each segment is percent-encoded on its own,
 * the same rules `forgeUrl` applies to an owner: an empty, `.` or `..` segment, or a lone
 * surrogate, gives no link. A branch the display sanitizer would change gives none either, so the
 * label the link wraps is always the text the unlinked widget shows. A branch at or one column
 * under the column cap gives none, because the reading may be a cut of a longer name and its page
 * would not exist.
 */
function branchUrl(ctx: WidgetRenderContext, branch: string): string {
  const repo = ctx.snapshot.workspace?.repo;
  const host = safeMetaText(repo?.host);
  const base = forgeUrl(host, safeMetaText(repo?.owner), safeMetaText(repo?.name));
  if (!base || !branch.isWellFormed() || sanitizeWidgetText(branch) !== branch) {
    return "";
  }
  // src/workspace/gitInfo.ts's sanitizeBranch cuts the reading at this cap with no ellipsis, between grapheme
  // clusters, so a 2-column cluster at the cut leaves a truncated reading one column short of it.
  if (columns(branch) >= BRANCH_NAME_MAX_COLUMNS - 1) {
    return "";
  }
  const segments = branch.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "";
  }
  const path = segments.map(encodeURIComponent).join("/");
  const forge = host.toLowerCase();
  if (forge === "github.com") {
    return `${base}/tree/${path}`;
  }
  if (forge === "gitlab.com" || forge.startsWith("gitlab.")) {
    return `${base}/-/tree/${path}`;
  }
  if (forge === "bitbucket.org") {
    return `${base}/src/${path}`;
  }
  return "";
}

/**
 * Renders the ahead/behind and changed-file halves of one `git status` reading. They live on `git`
 * rather than on a widget of their own because both halves come from the one reading `git` already
 * collects when `dirty` asks for it, and a stats cell without a branch beside it is a marker with
 * nothing to mark.
 */
function statsText(
  format: "ahead_behind" | "stats" | "both",
  status:
    | {
        ahead?: number;
        behind?: number;
        stats?: { modified?: number; added?: number; deleted?: number };
      }
    | null
    | undefined,
): string {
  const parts: Array<string> = [];
  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  const stats = status?.stats;

  if (format !== "stats" && (ahead > 0 || behind > 0)) {
    parts.push(`↑${ahead} ↓${behind}`);
  }

  if (format !== "ahead_behind" && stats) {
    const statParts: Array<string> = [];
    if (stats.modified) {
      statParts.push(`!${stats.modified}`);
    }
    if (stats.added) {
      statParts.push(`+${stats.added}`);
    }
    if (stats.deleted) {
      statParts.push(`-${stats.deleted}`);
    }
    if (statParts.length > 0) {
      parts.push(statParts.join(" "));
    }
  }

  return parts.join(" ");
}

export default defineWidget({
  type: "git",
  color: "git_branch",
  priority: 70,
  slots: ["git_branch"],
  icons: ["git"],
  options: {
    dirty: {
      kind: "boolean",
      default: true,
      doc: "Append the dirty marker. The working tree is read either way; this only hides it.",
    },
    stats: {
      kind: "enum",
      members: ["off", "ahead_behind", "stats", "both"],
      default: "off",
      doc: "Append the ahead/behind count, the changed-file tally, or both, from the same `git status` reading `dirty` reads. `off` (the default) leaves the widget to just the branch and its marker.",
    },
    hyperlink: {
      kind: "boolean",
      default: false,
      doc: "Wrap the branch in an OSC 8 link to its page on the forge, built from Claude's `workspace.repo`. Only github.com, gitlab.com (and `gitlab.*` hosts) and bitbucket.org link.",
    },
  },
  needs: (widget) => {
    const needs: Array<"gitBranch" | "gitStatus"> = ["gitBranch"];
    const stats = widget.stats ?? "off";
    // The working-tree read is the expensive half, so it is the one need still worth deriving:
    // skip it only when the descriptor has said it will draw neither the marker nor the stats.
    if (stats !== "off" || widget.dirty !== false) {
      needs.push("gitStatus");
    }
    return needs;
  },
  render: (widget, ctx) => {
    const branch = ctx.readings.gitBranch ?? "";
    if (!branch) {
      return [];
    }
    const showDirty = widget.dirty !== false;
    // Dirty state is the collected working-tree status and nothing else: neither provider's
    // payload carries it. No reading yet means clean.
    const dirty = showDirty && (ctx.readings.gitStatus?.isDirty ?? false);
    const dirtySuffix = dirty ? "*" : "";
    const glyph = ctx.glyph("git");
    // Only the branch is the label: the glyph, the marker and the stats stay outside the link.
    const url = widget.hyperlink === true && linksEnabled(ctx) ? branchUrl(ctx, branch) : "";
    const label = url ? hyperlink(branch, url, ["https:"]) : branch;
    let text = `${glyph}${label}${dirtySuffix}`;

    const format = widget.stats;
    if (format && format !== "off") {
      // The stats half reads the same collected reading the marker does.
      const stats = statsText(format as "ahead_behind" | "stats" | "both", ctx.readings.gitStatus);
      if (stats) {
        text = `${text} ${stats}`;
      }
    }

    return [span(text)];
  },
});
