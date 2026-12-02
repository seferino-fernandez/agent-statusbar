import type { Config, WidgetDescriptor } from "../config/types";
import { iconsEnabled } from "../themes/icons";
import type { IconSlot } from "../themes/slots";
import { widgetTone } from "./define";
import { detailSpanner } from "./emphasis";
import type { CellHelpers, DetailSpanner, GlyphLookup, WidgetRenderContext } from "./types";

/** The fields a caller supplies; the inline budget is the factory's to create. */
type WidgetRenderContextFields = Omit<WidgetRenderContext, "inlineBudget">;

/**
 * Builds the one render context a render passes down.
 *
 * Every call starts a fresh inline budget, so one render's blocking command widgets share one
 * deadline and the next render gets its own. The copies carry the same budget object, and the
 * same `readingStore` accessor the caller supplied.
 */
export function createWidgetRenderContext(fields: WidgetRenderContextFields): WidgetRenderContext {
  return {
    ...fields,
    inlineBudget: { deadlineMs: undefined },
  };
}

/**
 * The one glyph rule, bound to one descriptor.
 *
 * `icon = false` withholds every glyph the widget would draw, slot and literal run alike, on every
 * widget, so the option cannot be inert on one widget and honoured on the next. The pack is the
 * other half: an empty slot draws nothing, and an all-empty pack (`icons = "none"`) turns the
 * literal runs off too. `icon = true` asks for nothing more than the default: it cannot put a
 * glyph back that the pack has emptied.
 */
function glyphLookup(widget: WidgetDescriptor, config: Config): GlyphLookup {
  const withheld = widget.icon === false;
  const icons = config.theme.icons;
  const lookup = (slot: IconSlot): string => (withheld ? "" : (icons[slot] ?? ""));
  return Object.assign(lookup, { on: !withheld && iconsEnabled(config.theme) });
}

/**
 * The detail spanner, built on its first use. Many cells never draw a detail tier, and no task-row
 * cell can, so a cell pays for the colour lookup only when its renderer asks for the tier.
 */
function lazyDetail(widget: WidgetDescriptor, config: Config): DetailSpanner {
  let spanner: DetailSpanner | undefined;
  const resolve = (): DetailSpanner => (spanner ??= detailSpanner(widget, config));
  return Object.assign((text: string) => resolve()(text), { join: () => resolve().join() });
}

/**
 * The helpers one cell's renderer is handed, bound to that cell's descriptor and the render's
 * config.
 */
function cellHelpers(widget: WidgetDescriptor, config: Config): CellHelpers {
  return {
    glyph: glyphLookup(widget, config),
    detail: lazyDetail(widget, config),
    tone: widgetTone(widget, config),
  };
}

/**
 * A render context as one cell's renderer sees it: the same facts, with the helpers bound to
 * `widget`.
 *
 * The vocabulary builder calls this for every cell it renders (`src/widgets/vocabulary.ts`), for the
 * HUD's context and the task row's alike. It reads `ctx.config` at that moment, so a context the
 * config-fallback path has already copied with a different config binds to that one.
 */
export function forCell<Ctx extends { readonly config: Config }>(
  ctx: Ctx,
  widget: WidgetDescriptor,
): Ctx & CellHelpers {
  return { ...ctx, ...cellHelpers(widget, ctx.config) };
}
