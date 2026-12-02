/**
 * Raw text of the Claude Code mod files in `plugins/claude/`, inlined at build time via Bun's
 * `with { type: "text" }` import attribute.
 *
 * Kept in a `.js` module with a sibling `.d.ts` declaration so TypeScript never follows the
 * `register.ts` import and tries to typecheck it against Claude Code's own engine types, while
 * avoiding `with { type: "macro" }` (which Bun's AOT compiler rejects with `TS100053`).
 */

import pluginJsonText from "../../plugins/claude/.claude-plugin/plugin.json" with { type: "text" };
import hooksJsonText from "../../plugins/claude/hooks/hooks.json" with { type: "text" };
// oxlint-disable-next-line import/default -- Bun's `type: "text"` import supplies the file text as the default export
import registerTsText from "../../plugins/claude/hooks/register.ts" with { type: "text" };

export const pluginJson = pluginJsonText;
export const hooksJson = hooksJsonText;
export const registerTs = registerTsText;
