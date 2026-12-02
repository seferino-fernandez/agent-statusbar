/**
 * The one compositor.
 *
 * Both status-line lifecycles (the HUD line and `agentPanel.ts`'s task row) put one
 * line's widgets within a fixed width by one rule: one breakpoint selector, one gap distributor and
 * one degradation loop. A rule that lives in two places drifts, in the drop marker's colour, in the
 * gap arithmetic that charges for it, and in the force-fit escape, so neither lifecycle carries a
 * copy of its own.
 *
 * This module is that rule, once. It is generic over the render context and over the set of
 * readings a vocabulary may defer, so it can compose a HUD line against `WidgetRenderContext` and a
 * task row against one task, without knowing what either of those is. It imports nothing from
 * `src/widgets`: the vocabulary (priority, rendering, deferral) arrives as a parameter.
 *
 * The seam is four calls:
 *
 * - {@link selectLayout} picks the lines a width activates.
 * - {@link frameFor} resolves everything constant across a render: width, separator, the in-cell
 *   delimiter the separator implies, the powerline styler, and the drop marker in the colour this
 *   configuration draws it.
 * - {@link composeLine} turns cells into one string: runs, gaps, joins.
 * - {@link planLines} stages lines against a vocabulary, degrades them to width (dropping cells,
 *   then cutting the last survivor), and reports the readings a surviving cell still needs.
 *
 * Deferral is per line. A line holding no deferred cell is finished at plan time and its bytes are
 * reused verbatim; only a line still waiting on a reading is degraded a second time. A vocabulary
 * with `Need = never` (the task row's) cannot name a reading at all, so its deferral machinery is
 * unreachable as a type-level fact rather than as a convention.
 */

import type { Config, WidgetDescriptor } from "../config/types";
import { columns } from "../text/ansi";
import {
  concat,
  DEFAULT_SEPARATOR,
  protectLeadingWhitespace,
  raw,
  serialize,
  text,
  truncateSpans,
  withBase,
  width as styledWidth,
} from "../text/styled";
import type { Span, StyledText, TextStyle } from "../text/styled";
import { resolvePowerline } from "./powerline";
import type { PowerlineRunShape, PowerlineStyler } from "./powerline";

/** The widgets placed on one line: the unit both lifecycles compose. */
export type LineWidgets = ReadonlyArray<WidgetDescriptor>;

/**
 * Select the complete layout active at this width.
 *
 * Greatest `min_width` at or below the width wins, and declaration order does not matter. The two
 * grammars spell their lines differently (`lines` for the HUD, `line` for a task row), so the
 * caller says which member carries them and this says nothing about either.
 */
export function selectLayout<Rows, Breakpoint extends { readonly min_width: number }>(
  base: Rows,
  breakpoints: ReadonlyArray<Breakpoint> | undefined,
  width: number,
  rowsOf: (breakpoint: Breakpoint) => Rows,
): Rows {
  let selected = base;
  let selectedWidth = 0;
  for (const breakpoint of breakpoints ?? []) {
    const minWidth = breakpoint.min_width;
    if (minWidth <= width && minWidth >= selectedWidth) {
      selected = rowsOf(breakpoint);
      selectedWidth = minWidth;
    }
  }
  return selected;
}

/**
 * Appended when the degradation loop drops a cell so the line cannot silently misreport.
 * Without it a dropped `cost` widget is indistinguishable from a session that cost nothing.
 */
const DROP_MARKER = "…";
/** Visible columns consumed by the marker plus its leading space. */
const DROP_MARKER_WIDTH = 2;
/**
 * Ends the last surviving cell when it is cut to fit, so a cut value cannot pass for a whole one.
 * It is the drop marker's glyph but not the drop marker: it sits inside the cell, in the cell's own
 * style, and says the value was shortened rather than that a widget went missing.
 */
const TRUNCATION_ELLIPSIS = "…";
/** One visible column is the smallest representation of a cell that may produce output. */
const DEFERRED_MINIMUM_TEXT = "x";

/**
 * Everything one render holds constant, resolved once.
 *
 * The powerline styler and the drop marker read only the configuration, so they are resolved once
 * here rather than per line and per drop. Holding them here is also what makes
 * the marker one rule: a task row and a HUD line are handed the same span because they are handed
 * the same frame.
 */
