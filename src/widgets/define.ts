/**
 * `defineWidget`: the whole interface a widget has to implement.
 *
 * A definition states all of a widget once (renderer, the readings it needs, theme slot, icon
 * slot, option grammar), so no two places can disagree about it. `assembleCatalog` then checks
 * the statements against each other (a need with no collector, a slot that does not exist, two
 * widgets claiming the same name or the same slot) and freezes the result. Nothing can add a
 * widget after module load.
 */

import type { AuthInfo } from "../providers/auth";
import { paints } from "../text/color";
import type { Color } from "../text/color";
import type { WidgetDescriptor } from "../config/types";
import { descriptorColor } from "../config/colorTokens";
import type { ColorTokenSource } from "../config/colorTokens";
import type { GitStatus } from "../workspace/gitStatus";
import type { Activity, SessionInfo, SessionMeta } from "../session/types";
import type { HudSnapshot } from "../providers/snapshot";
import type { TextStyle } from "../text/styled";
import type { IconSlot, ThemeSlot } from "../themes/slots";
import type { WorkspaceInfo } from "../workspace/workspaceContext";
import type { Tone, WidgetRenderer } from "./types";

/**
 * Everything a render can be given that is not already in the payload.
 *
 * One key per reading, and the key is the need's name: `WidgetDataNeed` is `keyof` this, so a
 * widget cannot ask for a reading that has no place to arrive, and `COLLECTORS`
 * (`src/providers/collectors.ts`) cannot omit one that a widget can ask for.
 */
export interface WidgetReadings {
  activity?: Activity;
  session?: SessionInfo;
  /** Transcript-derived session metadata (`permissionMode`, `sessionName`, `outputTokensPerSec`). */
  sessionMeta?: SessionMeta;
  workspace?: WorkspaceInfo;
  gitBranch?: string;
  gitStatus?: GitStatus | null;
  /** The signed-in account: Claude's from its local configuration, Antigravity's from its payload. */
  account?: AuthInfo | null;
}

/**
 * Name of one reading a widget can request from the provider registry. The vocabulary is derived
 * from {@link WidgetReadings}, keeping the request name tied to the field where its value arrives.
 */
export type WidgetDataNeed = keyof WidgetReadings;

/**
 * Runtime allow-list used when catalog assembly checks a widget's declared readings.
 *
 * Every entry must be a {@link WidgetDataNeed}, and the assertion below makes the converse hold
 * too, so the list cannot fall behind {@link WidgetReadings}; the collector table is independently
 * typed to provide every key in that vocabulary.
 */
export const WIDGET_DATA_NEEDS = [
  "activity",
  "session",
  "sessionMeta",
  "workspace",
  "gitBranch",
  "gitStatus",
  "account",
] as const satisfies ReadonlyArray<WidgetDataNeed>;

/** Compile-time proof that `WIDGET_DATA_NEEDS` omits nothing `WidgetReadings` declares. */
const _everyWidgetReadingIsListed: Exclude<
  WidgetDataNeed,
  (typeof WIDGET_DATA_NEEDS)[number]
> extends never
  ? true
  : false = true;

/**
 * What a widget needs collected, either flatly or as a function of what it has been asked to draw.
 *
 * The resolver sees the descriptor and the snapshot and nothing else. It deliberately cannot see
 * `Config`: a widget renders because it is in the grid, so no setting elsewhere in the file gets
 * to withhold a reading the grid already asked for.
 */
type WidgetNeedResolver = (
  widget: WidgetDescriptor,
  snapshot?: HudSnapshot,
) => ReadonlyArray<WidgetDataNeed>;

/**
 * Static or descriptor-dependent declaration of readings required by a widget.
 * {@link defineWidget} normalizes either form to a resolver so catalog planning has one calling
 * convention.
 */
type WidgetNeeds = ReadonlyArray<WidgetDataNeed> | WidgetNeedResolver;

/**
 * Override for a shared invalid-option diagnostic. A literal is reused verbatim; a function
 * receives the offending value as a string to produce value-specific prose.
 */
export type OptionMessage = string | ((value: string) => string);

