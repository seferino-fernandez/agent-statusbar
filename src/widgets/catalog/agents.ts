import { isActiveAgentStatus } from "../../session/types";
import type { AgentEntry } from "../../session/types";
import { duration, shortModelName, SUBAGENT_STATUSES, truncate } from "../../text/format";
import { concat, text } from "../../text/styled";
import type { StyledText } from "../../text/styled";
import { defineWidget } from "../define";
import { MARKER_OPTION, safeActivityName, sanitizeWidgetText, showDoneMarker } from "../shared";

const MAX_RECENT_COMPLETED_AGENTS = 2;
const MAX_AGENTS_SHOWN = 3;

function agentElapsed(agent: AgentEntry, now: Date): string | undefined {
  if (!agent.startTime) {
    return undefined;
  }
  const end = agent.endTime ?? now;
  return duration(end.getTime() - agent.startTime.getTime());
}

export default defineWidget({
  type: "agents",
  color: "counter_subagents",
  needs: ["activity"],
  icons: ["subagents"],
  options: {
    limit: {
      kind: "number",
      integer: true,
      min: 0,
      default: 3,
      doc: "Agent entries shown. Running agents fill it first, then the most recent finished ones; a `+n more` entry counts the ones the limit cuts.",
    },
    marker: MARKER_OPTION,
    style: { kind: "string", doc: "`inline` joins the entries onto one row instead of stacking." },
    icon: { kind: "boolean", default: true, doc: "Draw the status glyphs." },
  },
  render: (widget, ctx) => {
    const activity = ctx.readings.activity;
    if (!activity) {
      return [];
    }

    const activeAgents = activity.agents.filter((agent) => isActiveAgentStatus(agent.status));
    const recentCompleted = activity.agents
      .filter((agent) => !isActiveAgentStatus(agent.status))
      .slice(-MAX_RECENT_COMPLETED_AGENTS);
    const seen = new Set<string>();
    // Active agents lead and the limit keeps the head, so a finished agent never displaces
    // one still running or waiting. A `+n more` entry counts the candidates the limit cuts; the
    // finished agents `MAX_RECENT_COMPLETED_AGENTS` already dropped are not candidates. `limit = 0`
    // returns before the entry is built, so it shows nothing at all, not the entry alone.
    const candidates = [...activeAgents, ...recentCompleted].filter((agent) => {
      if (seen.has(agent.id)) {
        return false;
      }
      seen.add(agent.id);
      return true;
    });
    const agents = candidates.slice(0, widget.limit ?? MAX_AGENTS_SHOWN);
    if (agents.length === 0) {
      return [];
    }
    const hiddenCount = candidates.length - agents.length;

    const iconsEnabled = ctx.glyph.on;
    const detail = ctx.detail;
    const prefix = ctx.glyph("subagents");
    const now = ctx.now;
    const anyActive = agents.some((agent) => isActiveAgentStatus(agent.status));
    const marked = showDoneMarker(widget, anyActive);
    const entries: Array<StyledText> = agents.map((agent) => {
      // The glyphs are Format's status table; when a done marker is drawn is this widget's rule.
      let glyph: string;
      switch (agent.status) {
        case "running":
          glyph = SUBAGENT_STATUSES.running.glyph;
          break;
        case "waiting":
          glyph = SUBAGENT_STATUSES.waiting.glyph;
          break;
        case "failed":
          glyph = SUBAGENT_STATUSES.failed.glyph;
          break;
        case "killed":
          glyph = SUBAGENT_STATUSES.killed.glyph;
          break;
        case "completed":
          glyph = marked ? SUBAGENT_STATUSES.done.glyph : "";
          break;
      }
      const marker = iconsEnabled && glyph ? `${glyph} ` : "";
      const type = safeActivityName(agent.type) ?? agent.type;
      const model = shortModelName(agent.model ?? "");
      const description = agent.description
        ? `: ${truncate(sanitizeWidgetText(agent.description), 40)}`
        : "";
      const elapsed = agentElapsed(agent, now);
      return concat(
        text(`${marker}${type}`),
        detail(`${model ? ` [${model}]` : ""}${description}${elapsed ? ` (${elapsed})` : ""}`),
      );
    });

    // An agent entry is a sentence (name, description, duration), and sentences joined by a
    // delimiter stop being scannable at two. One line each is the default; `style: "inline"`
    // restores the single-line join for anyone who would rather spend the columns than the rows.
    // Stacked, the entry takes a row of its own: on the last agent's row it would be the first
    // thing that row's truncation cuts.
    const more = hiddenCount > 0 ? detail(`+${hiddenCount} more`) : undefined;
    const stacked = widget.style !== "inline";
    if (stacked) {
      return concat(
        ...entries.flatMap((entry, index) => [text(`${index === 0 ? "" : "\n"}${prefix}`), entry]),
        ...(more ? [text(`\n${prefix}`), more] : []),
      );
    }
    return concat(
      text(prefix),
      ...entries.flatMap((entry, index) => (index === 0 ? [entry] : [detail.join(), entry])),
      ...(more ? [detail.join(), more] : []),
    );
  },
});
