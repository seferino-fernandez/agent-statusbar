import path from "node:path";
import { graphemes } from "../../text/ansi";
import { sanitizeDisplayText } from "../../text/sanitize";
import { hyperlink, text as span } from "../../text/styled";
import { defineWidget } from "../define";
import { linksEnabled } from "../shared";

/** How many trailing segments the widget shows when the descriptor does not say. */
const DEFAULT_DEPTH = 1;

/**
 * The trailing `depth` segments of an already-sanitized working directory. The widget and the
 * `{cwd}` template field both spell the directory through here, so the two cannot disagree.
 *
 * The filesystem root has no segments and no basename, so it is spelled as the separator itself
 * rather than as an empty name. An empty `cwd` stays empty: there is no directory to name.
 */
export function cwdSegment(cwd: string, depth: number = DEFAULT_DEPTH): string {
  const parts = cwd.split(/[/\\]/).filter(Boolean);
  if (parts.length === 0) {
    return cwd ? path.sep : "";
  }
  return parts.slice(-depth).join(path.sep) || path.basename(cwd);
}

/**
 * A parent segment as fish's `prompt_pwd` spells it: its first grapheme cluster, or for a
 * dot-directory the dot and the grapheme after it, so `.config` reads `.c` rather than a bare
 * `.` that looks like "this directory". A whole cluster is kept because a lone UTF-16 code unit
 * of an emoji or a ZWJ or flag sequence reaches the terminal as U+FFFD.
 */
function fishSegment(segment: string): string {
  const dot = segment.startsWith(".") ? "." : "";
  const [first] = graphemes(segment.slice(dot.length));
  return dot + (first?.segment ?? "");
}

export default defineWidget({
  type: "cwd",
  color: "cwd",
  priority: 65,
  slots: ["cwd"],
  icons: ["cwd"],
  options: {
    depth: {
      kind: "number",
      integer: true,
      min: 1,
      default: DEFAULT_DEPTH,
      doc: "How many trailing path segments to show.",
    },
    style: {
      kind: "string",
      doc: "`fish` abbreviates every segment but the last.",
    },
    format: {
      kind: "string",
      doc: "`hyperlink` wraps the name in an OSC 8 file:// link.",
    },
    icon: { kind: "boolean", default: true, doc: "Draw the directory glyph." },
  },
  render: (widget, ctx) => {
    const cwd = sanitizeDisplayText(ctx.cwd, { mode: "strip" });
    if (!cwd) {
      return [];
    }
    const depth = typeof widget.depth === "number" ? widget.depth : DEFAULT_DEPTH;
    const parts = cwd.split(/[/\\]/).filter(Boolean);
    let dirName = cwdSegment(cwd, depth);
    if (widget.style === "fish" && parts.length > 1) {
      dirName = parts.map((p, idx) => (idx === parts.length - 1 ? p : fishSegment(p))).join("/");
    }
    const prefix = ctx.glyph("cwd");
    const safePathForUrl = ctx.cwd.isWellFormed() && cwd === ctx.cwd && path.isAbsolute(ctx.cwd);
    const href = safePathForUrl ? Bun.pathToFileURL(path.resolve(ctx.cwd)).href : undefined;
    const linkedDirName =
      widget.format === "hyperlink" && linksEnabled(ctx) && href
        ? hyperlink(dirName, href, ["file:"])
        : dirName;
    const text = prefix + linkedDirName;
    return [span(text)];
  },
});
