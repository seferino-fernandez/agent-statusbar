// TypeScript types a `.json` import by its extension, not its `type: "text"` attribute, so it calls
// this string a parsed object; the cast below undoes that.
import pluginJson from "../../plugins/antigravity/plugin.json" with { type: "text" };
import skillMarkdown from "../../plugins/antigravity/skills/agent-statusbar/SKILL.md" with { type: "text" };
import { stagedCommand } from "./staging";

/** One file compiled into the binary, at its path relative to the directory it is staged into. */
export interface EmbeddedFile {
  readonly path: string;
  readonly text: string;
}

/** A backticked span that runs agent-statusbar by name, its command and arguments captured. */
const COMMAND_SPAN = /`agent-statusbar ([^`]+)`/g;

/**
 * The bundled skill with each command span running the staged binary at `binaryPath`, quoted as
 * the settings entry quotes it, so an agent runs it whether or not `agent-statusbar` is on `PATH`.
 */
function skillFor(binaryPath: string): string {
  const binary = stagedCommand(binaryPath);
  return skillMarkdown.replaceAll(
    COMMAND_SPAN,
    (_span, command: string) => `\`${binary} ${command}\``,
  );
}

/**
 * The repository's `plugin.json` and bundled skill, for the staged binary at `binaryPath`. The
 * skill's command spans name the staged binary at `binaryPath`; everything else is as it was when
 * the binary was built. `setup antigravity` stages them into Antigravity's plugin directory,
 * `doctor` compares them with what is staged there, and `doctor --fix` restages them.
 *
 * Only setup, doctor and uninstall load this module, each through a dynamic `import()`, so neither
 * the entry graph nor a status-line render carries the text.
 */
export function pluginFiles(binaryPath: string): ReadonlyArray<EmbeddedFile> {
  return Object.freeze([
    { path: "plugin.json", text: pluginJson as unknown as string },
    { path: "skills/agent-statusbar/SKILL.md", text: skillFor(binaryPath) },
  ]);
}