export interface Frame {
  /** Visible columns the line has. Callers own their own width policy; this applies none. */
  readonly width: number;
  readonly separator: string;
  /** Precomputed visible columns of {@link separator}. */
  readonly separatorWidth?: number;
  /**
   * What a widget's join span prints inside its cell: the separator's glyph, trimmed, with one
   * space each side. Widgets mark where facts join and never spell this; see {@link frameFor}.
   */
  readonly delimiter: string;
  readonly powerline: PowerlineStyler | null;
  /** Colour is a frame fact so serialization never reaches back into widget configuration. */
  readonly color: boolean;
  /** The drop marker in its semantic style; the serializer decides whether that style is emitted. */
  readonly marker: StyledText;
  /** Whether a line left holding nothing but the marker is dropped entirely. */
  readonly omitMarkerOnlyLines: boolean;
  /**
   * What happens to a line's last surviving cell when even it does not fit.
   *
   * `"truncate"` cuts it to the budget and ends it with an ellipsis, so a HUD line is never blank:
   * nothing else draws there, and the highest-priority reading cut short says more than no row.
   * `"omit"` drops it like any other cell, leaving the line to the marker-only rule. Task rows
   * omit because an empty row emits no record, and a missing record is how Claude's
   * own native row for that task shows instead: a whole row, where a cut override would put a
   * fragment in its place.
   */
  readonly overflow: "truncate" | "omit";
}

/**
 * What a vocabulary asks of the frame beyond its width.
 *
 * `powerline` is a property of the *vocabulary*, not of the configuration: a cap glyph is drawn
 * from the segments' background colours, and the native task row has never drawn one. Sharing
 * `frameFor` without saying so would turn `powerline.enabled`, a statement the user made about
 * their HUD, into a silent change to an agent panel they never configured (the two protocols'
 * rendering stays independent). Caps stay off task rows.
 */
interface FrameOptions {
  readonly separator?: string;
  /**
   * Whether this vocabulary draws powerline caps. Defaults to true; `false` means no caps, and the
   * task row passes false. An emptied separator still becomes `" "` when `powerline.enabled` is
   * set, because a frame with no caps would fuse its cells.
   */
  readonly powerline?: boolean;
  /** {@link Frame.overflow}. Defaults to `"truncate"`; the task row passes `"omit"`. */
  readonly overflow?: "truncate" | "omit";
}

/** The glyph a separator with no visible text of its own falls back to inside a cell. */
const WHITESPACE_SEPARATOR_GLYPH = "│";

/**
 * The in-cell delimiter a separator implies.
 *
 * A cell's own joins follow the line's separator, so `separator = " | "` makes them ` | ` too. Only
 * the glyph carries over: a separator's padding is spacing between cells, and inside one the glyph
 * gets one space each side. A separator that is all whitespace (Powerline's `""`, `cyberpunk`'s
 * `" "`, `minimal`'s `"  "`) has no glyph to lend, and a bare space between two facts would fuse
 * them, so those cells draw `│`.
 */
function delimiterFor(separator: string): string {
  const glyph = separator.trim();
  return ` ${glyph === "" ? WHITESPACE_SEPARATOR_GLYPH : glyph} `;
}

/**
 * A rendered widget's spans with every join spelled as this frame's delimiter, in the join's style.
 *
 * Called the moment rendered spans enter a line, on both the eager and the deferred render path, so
 * every measurement after it counts the columns the delimiter will actually print.
 */
function resolveJoins(spans: StyledText, frame: Frame): StyledText {
  if (!spans.some((span) => span.kind === "join")) {
    return spans;
  }
  return spans.map((span) => (span.kind === "join" ? text(frame.delimiter, span.style) : span));
}

export function frameFor(config: Config, width: number, options: FrameOptions = {}): Frame {
  const separatorInput = options.separator ?? config.separator ?? DEFAULT_SEPARATOR;
  const powerline = options.powerline === false ? null : resolvePowerline(config);
  // A powerline config empties `separator` because the cap glyph is the boundary. Any frame that
  // draws no caps (powerline fell back with no patched font or icons off, or the surface opted out,
  // as a task row does) would fuse its segments, so the space the caps were standing in for comes
  // back. A `separator = ""` authored with powerline off was never in that bargain and stays `""`.
  const separator =
    !powerline && separatorInput === "" && config.powerline?.enabled ? " " : separatorInput;
  const policy = String(config.layout?.drop_marker_only_rows ?? "auto")
    .trim()
    .toLowerCase();
  return {
    width,
    separator,
    separatorWidth: columns(separator),
    delimiter: delimiterFor(separator),
    powerline,
    color: config.color,
    marker: [text(DROP_MARKER, { fg: config.theme.muted })],
    omitMarkerOnlyLines: policy !== "never",
    overflow: options.overflow ?? "truncate",
  };
}