/**
 * One descriptor option's grammar, as its own widget states it.
 *
 * `doc` and `default` feed generated documentation, while `kind`, numeric constraints, `members`,
 * and `message` supply the per-widget validation rules.
 */
export type WidgetOptionSpec =
  | { readonly kind: "boolean"; readonly default?: boolean; readonly doc: string }
  | {
      readonly kind: "number";
      readonly min?: number;
      readonly max?: number;
      readonly integer?: boolean;
      readonly default?: number;
      readonly doc: string;
    }
  | { readonly kind: "string"; readonly default?: string; readonly doc: string }
  | {
      readonly kind: "enum";
      readonly members: ReadonlyArray<string>;
      readonly default?: string;
      readonly doc: string;
      /** Exact diagnostic prose. Absent, the shared `<type> widget '<field>' must be ...` form. */
      readonly message?: OptionMessage;
    }
  | {
      readonly kind: "string-array";
      readonly members?: ReadonlyArray<string>;
      readonly doc: string;
      readonly message?: OptionMessage;
    };

/**
 * A widget's descriptor-option grammar keyed by field name. Configuration validation and
 * generated option documentation both consume this table from the catalog definition.
 */
type WidgetOptions = Readonly<Record<string, WidgetOptionSpec>>;

/**
 * Cross-field validator run for a complete descriptor after its individual options are checked.
 * It reports one path and message or no finding; widget-default fragments deliberately skip it.
 */
type WidgetOptionCheck = (
  descriptor: WidgetDescriptor,
) => { readonly path: string; readonly message: string } | null;

/**
 * Author-facing declaration accepted by {@link defineWidget}. It keeps rendering, data needs,
 * option grammar, styling, and owned theme/icon slots together without registering global state.
 */
interface WidgetDefinitionInput {
  readonly type: string;
  readonly render: WidgetRenderer;
  /**
   * The theme token this widget draws in when the descriptor does not say: `"detail"`, `"muted"`,
   * the widget's own slot. The lowest of the three colour levels, stated once here instead
   * of restated as `widget.fg || theme.<token>` at the end of every renderer. A colour a widget
   * always draws is declared here and never painted on a span: a span's own colour would outrank
   * the descriptor's `fg`. A colour that depends on state is a tone (`ctx.tone`) instead.
   */
  readonly color?: ThemeSlot;
  /** Defaults to `[]`: a widget that reads only the payload needs nothing collected. */
  readonly needs?: WidgetNeeds;
  /** Degradation-order priority. Defaults to {@link DEFAULT_WIDGET_PRIORITY}. */
  readonly priority?: number;
  readonly options?: WidgetOptions;
  /** Colour slots this widget owns. A slot has at most one owner across the whole catalog. */
  readonly slots?: ReadonlyArray<ThemeSlot>;
  /** Icon slots this widget owns, under the same one-owner rule. */
  readonly icons?: ReadonlyArray<IconSlot>;
  readonly check?: WidgetOptionCheck;
}

/**
 * Normalized widget contract consumed by catalog assembly and the compositor. Needs are always a
 * resolver, priority always has a value, and options plus theme/icon slot lists are always present;
 * the renderer and default color token remain available for span rendering and base styling.
 */
export interface WidgetDefinition {
  readonly type: string;
  readonly render: WidgetRenderer;
  /** The widget's default colour, as a theme token name. See {@link WidgetDefinitionInput.color}. */
  readonly color?: ThemeSlot;
  readonly needs: WidgetNeedResolver;
  readonly priority: number;
  readonly options: WidgetOptions;
  readonly slots: ReadonlyArray<ThemeSlot>;
  readonly icons: ReadonlyArray<IconSlot>;
  readonly check?: WidgetOptionCheck;
}

/** Priority a widget gets in the layout's degradation order when its definition is silent on it. */
export const DEFAULT_WIDGET_PRIORITY = 50;

/**
 * Every production catalog entry is created through this function. It states one widget completely
 * and normalizes it for catalog assembly and composition.
 *
 * The frozen result gives the catalog a callable needs resolver and present, frozen option,
 * theme-slot, and icon-slot collections; assembly then validates collectors and exclusive slot
 * ownership. It gives the compositor a renderer plus the optional theme-token color. The
 * catalog resolves that token as the lowest colour level, a renderer's state tone
 * ({@link widgetTone}) sits over it, and the descriptor's `fg` over both, through
 * {@link widgetBaseStyle}.
 *
 * This function does not register the result. Assembly remains responsible for producing a
 * catalog, so catalog files have no registration side effects and tests can assemble isolated
 * catalogs.
 */
