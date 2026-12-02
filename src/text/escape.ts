/**
 * Leaf control-and-bidi escape helpers.
 *
 * Kept separate from `src/text/sanitize.ts` (which imports `src/text/ansi.ts`) so the CLI
 * dispatcher can escape usage/error output without pulling ANSI/Unicode width machinery onto
 * pre-dispatch paths like `--version`. Re-exported from `src/text/sanitize.ts`.
 */

export const CONTROL_AND_BIDI_PATTERN = new RegExp(
  "[" +
    "\\u0000-\\u001F\\u007F-\\u009F" +
    "\\u061C\\u200E\\u200F" +
    "\\u202A-\\u202E\\u2066-\\u206F" +
    "]",
  "g",
);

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