/** A cell that has its text: a rendered widget, or a spacer, whose text is empty on purpose. */
export interface TextCell {
  readonly kind: "text";
  readonly descriptor: WidgetDescriptor;
  readonly priority: number;
  readonly spacer: boolean;
  readonly text: StyledText;
  /** The vocabulary-resolved style Powerline uses after the descriptor has left its scope. */
  readonly base: TextStyle;
  /** Precomputed visible column width of {@link text} (0 for spacers). */
  readonly width?: number;
}

/** A cell whose vocabulary cannot render it until `needs` have been collected. */
interface DeferredCell<Need> {
  readonly kind: "deferred";
  readonly descriptor: WidgetDescriptor;
  readonly priority: number;
  readonly spacer: false;
  readonly needs: ReadonlyArray<Need>;
}

/**
 * One placed descriptor, in one of its two states.
 *
 * A union rather than an optional `text`, because "not rendered yet" and "rendered to nothing" are
 * different facts with different consequences: the second is dropped from the line, the first
 * stands a placeholder and may come back.
 */
type Cell<Need = never> = TextCell | DeferredCell<Need>;

/** Join one run of cells with the plain separator, for when no powerline styler is configured. */
function joinPlain(run: ReadonlyArray<TextCell>, separator: string): StyledText {
  if (run.length === 0) {
    return [];
  }
  const out: Array<Span> = [];
  const sepSpan = separator.length > 0 ? text(separator) : undefined;
  let first = true;
  for (const cell of run) {
    if (!first && sepSpan !== undefined) {
      out.push(sepSpan);
    }
    first = false;
    for (const span of withBase(cell.text, cell.base)) {
      out.push(span);
    }
  }
  return out;
}

/**
 * Compose one line's resolved cells into its text.
 *
 * Spacers split the line into runs and the slack is shared between them; when there is not one
 * column per declared gap the flex alignment collapses into a single ordinary run, so an empty
 * partition cannot become a visible separator field while degradation is still choosing what
 * survives. Nothing here cuts: a result wider than the frame is degradation's to resolve.
 */
function cellWidth(cell: TextCell): number {
  return cell.spacer ? 0 : (cell.width ?? styledWidth(cell.text));
}

function plainRunWidth(run: ReadonlyArray<TextCell>, separatorWidth: number): number {
  let total = 0;
  for (const cell of run) {
    total += cellWidth(cell);
  }
  return run.length > 1 ? total + (run.length - 1) * separatorWidth : total;
}

