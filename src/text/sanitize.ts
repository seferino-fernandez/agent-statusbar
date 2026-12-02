import { rawRuns, truncateColumns } from "./ansi";

const CONTROL_AND_BIDI_PATTERN = new RegExp(
  "[" +
    "\\u0000-\\u001F\\u007F-\\u009F" +
    "\\u061C\\u200E\\u200F" +
    "\\u202A-\\u202E\\u2066-\\u206F" +
    "]",
  "g",
);

interface SanitizeDisplayTextOptions {
  mode?: "strip" | "space";
  trim?: boolean;
  /** `strip` mode's cap in terminal columns, cut between grapheme clusters with no ellipsis. */
  maxLength?: number;
}

/**
 * Sanitize untrusted text before it is shown in the terminal.
 *
 * `strip` removes terminal control sequences and bidi controls for short display fields, and
 * trims unless `trim: false`. `maxLength` caps the cleaned text at that many terminal columns,
 * never splitting a grapheme cluster. `space` replaces C0, DEL, and C1 code points with spaces
 * without parsing ANSI sequences, trimming, or capping, so transcript text preserves its width and
 * offsets.
 *
 * In `strip` mode, an `ESC [` or `ESC ]` that never completes is dropped with everything after it.
 * Incompleteness is decided on the original input with `rawRuns`, as `sanitizeRawText` decides it.
 */
export function sanitizeDisplayText(
  text: string,
  { mode = "strip", trim = true, maxLength }: SanitizeDisplayTextOptions = {},
): string {
  if (mode === "space") {
    let output = "";
    for (const char of text) {
      const code = char.codePointAt(0) ?? 0;
      if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
        output += " ";
        continue;
      }
      output += char;
    }
    return output;
  }

  const { runs, complete } = rawRuns(text);
  const kept = complete ? text : runs.map((run) => run.text).join("");
  const output = kept
    .replaceAll(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replaceAll(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replaceAll(/\x1b[@-Z\\-_]/g, "")
    .replaceAll(CONTROL_AND_BIDI_PATTERN, "");
  const sanitized = trim ? output.trim() : output;
  return maxLength === undefined ? sanitized : truncateColumns(sanitized, maxLength);
}

/** A CSI command that only sets colour or style: SGR, with no private marker or intermediate byte. */
const SGR_SEQUENCE = /^\x1b\[[0-9;:]*m$/;
const OSC8_INTRODUCER = "\x1b]8;";

/** Whether the complete OSC `sequence` is an OSC 8 hyperlink with no control or bidi character. */
function isCleanHyperlink(sequence: string): boolean {
  if (!sequence.startsWith(OSC8_INTRODUCER)) {
    return false;
  }
  const terminator = sequence.endsWith("\x07") ? 1 : 2;
  const payload = sequence.slice(OSC8_INTRODUCER.length, sequence.length - terminator);
  return payload.search(CONTROL_AND_BIDI_PATTERN) === -1;
}

/**
 * Clean the output of a `raw = true` command or script widget down to colour and hyperlinks.
 *
 * Splits `text` with `rawRuns` (`src/text/ansi.ts`) and keeps only two kinds of sequence: SGR
 * (`ESC [`, parameters from `0-9 ; :`, then `m`) and an OSC 8 hyperlink whose payload holds no
 * control or bidi character. Every other complete CSI or OSC command is removed whole, and so is an
 * OSC 8 with an unclean payload. Between sequences, every control and bidi character is removed,
 * the set `strip` mode removes. That includes an ESC that introduces neither CSI nor OSC, so the
 * character after it stays as text. An `ESC [` or `ESC ]` that never completes is dropped
 * with everything after it, as `rawRuns` stops there. Nothing is trimmed or capped.
 */
export function sanitizeRawText(text: string): string {
  let output = "";
  for (const run of rawRuns(text).runs) {
    if (!run.sequence) {
      output += run.text.replaceAll(CONTROL_AND_BIDI_PATTERN, "");
    } else if (SGR_SEQUENCE.test(run.text) || isCleanHyperlink(run.text)) {
      output += run.text;
    }
  }
  return output;
}

/**
 * Make every control and bidi code point in untrusted text visible as a `\uXXXX` escape.
 *
 * The character set is the one `strip` mode removes, but nothing is removed or parsed: an ANSI
 * sequence keeps its printable bytes, and each unsafe code point becomes the TOML-style escape of
 * itself (lowercase hex, four digits), so `"\x1b]0;t\x07"` reads `\u001b]0;t\u0007`. The reader
 * sees what the text holds rather than a cleaned look-alike. Text with no unsafe code point is
 * returned unchanged.
 */
export function visibleControlEscapes(text: string): string {
  return text.replaceAll(
    CONTROL_AND_BIDI_PATTERN,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
