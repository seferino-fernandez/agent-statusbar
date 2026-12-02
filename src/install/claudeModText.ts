import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The text of one file of the Claude Code mod in `plugins/claude/`, at its path relative to the mod's
 * directory. `claudeModFiles` imports this `with { type: "macro" }`, so Bun reads the file while it
 * transpiles that module and inlines the text as a string: TypeScript never sees the mod's files,
 * which only Claude Code's own types check.
 */
export function claudeModText(file: string): string {
  return readFileSync(path.join(import.meta.dir, "..", "..", "plugins", "claude", file), "utf8");
}