function composeSpans(cells: ReadonlyArray<TextCell>, frame: Frame): StyledText {
  const { width, separator, powerline } = frame;

  // Powerline reads the already-resolved base style. Layout still knows nothing about widgets or
  // themes; the vocabulary has answered the presentation question before a cell reaches here.
  const joinRun = (run: ReadonlyArray<TextCell>, shape: PowerlineRunShape): StyledText =>
    powerline
      ? powerline.join(
          run.map((cell) => ({ text: cell.text, base: cell.base })),
          shape,
        )
      : joinPlain(run, separator);

  let openRun: Array<TextCell> = [];
  const runs: Array<Array<TextCell>> = [openRun];
  for (const cell of cells) {
    if (cell.spacer) {
      openRun = [];
      runs.push(openRun);
    } else {
      openRun.push(cell);
    }
  }

  if (runs.length === 1) {
    return joinRun(openRun, "forward");
  }

  // A trailing spacer has nothing to push and emitting its padding would paint the rest of the
  // terminal line. Leading and interior spacers remain active because they align real content.
  let lastActiveRun = runs.length - 1;
  while (lastActiveRun >= 0 && runs[lastActiveRun]?.length === 0) {
    lastActiveRun--;
  }
  if (lastActiveRun < 0) {
    return [];
  }

  const activeRuns = runs.slice(0, lastActiveRun + 1);
  const gapCount = activeRuns.length - 1;
  if (!powerline) {
    if (gapCount === 0) {
      return joinPlain(activeRuns[0] ?? [], separator);
    }
    const separatorWidth = frame.separatorWidth ?? columns(separator);
    let contentWidth = 0;
    for (const run of activeRuns) {
      contentWidth += plainRunWidth(run, separatorWidth);
    }
    const remaining = width - contentWidth;
    if (remaining >= gapCount) {
      const baseGapWidth = Math.floor(remaining / gapCount);
      const extraColumns = remaining % gapCount;
      const out: Array<Span> = [];
      for (const [index, run] of activeRuns.entries()) {
        if (index > 0) {
          const gapWidth = baseGapWidth + (index - 1 < extraColumns ? 1 : 0);
          out.push(text(" ".repeat(gapWidth)));
        }
        for (const span of joinPlain(run, separator)) {
          out.push(span);
        }
      }
      return out;
    }
    return joinPlain(
      cells.filter((cell) => !cell.spacer),
      separator,
    );
  }

  const runTexts = activeRuns.map((run, index) => {
    const shape: PowerlineRunShape =
      index === 0 ? "forward" : index === lastActiveRun ? "reverse" : "bridge";
    return joinRun(run, shape);
  });
  const contentWidth = runTexts.reduce((total, spans) => total + styledWidth(spans), 0);
  if (gapCount === 0) {
    return runTexts[0] ?? [];
  }
  const remaining = width - contentWidth;

  if (remaining >= gapCount) {
    const baseGapWidth = Math.floor(remaining / gapCount);
    const extraColumns = remaining % gapCount;
    const rendered: Array<StyledText> = [];
    let gap = -1;
    for (const spans of runTexts) {
      if (gap >= 0) {
        const gapWidth = baseGapWidth + (gap < extraColumns ? 1 : 0);
        rendered.push([text(" ".repeat(gapWidth))]);
      }
      rendered.push(spans);
      gap++;
    }
    return concat(...rendered);
  }

  return joinRun(
    cells.filter((cell) => !cell.spacer),
    "forward",
  );
}

/** Compose and serialize at the line boundary; all fitting above operates on spans. */
export function composeLine(cells: ReadonlyArray<TextCell>, frame: Frame): string {
  return serialize(composeSpans(cells, frame), frame.color);
}

/**
 * What a vocabulary answers about one descriptor.
 *
 * Three questions and nothing else: how badly the line wants to keep it, what it says, and what it
 * is still waiting for. `Need` is the vocabulary's own reading names; leaving it `never`, as the
 * task row's vocabulary does, makes {@link Vocabulary.defer} unimplementable, which is how
 * "no collectors on the task path" becomes a type error rather than a review comment.
 */
export interface Vocabulary<Ctx, Need = never> {
  /** Degradation order: the lowest-priority cell in a line is the first one dropped. */
  priority(descriptor: WidgetDescriptor): number;
  render(descriptor: WidgetDescriptor, ctx: Ctx): RenderedCell;
  /** Readings this descriptor cannot be rendered without yet. Absent means nothing ever defers. */
  defer?(descriptor: WidgetDescriptor, ctx: Ctx): ReadonlyArray<Need>;
}

/** A vocabulary's complete presentation answer, before layout places it. */
export interface RenderedCell {
  readonly text: StyledText;
  readonly base: TextStyle;
}

/** A staged plan: the readings still wanted, and the finish that spends them. */
export interface LinePlan<Ctx, Need = never> {
  /** Readings a cell that survived conservative degradation is still waiting for. */
  readonly needs: ReadonlySet<Need>;
  /** Finish every line, re-degrading only the ones that were waiting. */
  finish(ctx: Ctx): string;
}

/**
 * A spacer is a layout instruction rather than content, and this is the one statement of the rule.
 *
 * A `spacer` always claims the line's slack, and nothing else does, whatever its `flex` says:
 * `config validate` refuses `flex = true` on any other widget, and no default
 * `flex` is written onto a descriptor. The grammar folds a widget's type when it reads one in
 * `normalizeWidget` (`src/config/widgetGrammar.ts`), so a validated `Spacer` arrives here as
 * `spacer` and the comparison is plain.
 */
