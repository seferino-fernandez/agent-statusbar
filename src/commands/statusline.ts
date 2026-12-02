import { parsedStdinDocument, readBoundedStdinSafe } from "../platform/boundedStdin";
import { ProviderRegistry } from "../providers/registry";
import type { AgentType } from "../providers/types";
import { rendered, report, writers } from "./report";
import type { CliCommand, CommandContext } from "./types";

// This host-facing protocol is intentionally narrower than preview and subagent input.
const STATUSLINE_STDIN_MAX_BYTES = 64 * 1024;
const STATUSLINE_STDIN_TIMEOUT_MS = 250;

export class StatuslineCommand implements CliCommand {
  readonly description = "Render the HUD from the status-line payload on stdin";
  readonly usage = "statusline [claude|antigravity]";

  async execute(ctx: CommandContext): Promise<number> {
    const { out } = writers(ctx);
    const agent = knownAgent(ctx.args[0]);
    const bounded = await readBoundedStdinSafe(
      ctx.runtime,
      ctx.stdin,
      STATUSLINE_STDIN_MAX_BYTES,
      STATUSLINE_STDIN_TIMEOUT_MS,
    );
    if (!bounded.ok) {
      out(report`agent-statusbar\n`);
      return 0;
    }
    const output = await new ProviderRegistry({ runtime: ctx.runtime }).render({
      input: bounded.input,
      parsedInput: parsedStdinDocument(bounded),
      agent,
    });

    // A HUD row.
    out(report`${rendered(output)}\n`);
    return 0;
  }
}

function knownAgent(value: string | undefined): AgentType | undefined {
  return value === "antigravity" || value === "claude" ? value : undefined;
}
