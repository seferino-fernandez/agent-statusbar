/**
 * StyledText: the one module that writes ANSI.
 *
 * Styling is applied to spans, never to finished strings, so composing two emphasis tiers emits one
 * state change rather than a redundant pair, and nothing is stripped back off for measurement.
 *
 * A `StyledText` is a flat list of {@link Span}s. A text span carries a `TextStyle` (colour
 * *values*, `Color` in `src/text/color.ts`, never escape codes), so a widget states what it means
 * and this module decides what bytes say it. A colour has no channel: this module is the only code
 * that puts one on the foreground or the background, and the only writer of colour SGR. A `raw`
 * span carries opaque ANSI a user's own `command` or `script` produced under `raw = true`; it is
 * passed through untouched and is the one run measured by stripping.
 *
 * The module sits below both LayoutEngine and the widget catalog and imports neither, which is what
 * keeps `src/statusline/` free of any dependency on `src/widgets/` while both speak one type.
 */

import { columns, truncateToWidth, visibleLen } from "./ansi";
import { NO_COLOR, sameColor } from "./color";
import type { Color } from "./color";
import { sanitizeDisplayText } from "./sanitize";

/**
 * How a span is drawn. `fg` and `bg` are colour values with no channel of their own: which field
 * holds a colour is the whole of which channel it paints.
 */