function isSpacer(descriptor: WidgetDescriptor): boolean {
  return descriptor.type === "spacer";
}

/**
 * A widget that returns newline-separated text is asking for a line each.
 *
 * Some content is a list of sentences, not a list of fields: background agents each carry a
 * name, a description and a duration, and joining three of those with `|` produces something
 * nobody can scan. The engine, not the widget, owns width and degradation, so the widget says
 * "I am three lines" and the engine fits each one.
 *
 * Only a line whose sole occupant is that widget can expand: in a line with other widgets, those
 * would have to be repeated or dropped, and both answers are wrong. There, the newlines collapse
 * to the frame's delimiter, the same in-cell join a widget's own joins print, never empty, so
 * Powerline's `""` separator cannot fuse two entries. That also keeps the measured width honest,
 * since a newline measures as one ordinary column and would otherwise quietly under-measure the
 * line.
 */
interface StagedLine<Need> {
  readonly cells: ReadonlyArray<Cell<Need>>;
  readonly canExpand: boolean;
}

/**
 * A materialized cell that remembers which staged cell it came from.
 *
 * Degradation answers "which of these survived", and planning has to turn that back into "which
 * *staged* cells survived" to know what is still worth collecting for. Carrying the index is exact
 * where matching on the descriptor object would only be nearly exact.
 */
interface StagedText extends TextCell {
  readonly source: number;
}

/** Whether a line has exactly one non-spacer widget, allowing multiline expansion. */
function expandable(line: LineWidgets): boolean {
  let count = 0;
  for (const descriptor of line) {
    if (!isSpacer(descriptor)) {
      count++;
      if (count > 1) {
        return false;
      }
    }
  }
  return count === 1;
}

function spacerCell(descriptor: WidgetDescriptor, priority: number): TextCell {
  return {
    kind: "text",
    descriptor,
    priority,
    spacer: true,
    text: [],
    base: {},
    width: 0,
  };
}

function foldNewlines(spans: StyledText, frame: Frame): StyledText {
  return spans.map((span) => {
    const replaced = span.text.split("\n").join(frame.delimiter);
    // Raw spans come only from `commandRunner`, whose output folds newlines into spaces first,
    // so the raw arm is never taken.
    return span.kind === "raw" ? raw(replaced) : text(replaced, span.style);
  });
}

function buildTextCell(
  descriptor: WidgetDescriptor,
  priority: number,
  rendered: RenderedCell,
  frame: Frame,
  canExpand: boolean,
): TextCell | null {
  const rawWidth = styledWidth(rendered.text);
  if (rawWidth === 0) {
    return null;
  }
  let spans = resolveJoins(rendered.text, frame);
  let width = spans === rendered.text ? rawWidth : styledWidth(spans);
  if (!canExpand && spans.some((span) => span.text.includes("\n"))) {
    spans = foldNewlines(spans, frame);
    width = styledWidth(spans);
  }
  return {
    kind: "text",
    descriptor,
    priority,
    spacer: false,
    text: spans,
    base: rendered.base,
    width,
  };
}

function stageLine<Ctx, Need>(
  line: LineWidgets,
  ctx: Ctx,
  frame: Frame,
  vocabulary: Vocabulary<Ctx, Need>,
): StagedLine<Need> {
  const canExpand = expandable(line);
  const cells: Array<Cell<Need>> = [];
  for (const descriptor of line) {
    const priority = vocabulary.priority(descriptor);
    if (isSpacer(descriptor)) {
      cells.push(spacerCell(descriptor, priority));
      continue;
    }
    const needs = vocabulary.defer?.(descriptor, ctx);
    if (needs && needs.length > 0) {
      cells.push({ kind: "deferred", descriptor, priority, spacer: false, needs });
      continue;
    }
    const cell = buildTextCell(
      descriptor,
      priority,
      vocabulary.render(descriptor, ctx),
      frame,
      canExpand,
    );
    if (cell !== null) {
      cells.push(cell);
    }
  }
  return { cells, canExpand };
}

/**
 * Resolve a staged line to text cells.
 *
 * `resolved` is null while planning, where a deferred cell stands one column so the line can be
 * degraded without guessing what it will say. Once the readings are in, a deferred cell renders if
 * every reading it named arrived, and is dropped if any did not: planning already decided that
 * cell was expendable, and re-admitting it here would spend width the plan did not budget.
 */
