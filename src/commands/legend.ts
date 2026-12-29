import { paints } from "../text/color";
import type { Color } from "../text/color";
import { ConfigEngine } from "../config/engine";
import type { Theme } from "../config/types";
import { tier } from "../text/format";
import { PROVIDER_DEFAULT_PRESETS } from "../providers/defaults";
import { configFallbackMarker } from "../providers/registry";
import type { AgentType } from "../providers/types";
import type { StyledText, TextStyle } from "../text/styled";
import { ICON_SLOT_NAMES, THEME_SLOT_NAMES } from "../themes/slots";
import { AGENT_LABELS, selectAgents } from "./agentSelection";
import { parseArguments, reportArgumentError } from "./args";
import { chromePainterFor } from "./chrome";
import { joinReports, report, writers } from "./report";
import type { ReportWriters } from "./report";
import type { CliCommand, CommandContext } from "./types";

/** What one agent's scope resolved to, as far as the legend draws it. */
interface LegendScope {
  readonly agent: AgentType;
  readonly theme: Theme;
  /** Whether the HUD draws this scope in colour: its resolved `color` setting. */
  readonly color: boolean;
  /** The config-ignored marker when the authored config was rejected, as the HUD draws it. */
  readonly marker: StyledText | undefined;
}

export class LegendCommand implements CliCommand {
  readonly description = "Display the statusline visual legend and indicator guide";
  readonly usage = "legend [--agent=claude|antigravity|both]";

  async execute(ctx: CommandContext): Promise<number> {
    const { out, err } = writers(ctx);
    const parse = parseArguments(ctx.args, { command: "legend", valueFlags: ["--agent"] });
    if (!parse.ok) {
      return reportArgumentError(ctx, parse.error, this.usage);
    }
    const selection = selectAgents(parse.parsed);
    if ("error" in selection) {
      err(report`${selection.error}\n`);
      return 1;
    }

    // The same resolution `preview` and the HUD run for each agent: the authored config's scope
    // for that agent, or the agent's default preset when there is no config or it was rejected.
    const engine = new ConfigEngine(ctx.runtime, PROVIDER_DEFAULT_PRESETS);
    const scopes: Array<LegendScope> = [];
    for (const agent of selection.agents) {
      const { config, usedFallback } = await engine.resolve(agent);
      scopes.push({
        agent,
        theme: config.theme,
        color: config.color,
        marker: usedFallback ? configFallbackMarker(config) : undefined,
      });
    }

    out(report`\n📖 agent-statusbar Visual Statusline Legend\n`);
    out(report`=====================================\n\n`);

    // Agents whose scopes draw alike share one legend; otherwise each gets its own, labelled.
    const [first] = scopes;
    if (first && scopes.every((scope) => drawsAlike(scope, first))) {
      writeLegend(out, first);
      return 0;
    }
    for (const scope of scopes) {
      const label = `--- ${AGENT_LABELS[scope.agent]} ---`;
      out(report`${chromePainterFor(scope.color)(label, fg(scope.theme.muted))}\n\n`);
      writeLegend(out, scope);
    }
    return 0;
  }
}

/**
 * Whether two scopes would print the same legend: the `color` setting, every colour slot, every
 * glyph, the marker.
 */
function drawsAlike(a: LegendScope, b: LegendScope): boolean {
  return (
    a.color === b.color &&
    (a.marker === undefined) === (b.marker === undefined) &&
    THEME_SLOT_NAMES.every((slot) => Bun.deepEquals(a.theme[slot], b.theme[slot])) &&
    ICON_SLOT_NAMES.every((slot) => a.theme.icons[slot] === b.theme.icons[slot])
  );
}

/** A foreground style, or none for a slot that does not paint, as the HUD's own cells do. */
function fg(color: Color): TextStyle {
  return paints(color) ? { fg: color } : {};
}

/**
 * One legend, every swatch and glyph from `scope`'s theme, painted in colour only when `scope`'s
 * `color` is on, headings included. Meter swatches take the slot the HUD
 * picks for the percentage they show, through the same `tier` the meters use.
 */
