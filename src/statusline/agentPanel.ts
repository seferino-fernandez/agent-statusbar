/**
 * Claude's native agent-panel protocol: a bounded batch of tasks in, one NDJSON override out.
 *
 * This module is the protocol and nothing else. It parses and sanitizes a batch it does not trust,
 * asks the compositor for one line per task, and writes `{id, content}` for each line that has
 * something to say. Breakpoints, priorities, flex gaps, degradation and the drop marker are all
 * `src/statusline/layout.ts`'s: there is one compositor, so a task row and a HUD row cannot drift
 * apart.
 *
 * What stays here is what is genuinely this lifecycle's own: its parser, its bounds, its
 * fail-open rules, and its output contract. Width is the reported `columns`, never the
 * terminal's, which the caller does not send, and a task's own `columns` overrides the batch's,
 * because each `AgentRow` call carries its own `columns`. A task whose row degrades to nothing is
 * omitted entirely, because an empty `content` string would hide the task rather than leave
 * Claude's own rendering in place.
 */

import { isPlainObject } from "../platform/primitives";
import type { Config } from "../config/types";
import { sanitizeDisplayText } from "../text/sanitize";
import { frameFor, planLines, selectLayout } from "./layout";
import { safeText, TASK_VOCABULARY } from "../widgets/taskWidgets";
import type { SubagentTask } from "../widgets/taskWidgets";

const MAX_COLUMNS = 4096;
const MAX_TASKS = 200;
const MAX_ID_LENGTH = 256;

/** A task, and the width its row is drawn at: its own `columns`, else the batch's. */
interface SizedTask {
  task: SubagentTask;
  columns: number;
}

interface SubagentPayload {
  tasks: Array<SizedTask>;
}

function object(value: unknown): Record<string, unknown> | null {
  return isPlainObject(value) ? value : null;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** A task ID is an opaque key Claude will match rows on, so anything unsafe is rejected, not fixed. */
function safeId(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ID_LENGTH) {
    return null;
  }
  const sanitized = sanitizeDisplayText(value, { mode: "strip", trim: false });
  return sanitized === value && value.trim() === value ? value : null;
}

/** A width the payload reports: a positive integer, capped at {@link MAX_COLUMNS}; else `undefined`. */
function reportedColumns(value: unknown): number | undefined {
  const columns = finiteNonNegative(value);
  return columns && Number.isInteger(columns) ? Math.min(MAX_COLUMNS, columns) : undefined;
}

function normalizeTask(value: unknown): SubagentTask | null {
  const raw = object(value);
  if (!raw) {
    return null;
  }
  const id = safeId(raw.id);
  if (!id) {
    return null;
  }
  const effort =
    typeof raw.effort === "string" ? safeText(raw.effort, 32) : finiteNonNegative(raw.effort);
  return {
    id,
    name: safeText(raw.name, 80) || undefined,
    agentType: safeText(raw.agentType, 80) || undefined,
    type: safeText(raw.type, 80) || undefined,
    status: safeText(raw.status, 32) || undefined,
    description: safeText(raw.description, 160) || undefined,
    label: safeText(raw.label, 80) || undefined,
    startTime:
      typeof raw.startTime === "string"
        ? safeText(raw.startTime, 64) || undefined
        : typeof raw.startTime === "number"
          ? raw.startTime
          : undefined,
    model: safeText(raw.model, 64) || undefined,
    effort: effort === "" ? undefined : effort,
    contextWindowSize: finiteNonNegative(raw.contextWindowSize),
    tokenCount: finiteNonNegative(raw.tokenCount),
    cwd: safeText(raw.cwd, 256) || undefined,
  };
}

function parsePayload(input: string): SubagentPayload | null {
  try {
    const raw = object(JSON.parse(input));
    if (!raw || !Array.isArray(raw.tasks)) {
      return null;
    }
    const columns = reportedColumns(raw.columns);
    if (columns === undefined) {
      return null;
    }
    const tasks: Array<SizedTask> = [];
    for (const value of raw.tasks.slice(0, MAX_TASKS)) {
      const task = normalizeTask(value);
      // A task's own width that is not a positive integer is ignored, not fatal: the batch's
      // width still holds for it, as it does for a task that reports none.
      if (task) {
        tasks.push({ task, columns: reportedColumns(object(value)?.columns) ?? columns });
      }
    }
    return { tasks };
  } catch {
    return null;
  }
}

/**
 * One task's row, through the one compositor.
 *
 * The width is the payload's, exactly: `layout.ts` applies no width policy of its own, so the
 * standard-terminal fallback the HUD path uses cannot reach a task row.
 */
function renderTaskLine(task: SubagentTask, config: Config, now: Date, width: number): string {
  const layout = config.agentPanel;
  if (!layout) {
    return "";
  }
  const row = selectLayout(layout.line, layout.breakpoints, width, (breakpoint) => breakpoint.line);
  const context = { task, config, now };
  // `powerline: false`: the task vocabulary draws no caps, so a `powerline.enabled` the user set
  // for their HUD does not silently restyle an agent panel they never configured. An emptied
  // separator still becomes `" "` here while `powerline.enabled` is set.
  const frame = frameFor(config, width, { powerline: false, overflow: "omit" });
  return planLines([row], context, frame, TASK_VOCABULARY).finish(context);
}

/** Renders Claude's per-task override protocol. An empty string preserves every native row. */
export function renderAgentPanelRows(input: string, config: Config, now: Date): string {
  const payload = parsePayload(input);
  if (!payload) {
    return "";
  }
  const lines: Array<string> = [];
  const seen = new Set<string>();
  for (const { task, columns } of payload.tasks) {
    if (seen.has(task.id)) {
      continue;
    }
    seen.add(task.id);
    // One task at a time, fail-open: a row that throws costs Claude its own rendering for that
    // task and nothing else. A batch is a batch of independent overrides, so it degrades as one.
    let content: string;
    try {
      content = renderTaskLine(task, config, now, columns);
    } catch {
      content = "";
    }
    if (content) {
      lines.push(JSON.stringify({ id: task.id, content }));
    }
  }
  return lines.join("\n");
}
