import { visibleControlEscapes } from "../text/sanitize";

/** The authored-text fields every configuration finding shape shares. */
interface FindingText {
  path: string;
  message: string;
}

/**
 * Make one configuration finding, the only way a finding object is built.
 *
 * A finding's path and message interpolate authored strings (a value, a widget type, a key), so
 * each control or bidi code point in them is shown as a visible `\uXXXX` escape here, once, and
 * every consumer (`config validate`, `doctor`) prints safe text without asking. `code`, `severity`,
 * `source` and `scope` are passed through untouched, and the fields keep their order. Making an
 * already-made finding again changes nothing: the visible form holds no unsafe code point.
 */
export function createFinding<T extends FindingText>(fields: T): T {
  return {
    ...fields,
    path: visibleControlEscapes(fields.path),
    message: visibleControlEscapes(fields.message),
  };
}