export function defineWidget(input: WidgetDefinitionInput): WidgetDefinition {
  const declared = input.needs ?? [];
  const needs: WidgetNeedResolver = typeof declared === "function" ? declared : () => declared;
  return Object.freeze({
    type: input.type,
    render: input.render,
    color: input.color,
    needs,
    priority: input.priority ?? DEFAULT_WIDGET_PRIORITY,
    options: Object.freeze(input.options ?? {}),
    slots: Object.freeze(input.slots ?? []),
    icons: Object.freeze(input.icons ?? []),
    check: input.check,
  });
}

/**
 * Read-only widget lookup produced by catalog assembly. Definitions are keyed by normalized type;
 * assembly rejects duplicate types, invalid or multiply owned slots, and unsupported static needs
 * before freezing the lookup.
 */
export type WidgetCatalog = Readonly<Record<string, WidgetDefinition>>;

/**
 * The base style the engine paints under a widget's spans.
 *
 * The widget default and descriptor colour levels, resolved in one place instead of at the end of
 * forty renderers: the widget's declared colour, already looked up in the active theme by the
 * caller that holds it, and the descriptor's own styling over the top. `fg` is the only field a
 * widget declares a default for, because a widget states what colour it *means* and a background
 * is a decoration only a grid author is in a position to want. The descriptor's `fg` and `bg` are
 * resolved against `colors`, the render's merged palette and theme, so a `palette.` or `theme.`
 * reference lands here as the value it names.
 *
 * The level between those two, a state tone, is {@link widgetTone}: a toned span carries its own
 * colour only while the descriptor has none, so the base's `fg` is what reaches it otherwise. The
 * detail tier is not a tone; it answers to `detail_fg` (`src/widgets/emphasis.ts`).
 *
 * `bold` and `italic` are the only attributes carried over. `dim` and `underline` are part of
 * the style vocabulary the serializer emits ({@link TextStyle}), but neither is spelt in the
 * descriptor grammar (`src/config/types.ts WidgetDescriptor`), so no descriptor can ask for one
 * and the base style never sets either.
 */
const NO_TONE: Tone = () => undefined;
const DIRECT_TONE: Tone = (color) => ({ fg: color });

export function widgetBaseStyle(
  widget: WidgetDescriptor,
  declared: Color | undefined,
  colors: ColorTokenSource,
  resolvedFg?: Color | null,
): TextStyle {
  const base: TextStyle = {};
  const authoredFg =
    resolvedFg === undefined ? descriptorColor(widget.fg, colors) : (resolvedFg ?? undefined);
  const fg = authoredFg ?? (paints(declared) ? declared : undefined);
  if (fg !== undefined) {
    base.fg = fg;
  }
  const bg = descriptorColor(widget.bg, colors);
  if (bg !== undefined) {
    base.bg = bg;
  }
  if (widget.bold) {
    base.bold = true;
  }
  if (widget.italic) {
    base.italic = true;
  }
  return base;
}

/**
 * The middle colour level, bound to one descriptor: a renderer's state colour for a span,
 * over the widget's declared default and under the descriptor's `fg`.
 *
 * An authored `fg` replaces every state and level colour the widget would choose, so the tone
 * answers no style at all and the span takes {@link widgetBaseStyle}'s `fg` like any other.
 * "Authored" is the same `descriptorColor` reading `widgetBaseStyle` makes, so the two cannot
 * disagree about whether a descriptor said a colour. No renderer reads the descriptor's `fg`; this
 * is the one that does.
 */
export function widgetTone(
  widget: WidgetDescriptor,
  colors: ColorTokenSource,
  resolvedFg?: Color | null,
): Tone {
  const fg =
    resolvedFg === undefined ? descriptorColor(widget.fg, colors) : (resolvedFg ?? undefined);
  return fg !== undefined ? NO_TONE : DIRECT_TONE;
}