function writeLegend(out: ReportWriters["out"], scope: LegendScope): void {
  const paint = chromePainterFor(scope.color);
  const theme = scope.theme;
  const meter = (pct: number): TextStyle => fg(theme[`progress_${tier(pct)}`]);

  if (scope.marker) {
    const marker = scope.marker.map((span) =>
      paint(span.text, ("style" in span && span.style) || {}),
    );
    out(report`${joinReports(marker, report``)}\n\n`);
  }

  out(report`${paint("1. Agent Lifecycle States:", { bold: true })}\n`);
  out(report`  ${paint("● Idle", fg(theme.state_idle))}         : Waiting for user prompt\n`);
  out(
    report`  ${paint("● Working", fg(theme.state_busy))}      : Working, using a tool, reviewing or starting up\n`,
  );
  out(report`  ${paint("● Auth", fg(theme.state_auth))}         : Authenticating\n`);
  out(
    report`  ${paint("● Needs input", fg(theme.state_needs_input))}  : Waiting for your input or tool confirmation\n`,
  );
  out(
    report`  ${paint("● Error", fg(theme.state_error))}        : Error state reported by agent\n\n`,
  );

  out(report`${paint("2. Usage meter:", { bold: true })}\n`);
  out(
    report`  ${paint("████░░░░░░", meter(40))} 40%     : The first usage window always shows a 10-cell bar\n`,
  );
  out(
    report`  ${paint("Later window: 17%", fg(theme.detail))} : Later windows show their percentage; they earn a bar at 80%\n`,
  );
  out(
    report`  ${paint("█████████░", meter(90))} 90%     : Higher usage moves from healthy to warning to critical colour\n`,
  );
  out(
    report`  ${paint("(resets 2h)", fg(theme.detail))}      : Reset time is a countdown by default\n\n`,
  );

  out(report`${paint("3. Context-window tiers:", { bold: true })}\n`);
  out(report`  ${paint("████░░░░░░ 40%", meter(40))} : Low context (<50%)\n`);
  out(report`  ${paint("██████░░░░ 60%", meter(60))} : Medium context (50-75%)\n`);
  out(report`  ${paint("████████░░ 80%", meter(80))} : High context warning (75-90%)\n`);
  out(
    report`  ${paint("██████████ 95%", meter(95))} : Critical context (>90%, compaction imminent)\n\n`,
  );

  const icons = theme.icons;
  out(report`${paint("4. Metadata & Counter Icons:", { bold: true })}\n`);
  out(
    report`  ${paint(`${icons.git}main*`, fg(theme.git_branch))} : Active branch; * marks a dirty working tree\n`,
  );
  out(
    report`  ${paint(`${icons.memory}AGENTS.md`, fg(theme.counter_memory))} : Nearest instruction file: CLAUDE.md or CLAUDE.local.md, else AGENTS.md, for Claude Code; GEMINI.md or AGENTS.md, up to the repository root, for Antigravity\n`,
  );
  out(
    report`  ${paint(`${icons.rules}3`, fg(theme.counter_rules))}        : Rule files up to the repository root, from .claude/rules (Claude Code) or .agents/rules (Antigravity; also under .agent, _agents or _agent)\n`,
  );
  out(
    report`  ${paint(`${icons.mcps}2`, fg(theme.counter_mcps))}        : Enabled MCP servers from ~/.gemini/config/mcp_config.json and .agents/mcp_config.json (Antigravity only)\n`,
  );
  out(
    report`  ${paint(`${icons.hooks}4`, fg(theme.counter_hooks))}        : Files in the repository's Git hooks directory (shared by linked worktrees), excluding .sample and .disabled entries\n`,
  );
  out(
    report`  ${paint(`${icons.tasks}2`, fg(theme.counter_tasks))}        : Background task count from the payload\n`,
  );
  out(
    report`  ${paint(`${icons.artifacts}1`, fg(theme.counter_artifacts))}        : Artifact count from the payload\n\n`,
  );
}
