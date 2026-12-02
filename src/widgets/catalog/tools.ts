import { truncatePath } from "../../text/format";
import { concat, text } from "../../text/styled";
import type { StyledText } from "../../text/styled";
import { defineWidget } from "../define";
import {
  MARKER_OPTION,
  MAX_ACTIVITY_NAMES_SHOWN,
  safeActivityName,
  sanitizeWidgetText,
  showDoneMarker,
} from "../shared";

const MAX_RUNNING_TOOLS_SHOWN = 2;

function safeToolName(value: string): string {
  return safeActivityName(value) ?? "tool";
}

const summarize = (counts: Map<string, number>) =>
  Array.from(counts.entries()).sort((left, right) => right[1] - left[1]);

export default defineWidget({
  type: "tools",
  color: "counter_tasks",
  needs: ["activity"],
  icons: ["tasks"],
  options: {
    limit: { kind: "number", integer: true, min: 0, doc: "Tool summaries shown before `+n more`." },
    marker: MARKER_OPTION,
    icon: { kind: "boolean", default: true, doc: "Draw the status glyphs." },
  },
  render: (widget, ctx) => {
    const activity = ctx.readings.activity;
    if (!activity) {
      return [];
    }

    const runningTools = activity.tools.filter((tool) => tool.status === "running");
    const erroredTools = activity.tools.filter((tool) => tool.status === "error");
    const completedTools = activity.tools.filter((tool) => tool.status === "completed");
    const iconsEnabled = ctx.glyph.on;
    const detail = ctx.detail;
    const parts: Array<StyledText> = [];

    const shownRunning = runningTools.slice(-MAX_RUNNING_TOOLS_SHOWN);
    const doneMarker = iconsEnabled && showDoneMarker(widget, shownRunning.length > 0) ? "✓ " : "";

    for (const tool of shownRunning) {
      const name = safeToolName(tool.name);
      const target = tool.target ? truncatePath(sanitizeWidgetText(tool.target)) : "";
      parts.push(
        target
          ? concat(text(`${iconsEnabled ? "◐ " : ""}${name}`), detail(`: ${target}`))
          : [text(`${iconsEnabled ? "◐ " : ""}${name}`)],
      );
    }

    const countTools = (tools: typeof activity.tools): Map<string, number> => {
      const counts = new Map<string, number>();
      for (const tool of tools) {
        const name = safeToolName(tool.name);
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
      return counts;
    };
    const limit = widget.limit ?? MAX_ACTIVITY_NAMES_SHOWN;
    const errorCounts = countTools(erroredTools);
    const completedCounts = countTools(completedTools);
    const summaries = [
      ...summarize(errorCounts).map(([name, count]) => ({ name, count, status: "error" as const })),
      ...summarize(completedCounts).map(([name, count]) => ({
        name,
        count,
        status: "completed" as const,
      })),
    ];
    const shownSummaries = summaries.slice(0, limit);

    for (const summary of shownSummaries) {
      if (summary.status === "error") {
        parts.push(
          concat(
            text(
              `${iconsEnabled ? "⚠ " : ""}${summary.name}`,
              ctx.tone(ctx.config.theme.tool_confirm),
            ),
            detail(` ×${summary.count}${iconsEnabled ? "" : " (error)"}`),
          ),
        );
      } else {
        parts.push(concat(text(`${doneMarker}${summary.name}`), detail(` ×${summary.count}`)));
      }
    }
    const hiddenRunningCount = runningTools.length - shownRunning.length;
    const hiddenToolCount = hiddenRunningCount + summaries.length - shownSummaries.length;
    if (hiddenToolCount > 0) {
      parts.push([detail(`+${hiddenToolCount} more`)]);
    }

    if (parts.length === 0) {
      return [];
    }
    const prefix = ctx.glyph("tasks");
    return concat(
      text(prefix),
      ...parts.flatMap((part, index) => (index === 0 ? [part] : [detail.join(), part])),
    );
  },
});
