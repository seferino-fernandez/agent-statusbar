import path from "node:path";
import { truncateColumns } from "../../text/ansi";
import { hyperlink, text as span } from "../../text/styled";
import { defineWidget } from "../define";
import { linksEnabled, safeMetaText, sanitizeWidgetText } from "../shared";

const MAX_ADDED_DIRS_SHOWN = 5;
const ADDED_DIR_NAME_MAX_COLUMNS = 24;

function basenameOfPath(value: string): string {
  const segments = value.split(/[/\\]/).filter(Boolean);
  return segments.at(-1) ?? value;
}

function truncateAddedDirName(value: string): string {
  return truncateColumns(value, ADDED_DIR_NAME_MAX_COLUMNS, "…");
}

/**
 * The directory's `file://` URL, or "" when it gets no link.
 *
 * Only an absolute path links, as with `cwd`. A path that display sanitization would change links
 * nowhere: stripping its controls would name a different directory, and linking the unstripped
 * one would link a name the HUD refuses to display. Nor does a path holding a lone surrogate:
 * `pathToFileURL` would encode it as U+FFFD, which names a different path. `pathToFileURL` percent-encodes what a URL
 * path cannot hold, such as spaces, `#` and `%`.
 */
function addedDirUrl(dir: string): string {
  if (!path.isAbsolute(dir) || !dir.isWellFormed() || sanitizeWidgetText(dir) !== dir) {
    return "";
  }
  return Bun.pathToFileURL(path.resolve(dir)).href;
}

/**
 * `Added dirs: a, b`, with each shown directory its own link when `link` is set.
 *
 * The title, the `, ` separators and the `+N more` count stay outside every link.
 */
function formatAddedDirs(value: unknown, link: boolean): string {
  if (!Array.isArray(value)) {
    return "";
  }

  const dirs = value
    .filter((dir): dir is string => typeof dir === "string" && dir.length > 0)
    .map((dir) => ({ name: safeMetaText(basenameOfPath(dir)), url: link ? addedDirUrl(dir) : "" }))
    .filter((dir) => dir.name);
  if (dirs.length === 0) {
    return "";
  }

  const visible = dirs.slice(0, MAX_ADDED_DIRS_SHOWN).map((dir) => {
    const name = truncateAddedDirName(dir.name);
    return dir.url ? hyperlink(name, dir.url, ["file:"]) : name;
  });
  const overflow = dirs.length - visible.length;
  if (overflow > 0) {
    visible.push(`+${overflow} more`);
  }
  return `Added dirs: ${visible.join(", ")}`;
}

export default defineWidget({
  type: "added_dirs",
  color: "detail",
  options: {
    hyperlink: {
      kind: "boolean",
      default: false,
      doc: "Wrap each directory name in an OSC 8 file:// link.",
    },
  },
  render: (widget, ctx) => {
    const link = widget.hyperlink === true && linksEnabled(ctx);
    const text = formatAddedDirs(ctx.snapshot.workspace?.addedDirs, link);
    return text ? [span(text)] : [];
  },
});
