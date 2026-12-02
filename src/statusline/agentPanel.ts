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
import { frameFor, renderLine, selectLayout } from "./layout";
import type { Frame, LineWidgets } from "./layout";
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

function parsePayload(input: string, parsedInput?: unknown): SubagentPayload | null {
  try {
    const raw = object(parsedInput !== undefined ? parsedInput : JSON.parse(input));
    if (!raw || !Array.isArray(raw.tasks)) {
      return null;
    }
    const columns = reportedColumns(raw.columns);
    if (columns === undefined) {
      return null;
    }
    const tasks: Array<SizedTask> = [];
    const limit = Math.min(raw.tasks.length, MAX_TASKS);
    for (let index = 0; index < limit; index++) {
      const value: unknown = raw.tasks[index];
      const task = normalizeTask(value);
      // A task's own width that is not a positive integer is ignored, not fatal: the batch's
      // width still holds for it, as it does for a task that reports none.
      if (task) {
        const taskColumns = reportedColumns((value as Record<string, unknown>).columns) ?? columns;
        tasks.push({ task, columns: taskColumns });
      }
    }
    return { tasks };
  } catch {
    return null;
  }
}

interface WidthPlan {
  readonly row: LineWidgets;
  readonly frame: Frame;
}

/** Renders Claude's per-task override protocol. An empty string preserves every native row. */
export function renderAgentPanelRows(
  input: string,
  config: Config,
  now: Date,
  parsedInput?: unknown,
): string {
  const layout = config.agentPanel;
  if (!layout) {
    return "";
  }
  const payload = parsePayload(input, parsedInput);
  if (!payload) {
    return "";
  }
  const lines: Array<string> = [];
  const seen = new Set<string>();
  const plansByWidth = new Map<number, WidthPlan>();
  for (const { task, columns } of payload.tasks) {
    if (seen.has(task.id)) {
      continue;
    }
    seen.add(task.id);
    let plan = plansByWidth.get(columns);
    if (plan === undefined) {
      // `powerline: false`: the task vocabulary draws no caps, so a `powerline.enabled` the user set
      // for their HUD does not silently restyle an agent panel they never configured. An emptied
      // separator still becomes `" "` here while `powerline.enabled` is set.
      plan = {
        row: selectLayout(
          layout.line,
          layout.breakpoints,
          columns,
          (breakpoint) => breakpoint.line,
        ),
        frame: frameFor(config, columns, { powerline: false, overflow: "omit" }),
      };
      plansByWidth.set(columns, plan);
    }
    // One task at a time, fail-open: a row that throws costs Claude its own rendering for that
    // task and nothing else. A batch is a batch of independent overrides, so it degrades as one.
    let content: string;
    try {
      content = renderLine(plan.row, { task, config, now }, plan.frame, TASK_VOCABULARY);
    } catch {
      content = "";
    }
    if (content) {
      lines.push(JSON.stringify({ id: task.id, content }));
    }
  }
  return lines.join("\n");
}
