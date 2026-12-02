import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createDefaultDispatcher } from "../src/commands";
import { CONFIG_SUBCOMMAND_NAMES } from "../src/commands/config";

const SKILL = path.resolve(
  import.meta.dir,
  "..",
  "plugins",
  "antigravity",
  "skills",
  "agent-statusbar",
  "SKILL.md",
);

/** Every backticked `agent-statusbar ...` span in the bundled skill, as the words after `agent-statusbar`. */
function skillInvocations(): Array<Array<string>> {
  const spans = fs.readFileSync(SKILL, "utf8").match(/`agent-statusbar [^`]+`/g) ?? [];
  return spans.map((span) => span.slice("`agent-statusbar ".length, -1).trim().split(/\s+/));
}

test("the bundled skill names only commands and config subcommands the CLI dispatches", async () => {
  // The skill once named `config list`, `config list-presets` and `quota refresh`, none of
  // which the CLI knows, so an agent following it ran commands that failed.
  const invocations = skillInvocations();
  expect(invocations.length).toBeGreaterThan(0);

  const dispatcher = createDefaultDispatcher();
  for (const [command = "", subcommand = ""] of invocations) {
    expect(await dispatcher.resolve(command), `agent-statusbar ${command}`).toBeDefined();
    if (command === "config") {
      expect(CONFIG_SUBCOMMAND_NAMES, `agent-statusbar config ${subcommand}`).toContain(subcommand);
    }
  }
});