function materialize<Ctx, Need>(
  staged: StagedLine<Need>,
  ctx: Ctx,
  frame: Frame,
  vocabulary: Vocabulary<Ctx, Need>,
  resolved: ReadonlySet<Need> | null,
): Array<StagedText> {
  const cells: Array<StagedText> = [];
  for (const [source, cell] of staged.cells.entries()) {
    if (cell.kind === "deferred") {
      if (!resolved) {
        cells.push({
          kind: "text",
          source,
          descriptor: cell.descriptor,
          priority: cell.priority,
          spacer: false,
          text: [text(DEFERRED_MINIMUM_TEXT)],
          base: {},
          width: 1,
        });
      } else if (cell.needs.every((need) => resolved.has(need))) {
        const rendered = buildTextCell(
          cell.descriptor,
          cell.priority,
          vocabulary.render(cell.descriptor, ctx),
          frame,
          staged.canExpand,
        );
        if (rendered !== null) {
          cells.push({ ...rendered, source });
        }
      }
      continue;
    }
    cells.push({ ...cell, source });
  }
  return cells;
}

function withDropMarker(spans: StyledText, frame: Frame): StyledText {
  return spans.length > 0 ? concat(spans, text(" "), frame.marker) : frame.marker;
}

/**
 * Can a frame hold one column of a cut cell beside the drop marker? A frame of one or two columns
 * cannot, so there a drop charges no marker and the cut cell's own ellipsis says something is missing.
 */
function markerFits(frame: Frame): boolean {
  return frame.width - DROP_MARKER_WIDTH >= 1;
}

/**
 * A line that lost everything is worth no terminal row, unless the user asked to keep the loss.
 * Where the marker does not fit beside a cut cell, a line with width keeps its cut and no marker,
 * and a line with no width is the marker alone.
 */
function finishDegraded(spans: StyledText, frame: Frame): StyledText {
  const empty = styledWidth(spans) === 0;
  if (empty && frame.omitMarkerOnlyLines) {
    return [];
  }
  if (!markerFits(frame)) {
    return empty ? frame.marker : spans;
  }
  return withDropMarker(spans, frame);
}

interface DegradedLine<Placed extends TextCell> {
  readonly text: StyledText;
  /** The cells still on the line, so a second pass can start where the first one stopped. */
  readonly retained: ReadonlyArray<Placed>;
}

/** A line fitted to the frame: the rows it prints, and the cells still on it. */
interface FittedLine<Placed extends TextCell> {
  /** One row for an ordinary line, one per line of a stacked cell. */
  readonly rows: ReadonlyArray<StyledText>;
  readonly retained: ReadonlyArray<Placed>;
}

/**
 * Fit one materialized line to the frame, as one row or, for a stacked cell, one row per line.
 *
 * A stacked cell is the one widget of an expandable line, holding newlines. Each of its lines is
 * laid out as a one-line cell is: beside the line's spacers and through {@link degrade}, so a flex
 * spacer places every line as it places a one-entry widget, each row closes its own style before
 * the next begins, and a line too wide for the frame is cut with the truncation ellipsis, under
 * powerline or not. A blank line stays blank rather than drawing a spacer's padding or
 * a cap around nothing.
 */
function fitLine<Placed extends TextCell>(
  cells: ReadonlyArray<Placed>,
  frame: Frame,
  canExpand: boolean,
): FittedLine<Placed> {
  const index = canExpand ? cells.findIndex((cell) => !cell.spacer) : -1;
  const stacked = cells[index];
  if (!stacked?.text.some((span) => span.text.includes("\n"))) {
    const degraded = degrade(cells, frame);
    return { rows: [degraded.text], retained: degraded.retained };
  }
  const rows = splitLines(stacked.text).map((line) => {
    const lineWidth = styledWidth(line);
    return lineWidth === 0
      ? []
      : degrade(
          cells.map((cell, at) =>
            at === index ? { ...stacked, text: line, width: lineWidth } : cell,
          ),
          frame,
        ).text;
  });
  return { rows, retained: [stacked] };
}

