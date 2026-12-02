import { rawRuns, truncateColumns } from "./ansi";
import { CONTROL_AND_BIDI_PATTERN, visibleControlEscapes } from "./escape";

export { visibleControlEscapes };
const CONTROL_AND_BIDI_TEST = new RegExp(CONTROL_AND_BIDI_PATTERN.source);
const SPACE_CONTROL_TEST = /[\x00-\x1f\x7f-\x9f]/;
const SPACE_CONTROL_GLOBAL = /[\x00-\x1f\x7f-\x9f]/g;
const NON_PRINTABLE_ASCII_TEST = /[^\x20-\x7e]/;
const STRIP_TWO_BYTE_ESC_REGEX = /\x1b[@-Z\\-_]/g;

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
 * In `strip` mode, an `ESC [`, `ESC ]`, or control-string introducer (`ESC P`, `ESC X`, `ESC ^`,
 * `ESC _`) that never completes is dropped with everything after it. Incompleteness is decided on
 * the original input with `rawRuns`, as `sanitizeRawText` decides it.
 */
export function sanitizeDisplayText(
  text: string,
  { mode = "strip", trim = true, maxLength }: SanitizeDisplayTextOptions = {},
): string {
  if (mode === "space") {
    if (!SPACE_CONTROL_TEST.test(text)) {
      return text;
    }
    return text.replaceAll(SPACE_CONTROL_GLOBAL, " ");
  }

  // Fast path: text containing no ESC (0x1b), C0/DEL/C1 control, or bidi control needs no ANSI
  // parsing or stripping.
  let output = "";
  if (!CONTROL_AND_BIDI_TEST.test(text)) {
    output = text;
  } else if (!text.includes("\x1b")) {
    output = text.replaceAll(CONTROL_AND_BIDI_PATTERN, "");
  } else {
    for (const run of rawRuns(text).runs) {
      if (!run.sequence) {
        output += run.text
          .replaceAll(STRIP_TWO_BYTE_ESC_REGEX, "")
          .replaceAll(CONTROL_AND_BIDI_PATTERN, "");
      }
    }
  }
  const sanitized = trim ? output.trim() : output;
  if (maxLength === undefined) {
    return sanitized;
  }
  if (sanitized.length <= maxLength && !NON_PRINTABLE_ASCII_TEST.test(sanitized)) {
    return sanitized;
  }
  return truncateColumns(sanitized, maxLength);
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
 * control or bidi character. Every other complete CSI, OSC, or control-string (DCS, SOS, PM, APC)
 * command is removed whole, and so is an OSC 8 with an unclean payload. Between sequences, every
 * control and bidi character is removed, the set `strip` mode removes. That includes an ESC that
 * introduces none of those sequences, so the character after it stays as text. A CSI, OSC, or
 * control-string introducer that never completes is dropped with everything after it, as `rawRuns`
 * stops there. Nothing is trimmed or capped.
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
