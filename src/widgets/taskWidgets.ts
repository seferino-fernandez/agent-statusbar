/**
 * The task row's vocabulary: eleven widgets, and nothing that can reach outside one task.
 *
 * Claude's agent panel is a sibling lifecycle rather than a second tenant of
 * `ProviderRegistry`, and the reason is right here: a panel row is rendered once per visible task
 * per refresh, so a `command` widget on a panel row is one subprocess per task per tick. The HUD
 * catalog holds `command`, `script` and `text`, so the task row cannot borrow it. This is
 * the smaller vocabulary, stated by listing what it does take: the only way the subset stays a
 * decision rather than an accident.
 *
 * What it *does* share it shares by calling the same code: the drop marker, the gap arithmetic and
 * the degradation order come from `src/statusline/layout.ts`, and `separator` and `spacer` are the
 * catalog's own renderers, reached through context types loose enough to accept one task's context.
 *
 * Every one of these eleven is a single tier, so `src/widgets/emphasis.ts` is deliberately *not*
 * wired in here: `detail` and `detail_fg` are not in the task grammar, and a task widget's context
 * type has no `detail` to call. The grammar takes `bold` and `italic` instead, which compose under
 * each widget's declared default at the vocabulary boundary.
 *
 * What a task widget is handed beyond its three facts is the HUD's own per-cell glyph and tone
 * helpers, bound by the same vocabulary builder, so `icon = false` and an authored `fg` mean here
 * what they mean on the HUD: a status colour or a context level is a tone the descriptor's `fg`
 * replaces, and the status glyph is gated by the same rule as every HUD glyph.
 *
 * Every widget here reads its one task, the resolved configuration, and the clock. There is no
 * collector, no filesystem and no reading store on this path: `Vocabulary<TaskRenderContext>`
 * leaves `Need` at `never`, so a task widget that wanted a collected reading could not name one.
 */

import type { Color } from "../text/color";
import type { Config, WidgetDescriptor } from "../config/types";
import {
  PERCENTAGE_THRESHOLDS,
  duration,
  shortModelName,
  subagentStatus,
  tier,
  tokens,
} from "../text/format";
import type { SubagentStatusTone } from "../text/format";
import { sanitizeDisplayText } from "../text/sanitize";
import type { Vocabulary } from "../statusline/layout";
import { progressBarSpans } from "./shared";
import { concat, DEFAULT_SEPARATOR, text } from "../text/styled";
import type { StyledText } from "../text/styled";
import type { ThemeSlot } from "../themes/slots";
import { cwdSegment } from "./catalog/cwd";
import { renderSeparator } from "./catalog/separator";
import { renderSpacer } from "./catalog/spacer";
import type { CellHelpers } from "./types";
import { buildVocabulary } from "./vocabulary";

/** Most columns of separator text a task row will draw, before sanitization trims it further. */
const SEPARATOR_MAX_COLUMNS = 16;
/** Cells a context bar draws when the descriptor does not say. */
const CONTEXT_BAR_DEFAULT_WIDTH = 5;
/** Priority a task widget gets when its own entry is silent: separators and spacers. */
const DEFAULT_TASK_PRIORITY = 30;

/**
 * One task from Claude's agent panel, after sanitization.
 *
 * Declared here rather than beside the parser because this is what reads it: the parser's job is to
 * produce a value of this shape and the protocol's job is to emit one row per value, and only these
 * eleven renderers care what is in it.
 */
export interface SubagentTask {
  id: string;
  name?: string;
  agentType?: string;
  type?: string;
  status?: string;
  description?: string;
  label?: string;
  startTime?: number | string;
  model?: string;
  effort?: string | number;
  contextWindowSize?: number;
  tokenCount?: number;
  cwd?: string;
}

/**
 * Everything one task row is rendered against.
 *
 * Three facts, against everything the HUD context carries. The difference is the point: a task widget
 * has no snapshot to read, no readings to wait for and no runtime to ask, so it is given none of
 * them. Nor is it given the width: that belongs to the compositor and breakpoint selection, so a
 * row's density is what its breakpoint authored.
 */