/** Split spans at their newlines, one span list per output line, keeping each piece's style. */
function splitLines(spans: StyledText): Array<Array<Span>> {
  let line: Array<Span> = [];
  const lines: Array<Array<Span>> = [line];
  for (const span of spans) {
    const pieces = span.text.split("\n");
    for (const [index, piece] of pieces.entries()) {
      if (index > 0) {
        line = [];
        lines.push(line);
      }
      if (piece === "") {
        continue;
      }
      // Raw spans come only from `commandRunner`, whose output folds newlines into spaces first, so
      // the raw arm is never taken.
      line.push(span.kind === "raw" ? raw(piece) : text(piece, span.style));
    }
  }
  return lines;
}

/** Which retained cell has the lowest priority and may be dropped next? Spacers are never dropped. */
interface PlainFit {
  readonly fits: boolean;
  readonly survivorCount: number;
}

function lowestPriorityCellIndex(cells: ReadonlyArray<TextCell>): number {
  let lowestIndex = -1;
  let lowestPriority = Infinity;
  for (const [index, cell] of cells.entries()) {
    if (!cell.spacer && cell.priority < lowestPriority) {
      lowestPriority = cell.priority;
      lowestIndex = index;
    }
  }
  return lowestIndex;
}

/**
 * Arithmetic fit check for non-Powerline lines using pre-measured cell widths.
 * Mirrors {@link composeSpans} exactly without allocating intermediate span arrays per drop.
 */
function measurePlainFit(
  cells: ReadonlyArray<TextCell>,
  budgetWidth: number,
  separatorWidth: number,
): PlainFit {
  let survivorCount = 0;
  let totalCellWidth = 0;
  let runCellCount = 0;
  let contentWidth = 0;
  let lastActiveRun = -1;
  let currentRun = 0;
  for (const cell of cells) {
    if (cell.spacer) {
      currentRun++;
      runCellCount = 0;
      continue;
    }
    const w = cellWidth(cell);
    survivorCount++;
    totalCellWidth += w;
    if (runCellCount > 0) {
      contentWidth += separatorWidth;
    }
    runCellCount++;
    contentWidth += w;
    lastActiveRun = currentRun;
  }
  if (survivorCount === 0) {
    return { fits: 0 <= budgetWidth, survivorCount: 0 };
  }
  const gapCount = lastActiveRun;
  if (gapCount > 0 && budgetWidth - contentWidth >= gapCount) {
    return { fits: true, survivorCount };
  }
  const collapsedWidth = totalCellWidth + (survivorCount - 1) * separatorWidth;
  return { fits: collapsedWidth <= budgetWidth, survivorCount };
}

function degrade<Placed extends TextCell>(
  cells: ReadonlyArray<Placed>,
  frame: Frame,
): DegradedLine<Placed> {
  // A newline is unreachable here by construction: `buildTextCell` rewrites a non-expanding
  // multiline cell's newlines to the frame delimiter, and `fitLine` splits an expanding one.
  // Two budgets, resolved once: the whole width, and the width less the marker that a drop makes
  // mandatory. A line that overflows by exactly the marker has not fit.
  const whole = frame;
  const droppedWidth = markerFits(frame) ? frame.width - DROP_MARKER_WIDTH : frame.width;
  const droppedBudget: Frame =
    droppedWidth === whole.width ? whole : { ...frame, width: droppedWidth };
  const separatorWidth = frame.powerline ? 0 : (frame.separatorWidth ?? columns(frame.separator));
  const active = [...cells];
  let dropped = false;

  const finish = (spans: StyledText): DegradedLine<Placed> => ({
    text: dropped ? finishDegraded(spans, frame) : spans,
    retained: active,
  });

  while (active.length > 0) {
    const budget = dropped ? droppedBudget : whole;
    if (!frame.powerline) {
      const { fits, survivorCount } = measurePlainFit(active, budget.width, separatorWidth);
      if (fits) {
        return finish(survivorCount === 0 ? [] : composeSpans(active, budget));
      }
      if (frame.overflow === "truncate" && survivorCount === 1) {
        return finish(
          truncateSpans(composeSpans(active, budget), budget.width, TRUNCATION_ELLIPSIS),
        );
      }
    } else {
      const candidate = composeSpans(active, budget);
      if (styledWidth(candidate) <= budget.width) {
        return finish(candidate);
      }
      const survivors = active.filter((cell) => !cell.spacer);
      const sole = survivors[0];
      if (frame.overflow === "truncate" && survivors.length === 1 && sole !== undefined) {
        // A line too wide for its one cell has already collapsed its spacers into a forward run, so
        // its only chrome is that run's closing cap, which a cut would take with the text's last
        // column. Dropping the caps first keeps every column of text that has room.
        const uncapped = frame.powerline.segment({ text: sole.text, base: sole.base });
        const fitted =
          styledWidth(uncapped) <= budget.width
            ? uncapped
            : truncateSpans(candidate, budget.width, TRUNCATION_ELLIPSIS);
        return finish(fitted);
      }
    }

    // A line of spacers alone composes to nothing and has already fit, so a line still too wide
    // holds at least one cell that can go.
    active.splice(lowestPriorityCellIndex(active), 1);
    dropped = true;
  }

  return finish([]);
}

