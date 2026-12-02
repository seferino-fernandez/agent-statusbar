import { visibleControlEscapes } from "../text/sanitize";

/** A TOML basic string, quoted; `config init`'s starter document and `config show` both use it. */

export function tomlString(value: string): string {
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
  // Every other code point in `visibleControlEscapes`'s set becomes a `\uXXXX` escape: the C0
  // controls and DEL, which TOML forbids unescaped in a basic string, and the C1 and bidi controls,
  // which TOML allows raw but a terminal reads as CSI or as a reordering of the line. An authored
  // string can carry any of them, `\x1b` included, and it must print back as the same string.
  return `"${visibleControlEscapes(escaped)}"`;
}