export interface TaskRenderContext {
  readonly task: SubagentTask;
  readonly config: Config;
  readonly now: Date;
}

/** What one task widget renders against: its task's facts and its cell's glyph and tone helpers. */
type TaskCellContext = TaskRenderContext & Pick<CellHelpers, "glyph" | "tone">;

/** One task widget: what it draws, and how badly the row wants to keep it. */
interface TaskWidget {
  readonly priority: number;
  readonly color?: ThemeSlot;
  /**
   * The descriptor keys its renderer reads beyond the ones every task cell takes: of `style`,
   * `format`, `text`, `width` and `icon`, only the ones this widget acts on. An absent list reads
   * none of them.
   */
  readonly reads?: ReadonlyArray<string>;
  readonly render: (widget: WidgetDescriptor, ctx: TaskCellContext) => StyledText;
}

/** Strips control sequences and bounds the length of anything a task claims to be. */
export function safeText(value: unknown, maxLength: number): string {
  return typeof value === "string"
    ? sanitizeDisplayText(value, { mode: "strip", maxLength }).trim()
    : "";
}

function startTimeMs(value: SubagentTask["startTime"]): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    // A start at or before the epoch is no start a task could have had: read as absent, not as
    // decades of elapsed time.
    if (value <= 0) {
      return null;
    }
    return value < 10_000_000_000 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function elapsed(task: SubagentTask, now: Date): string {
  const start = startTimeMs(task.startTime);
  if (start === null || start > now.getTime()) {
    return "";
  }
  return duration(now.getTime() - start);
}

/** Format's status tones, in this row's theme slots. */
function statusColor(tone: SubagentStatusTone, config: Config): Color {
  switch (tone) {
    case "active":
      return config.theme.state_busy;
    case "success":
      return config.palette.success;
    case "failure":
      return config.palette.danger;
    case "pending":
      return config.palette.warning;
    case "neutral":
    case "unknown":
      return config.theme.muted;
  }
}

function contextPercentage(task: SubagentTask): number | null {
  if (!task.contextWindowSize || task.tokenCount === undefined) {
    return null;
  }
  return Math.min(
    PERCENTAGE_THRESHOLDS.MAX,
    Math.max(PERCENTAGE_THRESHOLDS.MIN, (task.tokenCount / task.contextWindowSize) * 100),
  );
}

/**
 * The task row's whole vocabulary, frozen.
 *
 * Declaration order is the order `TASK_GRAMMAR.widgetTypes()` and `schema.json`'s enum read back,
 * so it is a deliberate order rather than an alphabetical accident.
 */
