import { ConfigEngine } from "../config/engine";
import { parsedStdinDocument, readBoundedStdinSafe } from "../platform/boundedStdin";
import { PROVIDER_DEFAULT_PRESETS } from "../providers/defaults";
import { renderAgentPanelRows } from "../statusline/agentPanel";
import { parseArguments, reportArgumentError } from "./args";
import { rendered, report, writers } from "./report";
import type { CliCommand, CommandContext } from "./types";

const agentPanelUsage = "agent-panel [claude]";

// A generous wire bound, not one derived from the parser's caps: the batch carries a field agent-statusbar
// never reads (`tokenSamples`) and strings longer than `safeText` keeps, so the bound must not refuse
// a batch the parser would draw.
const AGENT_PANEL_STDIN_MAX_BYTES = 1_048_576;
const AGENT_PANEL_STDIN_TIMEOUT_MS = 1000;

export class AgentPanelCommand implements CliCommand {
  readonly description = "Emit Claude's native agent-panel row overrides as NDJSON";
  readonly usage = agentPanelUsage;

  async execute(ctx: CommandContext): Promise<number> {
    if (ctx.args.length > 0 && !(ctx.args.length === 1 && ctx.args[0] === "claude")) {
      const parse = parseArguments(ctx.args, {
        command: "agent-panel",
        maxPositionals: 1,
        positionalValues: ["claude"],
      });
      if (!parse.ok) {
        return reportArgumentError(ctx, parse.error, agentPanelUsage);
      }
    }
    const bounded = await readBoundedStdinSafe(
      ctx.runtime,
      ctx.stdin,
      AGENT_PANEL_STDIN_MAX_BYTES,
      AGENT_PANEL_STDIN_TIMEOUT_MS,
    );
    // Fail open by printing nothing, so Claude keeps its native rows.
    if (!bounded.ok) {
      return 0;
    }
    const resolution = await new ConfigEngine(ctx.runtime, PROVIDER_DEFAULT_PRESETS).resolve(
      "claude",
    );
    const output = renderAgentPanelRows(
      bounded.input,
      resolution.config,
      ctx.runtime.now(),
      parsedStdinDocument(bounded),
    );
    // HUD rows: the agent panel's NDJSON overrides.
    if (output) {
      writers(ctx).out(report`${rendered(output)}\n`);
    }
    return 0;
  }
}