export interface TextStyle {
  fg?: Color;
  bg?: Color;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

/** Default delimiter drawn between widgets on the same row. */
export const DEFAULT_SEPARATOR = " │ ";

const RESET = "\x1b[0m";

/**
 * One run of a line.
 *
 * `text` is content this module owns and may recolour, remeasure and cut. `raw` is content it may
 * only place: bytes a user's own program wrote, whose escapes are none of the HUD's business.
 *
 * `join` marks where a widget joins two facts inside its cell. The widget never spells the
 * delimiter: the LayoutEngine replaces every join with a text span of its frame's delimiter, in the
 * join's style, before it measures the cell. Until then a join carries {@link DEFAULT_SEPARATOR}
 * as its text, and every function here treats it exactly as a text span, so anything that measures
 * an unresolved join measures the default spelling.
 */
export type Span =
  | { readonly kind: "text"; readonly text: string; readonly style?: TextStyle }
  | { readonly kind: "join"; readonly text: string; readonly style?: TextStyle }
  | { readonly kind: "raw"; readonly text: string };

/** What a widget renders: a flat list of spans, never an escape-coded string. */
export type StyledText = ReadonlyArray<Span>;

export function text(str: string, style?: TextStyle): Span {
  return style === undefined ? { kind: "text", text: str } : { kind: "text", text: str, style };
}

export function raw(str: string): Span {
  return { kind: "raw", text: str };
}

function joinSpan(str: string, style: TextStyle | undefined): Span {
  return style === undefined ? { kind: "join", text: str } : { kind: "join", text: str, style };
}

/** Where a widget joins two facts in its cell. The frame decides how the delimiter is spelled. */
export function join(style?: TextStyle): Span {
  return joinSpan(DEFAULT_SEPARATOR, style);
}

/** A text or join span rebuilt with new text and style, keeping its kind. */
function sameKind(span: Span, str: string, style: TextStyle | undefined): Span {
  return span.kind === "join" ? joinSpan(str, style) : text(str, style);
}

function isStyledText(part: Span | StyledText): part is StyledText {
  return Array.isArray(part);
}

export function concat(...parts: ReadonlyArray<Span | StyledText>): StyledText {
  const out: Array<Span> = [];
  for (const part of parts) {
    if (isStyledText(part)) {
      out.push(...part);
    } else {
      out.push(part);
    }
  }
  return out;
}

/**
 * Schemes a widget may link to: a forge page or a local path, never anything a terminal runs.
 * Each call names the subset its link may use, because a `file:` link is only safe where the HUD
 * built the path itself: a payload's `file://host/share` would send a Windows terminal to that
 * host over SMB.
 */
type LinkScheme = "https:" | "file:";
const MAX_LINK_URL_LENGTH = 2048;
/** OSC 8 carries its URI as bytes 32-126; space is excluded because a URL spells it `%20`. */
const LINK_URL_BYTES = /^[\x21-\x7e]+$/;

/**
 * `label` wrapped in an OSC 8 hyperlink to `url`, or `label` alone when `url` is not a link the HUD
 * emits.
 *
 * `url` links only when it parses, its scheme is one of `schemes`, it is at most 2048 bytes, and
 * is printable ASCII, so ESC, BEL, C1 controls and newlines can never end the sequence early. It
 * is emitted exactly as given, never re-serialized, so a caller's URL reaches the terminal byte for
 * byte.
 * `label` goes through display sanitization, so it cannot close this link or open another.
 *
 * The result is text-span content: `truncateSpans` measures it by its label, and a cut through it
 * strips every sequence rather than leaving a link open.
 */
export function hyperlink(label: string, url: string, schemes: ReadonlyArray<LinkScheme>): string {
  const safeLabel = sanitizeDisplayText(label, { mode: "strip", trim: false });
  if (url.length > MAX_LINK_URL_LENGTH || !LINK_URL_BYTES.test(url)) {
    return safeLabel;
  }
  let scheme: string;
  try {
    scheme = new URL(url).protocol;
  } catch {
    return safeLabel;
  }
  if (!(schemes as ReadonlyArray<string>).includes(scheme)) {
    return safeLabel;
  }
  return `\x1b]8;;${url}\x1b\\${safeLabel}\x1b]8;;\x1b\\`;
}

/** The same span with different text, so a cut or a split keeps what the span was. */
function respan(span: Span, str: string): Span {
  return span.kind === "raw" ? raw(str) : sameKind(span, str, span.style);
}

function isEmptyStyle(style: TextStyle): boolean {
  return (
    style.fg === undefined &&
    style.bg === undefined &&
    style.bold === undefined &&
    style.dim === undefined &&
    style.italic === undefined &&
    style.underline === undefined
  );
}

/** `base` under `style`: every field the span did not set itself. */
function fill(style: TextStyle, base: TextStyle): TextStyle {
  const merged: TextStyle = { ...base };
  if (style.fg !== undefined) {
    merged.fg = style.fg;
  }
  if (style.bg !== undefined) {
    merged.bg = style.bg;
  }
  if (style.bold !== undefined) {
    merged.bold = style.bold;
  }
  if (style.dim !== undefined) {
    merged.dim = style.dim;
  }
  if (style.italic !== undefined) {
    merged.italic = style.italic;
  }
  if (style.underline !== undefined) {
    merged.underline = style.underline;
  }
  return merged;
}

/**
 * Paints `base` under every text span that has not spoken for itself.
 *
 * This is the third level of the styling rule made mechanical: the engine resolves a base
 * from the widget's declared colour and the descriptor, and a span that set a field (a detail run
 * naming its own `fg`, a progress bar naming its own colour) keeps it. Raw spans are untouched
 * because their bytes remain under the user-authored command or script's control.
 */
export function withBase(spans: StyledText, base: TextStyle): StyledText {
  if (isEmptyStyle(base)) {
    return spans;
  }
  return spans.map((span) =>
    span.kind === "raw"
      ? span
      : sameKind(span, span.text, span.style ? fill(span.style, base) : base),
  );
}

/**
 * Display columns the spans occupy.
 *
 * Text spans normally contain no terminal sequences and take the direct column-counting path. An
 * OSC hyperlink may live in a text span, so text containing an escape still takes the stripping
 * path. Raw spans always do because their terminal bytes are opaque.
 */
function spanWidth(span: Span): number {
  return span.kind === "raw" || span.text.includes("\x1b")
    ? visibleLen(span.text)
    : columns(span.text);
}

export function width(spans: StyledText): number {
  let total = 0;
  for (const span of spans) {
    total += spanWidth(span);
  }
  return total;
}

/** `truncateToWidth`'s policy (a safe visible prefix, no ellipsis) for a slice of one span. */
function cutTo(str: string, columns: number): string {
  return columns <= 0 ? "" : truncateToWidth(str, columns);
}

/**
 * The longest prefix of `spans` that fits, cut at a span boundary where it can be.
 *
 * Spans that fit whole are kept whole, so a surviving run keeps its style instead of being flattened
 * to plain text. Only the span straddling the
 * boundary is cut, and it keeps its own style too. A non-positive width returns the input unchanged,
 * matching `truncateToWidth`, because "no budget stated" is not "cut everything".
 *
 * `ellipsis`, when given, says the cut happened. It is counted inside `columns`, as
 * `truncateColumns` counts its own, and is itself cut when it is wider than the budget, so the
 * result never exceeds `columns`. It is a text span in the style of the span the cut fell in, or
 * of the last span kept whole when the cut fell on a boundary, so a cut value ends in its own
 * colour rather than the terminal's. A raw span's style lives in bytes this module may not copy,
 * so after one the ellipsis is plain text. Spans that already fit get no ellipsis.
 */
export function truncateSpans(spans: StyledText, columns: number, ellipsis = ""): StyledText {
  if (columns <= 0 || width(spans) <= columns) {
    return spans;
  }

  const cutEllipsis = cutTo(ellipsis, columns);
  const room = columns - visibleLen(cutEllipsis);
  const out: Array<Span> = [];
  let used = 0;
  for (const span of spans) {
    const spanColumns = spanWidth(span);
    if (used + spanColumns <= room) {
      if (span.text !== "") {
        out.push(span);
      }
      used += spanColumns;
      continue;
    }
    const cut = cutTo(span.text, room - used);
    if (cut !== "") {
      out.push(respan(span, cut));
    }
    const styledFrom = used < room ? span : (out.at(-1) ?? span);
    if (cutEllipsis !== "") {
      out.push(styledFrom.kind === "raw" ? text(cutEllipsis) : text(cutEllipsis, styledFrom.style));
    }
    break;
  }
  return out;
}

/** A style with every field settled, so two styles compare field by field. */
interface Resolved {
  readonly fg: Color;
  readonly bg: Color;
  readonly bold: boolean;
  readonly dim: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
}

/** Null when the style would emit nothing, so "unstyled" and "styled to no effect" are one case. */
function resolve(style: TextStyle | undefined): Resolved | null {
  if (!style) {
    return null;
  }
  const resolved: Resolved = {
    fg: style.fg ?? NO_COLOR,
    bg: style.bg ?? NO_COLOR,
    bold: style.bold === true,
    dim: style.dim === true,
    italic: style.italic === true,
    underline: style.underline === true,
  };
  return resolved.fg.kind !== "none" ||
    resolved.bg.kind !== "none" ||
    resolved.bold ||
    resolved.dim ||
    resolved.italic ||
    resolved.underline
    ? resolved
    : null;
}

function sameStyle(a: Resolved, b: Resolved): boolean {
  return (
    sameColor(a.fg, b.fg) &&
    sameColor(a.bg, b.bg) &&
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline
  );
}

const DEFAULT_RESOLVED: Resolved = {
  fg: NO_COLOR,
  bg: NO_COLOR,
  bold: false,
  dim: false,
  italic: false,
  underline: false,
};

/** The SGR parameters that put a colour on one channel. */
interface Channel {
  /** The standard eight: 30-37 or 40-47. */
  readonly standard: number;
  /** The bright eight: 90-97 or 100-107. */
  readonly bright: number;
  /** The extended-colour introducer, followed by `5;n` or `2;r;g;b`: 38 or 48. */
  readonly extended: number;
  /** The channel back to the terminal's own colour: SGR 39 or 49. */
  readonly reset: string;
}

const FOREGROUND: Channel = { standard: 30, bright: 90, extended: 38, reset: "\x1b[39m" };
const BACKGROUND: Channel = { standard: 40, bright: 100, extended: 48, reset: "\x1b[49m" };

/**
 * The SGR that sets `color` on `channel`, or "" for `none`.
 *
 * The one place a colour becomes bytes. ANSI-16 takes its short code (`34`, `97`, `44`, `107`); a
 * 256-colour index and an RGB triple take the extended form, so `color(4)` stays `38;5;4` and is
 * never folded into `34`.
 */
function colorSequence(color: Color, channel: Channel): string {
  switch (color.kind) {
    case "none":
      return "";
    case "ansi16":
      return color.index < 8
        ? `\x1b[${channel.standard + color.index}m`
        : `\x1b[${channel.bright + color.index - 8}m`;
    case "ansi256":
      return `\x1b[${channel.extended};5;${color.index}m`;
    case "rgb":
      return `\x1b[${channel.extended};2;${color.r};${color.g};${color.b}m`;
  }
}

/** The SGR that moves one channel from `current` to `next`: nothing, the new colour, or default. */
function colorChange(current: Color, next: Color, channel: Channel): string {
  if (sameColor(current, next)) {
    return "";
  }
  return next.kind === "none" ? channel.reset : colorSequence(next, channel);
}

/** Attributes first, then colours, preserving the established terminal-byte order. */
function openSequence(style: Resolved): string {
  let out = "";
  if (style.bold) {
    out += "\x1b[1m";
  }
  if (style.dim) {
    out += "\x1b[2m";
  }
  if (style.italic) {
    out += "\x1b[3m";
  }
  if (style.underline) {
    out += "\x1b[4m";
  }
  out += colorSequence(style.fg, FOREGROUND);
  out += colorSequence(style.bg, BACKGROUND);
  return out;
}

/**
 * What it costs to get from `current` to `next`.
 *
 * SGR's disable and default-channel codes let every transition name only the fields that changed.
 * The common case, a detail run changing nothing but the foreground, is therefore one colour
 * code rather than an open/reset/re-open sequence.
 */
function deltaSequence(current: Resolved, next: Resolved): string {
  let out = "";

  // Bold and dim share SGR 22 as their off switch. When only one is withdrawn, clear both and
  // restore the survivor; this is still smaller and more precise than resetting the whole style.
  if ((current.bold && !next.bold) || (current.dim && !next.dim)) {
    out += "\x1b[22m";
    if (next.bold) {
      out += "\x1b[1m";
    }
    if (next.dim) {
      out += "\x1b[2m";
    }
  } else {
    if (next.bold && !current.bold) {
      out += "\x1b[1m";
    }
    if (next.dim && !current.dim) {
      out += "\x1b[2m";
    }
  }
  if (current.italic !== next.italic) {
    out += next.italic ? "\x1b[3m" : "\x1b[23m";
  }
  if (current.underline !== next.underline) {
    out += next.underline ? "\x1b[4m" : "\x1b[24m";
  }
  out += colorChange(current.fg, next.fg, FOREGROUND);
  out += colorChange(current.bg, next.bg, BACKGROUND);
  return out;
}

/**
 * Spans to bytes: a minimal SGR state machine.
 *
 * It holds what is currently open and emits only on change, so adjacent spans in one style share
 * one open. A final reset is emitted only when the line ends with non-default or unknown terminal
 * state. A span with no text emits nothing at all, which is what makes an empty run (an open with
 * no characters before its reset) unrepresentable rather than merely unlikely.
 *
 * `enabled` is the frame's colour flag, not the widget's business: with colour off every style is
 * ignored and the same spans print as plain text. A raw span is emitted verbatim in both modes,
 * because those bytes are the user's own program's output under `raw = true` and dropping them
 * would be this module editing something it does not own. It does mean the terminal's state is
 * unknown afterwards, so the next span starts from a reset rather than inheriting whatever the raw
 * run left behind.
 */
export function serialize(spans: StyledText, enabled: boolean): string {
  let out = "";
  let current = DEFAULT_RESOLVED;
  let tainted = false;

  for (const span of spans) {
    if (span.text === "") {
      continue;
    }

    if (tainted) {
      // A user's `raw = true` command may leave its colours open. Reset before any compositor-owned
      // content so that output cannot recolour a separator or the following widget.
      out += RESET;
      current = DEFAULT_RESOLVED;
      tainted = false;
    }

    if (span.kind === "raw") {
      if (!sameStyle(current, DEFAULT_RESOLVED)) {
        out += RESET;
        current = DEFAULT_RESOLVED;
      }
      out += span.text;
      // ANSI-free raw text cannot have changed terminal state, and a raw run ending in reset has
      // already performed the reset the next styled run requires.
      tainted = span.text.includes("\x1b") && !span.text.endsWith(RESET);
      continue;
    }

    const target = enabled ? (resolve(span.style) ?? DEFAULT_RESOLVED) : DEFAULT_RESOLVED;

    if (sameStyle(current, DEFAULT_RESOLVED)) {
      out += openSequence(target);
    } else if (!sameStyle(current, target)) {
      out += deltaSequence(current, target);
    }
    current = target;
    out += span.text;
  }

  return tainted || !sameStyle(current, DEFAULT_RESOLVED) ? `${out}${RESET}` : out;
}

/**
 * Keep a serialized line's leading whitespace through the host's per-line trim.
 *
 * Claude Code trims every status-line row before drawing it, so a row whose first
 * run is empty (a leading spacer, or a first widget lost to degradation) would lose the padding
 * that right-aligns its content. A reset is not whitespace and occupies no column: put first, it
 * survives the trim and the gap after it keeps its columns. It is not a colour either, so it is
 * emitted whether or not colour is enabled. A line of whitespace alone is returned as it is, so the
 * host's blank-line drop still removes it rather than keeping an invisible row.
 */
export function protectLeadingWhitespace(line: string): string {
  return /^\s/.test(line) && /\S/.test(line) ? `${RESET}${line}` : line;
}
