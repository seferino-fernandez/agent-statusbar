import { claudeModText } from "./claudeModText" with { type: "macro" };
import type { EmbeddedFile } from "./pluginFiles";

/** The file of the mod that names the binary it runs, relative to the mod's directory. */
const STAGED_BINARY_MODULE = "hooks/staged-binary.ts";

/**
 * The mod's `hooks/staged-binary.ts` for the binary staged at `binaryPath`: the one file `setup`
 * writes rather than copies, so the mod runs exactly the binary `setup` staged beside it.
 */
function stagedBinaryModule(binaryPath: string): string {
  return (
    "// Written by `agent-statusbar setup claude`: the agent-statusbar binary this mod runs.\n" +
    `export const STAGED_BINARY = ${JSON.stringify(binaryPath)};\n`
  );
}

/**
 * The Claude Code mod that draws agent-statusbar's agent-panel row, as it was when the binary was built,
 * for the staged binary at `binaryPath`: each file at its path relative to the mod's directory,
 * `<Claude config dir>/skills/agent-statusbar/`. The mod's tests and the repository's own
 * `staged-binary.ts` stay behind.
 *
 * Only the setup, doctor and uninstall paths load this module, through a dynamic `import()`, so a
 * status-line render carries none of the text.
 */
export function claudeModFiles(binaryPath: string): ReadonlyArray<EmbeddedFile> {
  return Object.freeze([
    { path: ".claude-plugin/plugin.json", text: claudeModText(".claude-plugin/plugin.json") },
    { path: "hooks/hooks.json", text: claudeModText("hooks/hooks.json") },
    { path: "hooks/register.ts", text: claudeModText("hooks/register.ts") },
    { path: STAGED_BINARY_MODULE, text: stagedBinaryModule(binaryPath) },
  ]);
}