type PlannedLine<Need> =
  /** Nothing on this line was waiting, so its final spans can be reused without re-rendering. */
  | { readonly kind: "final"; readonly rows: ReadonlyArray<StyledText> }
  /** A surviving cell is still waiting; this line is degraded again once the readings land. */
  | { readonly kind: "pending"; readonly staged: StagedLine<Need> };

/**
 * Render one line directly for a vocabulary with no deferral (e.g. `TASK_VOCABULARY`).
 *
 * Shares {@link expandable}, {@link buildTextCell}, and {@link fitLine} with `planLines` while
 * skipping the deferral `Set`, `StagedLine`, and `materialize` copy.
 */
export function renderLine<Ctx>(
  line: LineWidgets,
  ctx: Ctx,
  frame: Frame,
  vocabulary: Vocabulary<Ctx, never>,
): string {
  const canExpand = expandable(line);
  const cells: Array<TextCell> = [];
  for (const descriptor of line) {
    const priority = vocabulary.priority(descriptor);
    if (isSpacer(descriptor)) {
      cells.push(spacerCell(descriptor, priority));
      continue;
    }
    const cell = buildTextCell(
      descriptor,
      priority,
      vocabulary.render(descriptor, ctx),
      frame,
      canExpand,
    );
    if (cell !== null) {
      cells.push(cell);
    }
  }
  const rows = fitLine(cells, frame, canExpand).rows;
  if (rows.length === 1 && rows[0] !== undefined) {
    return protectLeadingWhitespace(serialize(rows[0], frame.color));
  }
  return rows.map((row) => protectLeadingWhitespace(serialize(row, frame.color))).join("\n");
}

export function planLines<Ctx, Need = never>(
  lines: ReadonlyArray<LineWidgets>,
  ctx: Ctx,
  frame: Frame,
  vocabulary: Vocabulary<Ctx, Need>,
): LinePlan<Ctx, Need> {
  const needs = new Set<Need>();
  const planned: Array<PlannedLine<Need>> = lines.map((line) => {
    const staged = stageLine(line, ctx, frame, vocabulary);
    const conservative = materialize(staged, ctx, frame, vocabulary, null);
    const degraded = fitLine(conservative, frame, staged.canExpand);

    // An unresolved sole widget may authoritatively expand into multiple independently fitted
    // lines. Its one-column placeholder cannot model that path when single-line chrome such as a
    // powerline cap consumes extra width, so it is never definitely invisible during planning.
    const survivors = staged.canExpand
      ? staged.cells
      : degraded.retained.map((kept) => staged.cells[kept.source]);
    let waiting = false;
    for (const cell of survivors) {
      if (cell?.kind !== "deferred") {
        continue;
      }
      waiting = true;
      for (const need of cell.needs) {
        needs.add(need);
      }
    }
    return waiting ? { kind: "pending", staged } : { kind: "final", rows: degraded.rows };
  });

  return {
    needs,
    finish(finalContext) {
      const texts: Array<string> = [];
      for (const line of planned) {
        const rows =
          line.kind === "final"
            ? line.rows
            : fitLine(
                materialize(line.staged, finalContext, frame, vocabulary, needs),
                frame,
                line.staged.canExpand,
              ).rows;
        const text = rows
          // Each row is serialized on its own, so its style closes before the newline, and is
          // protected on its own, so a right-aligned stacked line keeps its padding too.
          .map((row) => protectLeadingWhitespace(serialize(row, frame.color)))
          .join("\n");
        if (text !== "") {
          texts.push(text);
        }
      }
      return texts.join("\n");
    },
  };
}