const TASK_WIDGETS: Readonly<Record<string, TaskWidget>> = Object.freeze({
  status: {
    priority: 100,
    // The one task widget that asks `ctx.glyph`, so the one that reads `icon`.
    reads: ["icon"],
    render: (_widget, ctx) => {
      const status = subagentStatus(ctx.task.status);
      const tone = ctx.tone(statusColor(status.tone, ctx.config));
      return [text(ctx.glyph.on ? status.glyph : status.label, tone)];
    },
  },
  identity: {
    priority: 95,
    color: "counter_subagents",
    render: (_widget, ctx) => [text(ctx.task.name || ctx.task.agentType || ctx.task.type || "")],
  },
  description: {
    priority: 40,
    color: "detail",
    render: (_widget, ctx) => [text(ctx.task.label || ctx.task.description || "")],
  },
  model: {
    priority: 70,
    color: "model_badge",
    reads: ["format"],
    // `full` is the raw-id opt-in; otherwise the one short spelling every surface shares.
    render: (widget, ctx) => {
      const model = ctx.task.model ?? "";
      return [text(widget.format === "full" ? model : shortModelName(model))];
    },
  },
  effort: {
    priority: 55,
    color: "detail",
    render: (widget, ctx) => {
      const { effort } = ctx.task;
      const value = typeof effort === "number" ? tokens(effort) : (effort ?? "");
      return [text(value ? `${value} effort` : "")];
    },
  },
  context: {
    priority: 90,
    reads: ["style", "width"],
    render: (widget, ctx) => {
      const percentage = contextPercentage(ctx.task);
      if (percentage === null) {
        return [];
      }
      const rounded = Math.round(percentage);
      const barAllowed = widget.style === "bar";
      const barWidth = typeof widget.width === "number" ? widget.width : CONTEXT_BAR_DEFAULT_WIDTH;
      // The tier is the printed percentage's, as the HUD's `usage` widget does, so 89.5 prints and
      // colours as 90. The fill stays on the exact percentage.
      const color = ctx.tone(ctx.config.theme[`progress_${tier(rounded)}`]);
      return barAllowed
        ? concat(
            progressBarSpans(percentage, rounded, barWidth, ctx.config.theme, ctx.tone),
            text(` ${rounded}%`, color),
          )
        : [text(`${rounded}%`, color)];
    },
  },
  tokens: {
    priority: 50,
    color: "detail",
    render: (_widget, ctx) => [
      text(ctx.task.tokenCount === undefined ? "" : tokens(ctx.task.tokenCount)),
    ],
  },
  elapsed: {
    priority: 60,
    color: "detail",
    render: (_widget, ctx) => [text(elapsed(ctx.task, ctx.now))],
  },
  cwd: {
    priority: 45,
    color: "detail",
    reads: ["format"],
    render: (widget, ctx) => [
      text(
        ctx.task.cwd ? (widget.format === "full" ? ctx.task.cwd : cwdSegment(ctx.task.cwd, 1)) : "",
      ),
    ],
  },
  separator: {
    priority: DEFAULT_TASK_PRIORITY,
    color: "detail",
    reads: ["text"],
    // The catalog's own separator, given a text this lifecycle has already sanitized and bounded
    // and the muted default this grammar draws an unstyled separator in. Sharing the
    // renderer is what keeps one answer to "what does an unset `text` draw".
    render: (widget, ctx) =>
      renderSeparator(
        {
          ...widget,
          text: safeText(
            widget.text ?? ctx.config.separator ?? DEFAULT_SEPARATOR,
            SEPARATOR_MAX_COLUMNS,
          ),
        },
        ctx,
      ),
  },
  spacer: {
    priority: DEFAULT_TASK_PRIORITY,
    render: renderSpacer,
  },
});

/** The eleven legal task widget names, in that deliberate order. The one copy of that list. */
export const TASK_WIDGET_TYPES: ReadonlyArray<string> = Object.freeze(Object.keys(TASK_WIDGETS));

/**
 * Each task widget's name, mapped to the descriptor keys it reads: `TASK_GRAMMAR`'s narrowing,
 * read off the renderers' own declarations so a widget that starts or stops reading a key changes
 * what `config validate` reports without `TASK_GRAMMAR` (`src/config/widgetGrammar.ts`) being
 * touched.
 */
export const TASK_WIDGET_READS: Readonly<Record<string, ReadonlyArray<string>>> = Object.freeze(
  Object.fromEntries(
    Object.entries(TASK_WIDGETS).map(([type, widget]) => [type, Object.freeze(widget.reads ?? [])]),
  ),
);

/**
 * The vocabulary the compositor composes a task row against, built by the same builder as the HUD
 * catalog's (`src/widgets/vocabulary.ts`), with this row's default priority.
 *
 * `Need` is left at `never` and {@link Vocabulary.defer} is absent, so no task widget can name a
 * collected reading: "no per-task subprocess or filesystem collection" as a type, not
 * as a comment.
 */
export const TASK_VOCABULARY: Vocabulary<TaskRenderContext> = buildVocabulary(
  TASK_WIDGETS,
  DEFAULT_TASK_PRIORITY,
);
