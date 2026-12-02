import type { Color } from "../text/color";
import type { Config, WidgetDescriptor } from "../config/types";
import type { PlatformRuntime } from "../platform/platformRuntime";
import type { ReadingStore } from "../readings/registry";
import type { HudSnapshot } from "../providers/snapshot";
import type { Span, StyledText, TextStyle } from "../text/styled";
import type { IconSlot } from "../themes/slots";
import type { WidgetReadings } from "./define";

/** Marks a run as the detail tier. Returns a plain span when the tier is collapsed. */
export interface DetailSpanner {
  (text: string): Span;
  /**
   * A join between two facts in this widget's cell, in the detail tier. The LayoutEngine spells it
   * as the frame's delimiter; the widget only says where it goes.
   */
  join(): Span;
}

/**
 * The one inline-run budget every blocking `command` and `script` widget in a render shares. See
 * `RENDER_INLINE_BUDGET_MS` (`src/widgets/commandRunner.ts`).
 *
 * It is an object rather than a number so that the spread copies ProviderRegistry makes of a
 * context all carry the same budget and spend from it.
 */
interface InlineBudget {
  /** Runtime-clock epoch milliseconds at which inline runs must have ended. Unset until the first one. */
  deadlineMs: number | undefined;
}

/**
 * This cell's glyphs, already bound to its descriptor. The one place a renderer asks whether a
 * glyph is drawn.
 *
 * Called with a slot it is that slot's glyph, or "" when the descriptor says `icon = false` or the
 * active pack spells the slot empty. A renderer that has a text form for a glyph-bearing label
 * selects on that result, so a theme that blanks one slot still gets a readable label.
 *
 * `on` answers the same question for the literal glyph runs that belong to no slot (`◐`, `✓`,
 * `⚠`, `▸`, a task's status glyph): false when the descriptor says `icon = false`, or when the pack
 * renders no glyph at all (`icons = "none"`), which is the user saying the terminal gets none.
 */
export interface GlyphLookup {
  (slot: IconSlot): string;
  readonly on: boolean;
}

/**
 * A state colour for one span (busy, needs input, a warning, a bar's level, a counter's own
 * colour) as the style to give that span.
 *
 * It is the middle of the three colour levels, over the widget's declared default and under
 * the descriptor's `fg`. The helper is bound to the cell's descriptor and answers no style when
 * the descriptor authored an `fg`, so a renderer states the tone and never reads `fg` to decide.
 */
export type Tone = (color: Color) => TextStyle | undefined;

/**
 * The helpers a vocabulary binds to one cell's descriptor before it calls the renderer.
 *
 * Bound per cell rather than handed the descriptor at each call, so no renderer can forget to pass
 * it and no renderer restates the rule: whether a glyph is drawn, which detail tier applies, and
 * whether a state colour survives the descriptor's own `fg` are each answered once, in
 * `src/widgets/context.ts` and `src/widgets/define.ts`.
 */
export interface CellHelpers {
  readonly glyph: GlyphLookup;
  /** This descriptor's detail-tier span builder. See `src/widgets/emphasis.ts`. */
  readonly detail: DetailSpanner;
  readonly tone: Tone;
}

/**
 * Everything a render is given, before any one cell.
 *
 * Readings arrive under one `readings` field rather than as hoisted siblings: the shape is
 * `WidgetReadings`, the same shape `COLLECTORS` fills, so a new reading is one key in one place
 * instead of a field here, a field on the collector's result, and a hoist between them.
 *
 * It carries facts only. The per-cell helpers are added by the vocabulary when it renders a cell
 * (`WidgetCellContext`), so the spread copies ProviderRegistry makes of this context have nothing
 * bound to copy.
 */
export interface WidgetRenderContext {
  snapshot: HudSnapshot;
  config: Config;
  /** Readings collected once by ProviderRegistry for the needs this render's grid declared. */
  readings: WidgetReadings;
  /** Provider-resolved wall clock, captured once for the entire render. */
  now: Date;
  /** Provider-normalized working directory for this render. */
  cwd: string;
  /** Provider runtime used for environment-backed widget data. */
  runtime: PlatformRuntime;
  /** This render's shared inline-run budget, created fresh by `createWidgetRenderContext`. */
  inlineBudget: InlineBudget;
  /**
   * This render's one `ReadingStore`, on the render clock, built on first call. The registry hands
   * the collectors the same function, so a widget and a collector read one store. A function, not a
   * getter: a spread copy of the context copies the reference and builds nothing.
   */
  readingStore: () => ReadingStore;
}

/** What one HUD widget renders against: the render's context and the helpers bound to its cell. */
export type WidgetCellContext = WidgetRenderContext & CellHelpers;

/** What a widget renders: spans whose terminal styling is applied at the line boundary. */
export type WidgetRenderer = (widget: WidgetDescriptor, ctx: WidgetCellContext) => StyledText;
