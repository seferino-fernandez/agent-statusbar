/**
 * Helpers shared by more than one widget in the catalog.
 *
 * The bar for living here is two real callers. Everything a single widget uses stays in that
 * widget's file, because locality is the point of the catalog: reading one file should tell you
 * everything about one widget, and a shared module that collects "widget-ish functions" stops
 * being about anything.
 */

import { truncateColumns } from "../text/ansi";
import type { Color } from "../text/color";
import { PERCENTAGE_THRESHOLDS, tier } from "../text/format";
import { sanitizeDisplayText } from "../text/sanitize";
import { text } from "../text/styled";
import type { StyledText, TextStyle } from "../text/styled";
import type { WidgetDescriptor } from "../config/types";
import type { IconSlot } from "../themes/slots";
import type { Theme } from "../themes/types";
import type { WidgetOptionSpec } from "./define";
import type { WidgetCellContext, WidgetRenderContext } from "./types";

export const MAX_ACTIVITY_NAMES_SHOWN = 4;
const ACTIVITY_NAME_MAX_COLUMNS = 64;

/** Shared `marker` option spec for activity widgets (`tools`, `agents`). */
export const MARKER_OPTION: WidgetOptionSpec = {
  kind: "enum",
  members: ["auto", "always", "never"],
  doc: "Whether finished entries carry a done-marker. `auto` shows one only when an entry the widget shows is still running, so the marker distinguishes rather than repeats.",
  message: "Widget key 'marker' must be 'auto', 'always', or 'never'.",
};

function clampPercent(n: number): number {
  if (n < PERCENTAGE_THRESHOLDS.MIN) {
    return PERCENTAGE_THRESHOLDS.MIN;
  }
  if (n > PERCENTAGE_THRESHOLDS.MAX) {
    return PERCENTAGE_THRESHOLDS.MAX;
  }
  return n;
}

/**
 * A progress bar whose fill and colour may be driven by different percentages.
 *
 * The level colour is a state tone: `tone` is the cell's, so a descriptor's own `fg` replaces it.
 */
export function progressBarSpans(
  fillPct: number,
  colorPct: number,
  width: number,
  theme: Theme,
  tone: (color: Color) => TextStyle | undefined,
): StyledText {
  const clampedFill = clampPercent(fillPct);
  const clampedColor = clampPercent(colorPct);
  let filled = Math.round((clampedFill / PERCENTAGE_THRESHOLDS.MAX) * width);
  if (filled < 0) {
    filled = 0;
  }
  if (filled > width) {
    filled = width;
  }
  return [
    text(
      `${"█".repeat(filled)}${"░".repeat(width - filled)}`,
      tone(theme[`progress_${tier(clampedColor)}`]),
    ),
  ];
}

/**
 * Whether finished entries carry a done-marker.
 *
 * Under `auto` the marker appears only when something on the same line is still running, so it
 * distinguishes two states rather than repeating one. `always` restores the marker on every
 * finished entry; `never` drops it outright.
 */
export function showDoneMarker(widget: WidgetDescriptor, hasRunning: boolean): boolean {
  if (widget.marker === "always") {
    return true;
  }
  if (widget.marker === "never") {
    return false;
  }
  return hasRunning;
}

/**
 * Whether this render may emit the opt-in OSC 8 links.
 *
 * Links ride on colour: a colourless line is one the terminal should get as plain text. They are
 * also off when `FORCE_HYPERLINK` reads as the number `0`, or as `false`, `no` or `off`, which
 * Claude Code has taken to mean off since 2.1.314. Its changelog spells the words only in lower
 * case; we also trim them and ignore case, which is safe because they can only ever switch links
 * off. Any other value, `1` included, leaves links as configured rather than forcing them on
 * without colour.
 */
export function linksEnabled(ctx: WidgetRenderContext): boolean {
  if (!ctx.config.color) {
    return false;
  }
  const force = ctx.runtime.env("FORCE_HYPERLINK")?.trim().toLowerCase() ?? "";
  const forcedOff = (force !== "" && Number(force) === 0) || FORCE_HYPERLINK_OFF_WORDS.has(force);
  return !forcedOff;
}

const FORCE_HYPERLINK_OFF_WORDS = new Set(["false", "no", "off"]);

/**
 * The repository's forge page, `https://<host>/<owner>/<name>`, or "" when the parts name none.
 *
 * The parts arrive display-sanitized. `host` must parse as a bare host: one carrying a path,
 * credentials, a query or a fragment is refused rather than trusted to mean what it spells. `owner`
 * keeps its slashes as path separators, because a GitLab subgroup owner is a namespace path
 * (`group/subgroup`). Every segment is percent-encoded on its own, and an empty, `.` or `..`
 * segment is refused, because a browser would collapse it into a different page. A part holding a
 * lone surrogate is refused too: `encodeURIComponent` would throw on it, and a payload must not be
 * able to take the whole line down.
 */
export function forgeUrl(host: string, owner: string, name: string): string {
  if (!host || ![host, owner, name].every((part) => part.isWellFormed())) {
    return "";
  }
  let origin: string;
  try {
    const parsed = new URL(`https://${host}`);
    const bare =
      parsed.pathname === "/" &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash;
    if (!bare) {
      return "";
    }
    origin = parsed.origin;
  } catch {
    return "";
  }
  const segments = [...owner.split("/"), name];
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "";
  }
  return `${origin}/${segments.map(encodeURIComponent).join("/")}`;
}

/** The shared sanitizer in strip mode, keeping the text's surrounding whitespace. */
export function sanitizeWidgetText(value: string): string {
  return sanitizeDisplayText(value, {
    mode: "strip",
    trim: false,
  });
}

export function safeMetaText(value: unknown): string {
  return typeof value === "string" ? sanitizeWidgetText(value).trim() : "";
}

export function safeActivityName(value: string): string | null {
  const sanitized = sanitizeWidgetText(value).trim();
  if (!sanitized) {
    return null;
  }
  return truncateColumns(sanitized, ACTIVITY_NAME_MAX_COLUMNS, "…");
}

export function distinctActivityNames(names: Array<string>): Array<string> {
  const distinct = new Set<string>();
  for (const name of names) {
    const safeName = safeActivityName(name);
    if (safeName) {
      distinct.add(safeName);
    }
  }
  return Array.from(distinct);
}

/**
 * The `Skills (3): a, b, c` shape, shared by the two widgets that render a named activity list.
 *
 * `tone` is a state colour for the whole run (MCP's error colour); absent, the run draws in the
 * widget's declared colour. Names in `errors` are listed first, in their original order, so the
 * {@link MAX_ACTIVITY_NAMES_SHOWN} cap hides an errored name behind `+N more` only when more names
 * have errors than the cap shows; and any error drops the success `✓`, which would otherwise
 * contradict the error tone the caller draws in.
 */
export function renderActivityNames(
  ctx: WidgetCellContext,
  title: string,
  names: Array<string>,
  icon: IconSlot,
  tone?: Color,
  errors: Set<string> = new Set(),
): StyledText {
  const safeNames = distinctActivityNames(names);
  if (safeNames.length === 0) {
    return [];
  }

  // These lists mark status with literal glyph runs (`✓`/`⚠`) rather than a slot, so they ask
  // whether this cell draws glyphs at all; the text forms carry the same states.
  const iconsEnabled = ctx.glyph.on;
  const errored = safeNames.filter((name) => errors.has(name));
  const healthy = safeNames.filter((name) => !errors.has(name));
  const visibleNames = [...errored, ...healthy]
    .slice(0, MAX_ACTIVITY_NAMES_SHOWN)
    .map((name) =>
      errors.has(name)
        ? `${iconsEnabled ? "⚠ " : ""}${name}${iconsEnabled ? "" : " (error)"}`
        : name,
    );
  const hiddenCount = safeNames.length - visibleNames.length;
  if (hiddenCount > 0) {
    visibleNames.push(`+${hiddenCount} more`);
  }

  const prefix = ctx.glyph(icon);
  const success = iconsEnabled && errors.size === 0 ? "✓ " : "";
  const value = `${prefix}${success}${title} (${safeNames.length}): ${visibleNames.join(", ")}`;
  return [text(value, tone === undefined ? undefined : ctx.tone(tone))];
}
