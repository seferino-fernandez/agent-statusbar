import { defaultConfig } from "../../src/config/cascade";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { memoizeReadingStore } from "../../src/readings/store";
import { ICON_PACKS } from "../../src/themes/icons";
import { createWidgetRenderContext } from "../../src/widgets/context";
import type { Config } from "../../src/config/types";
import type { WidgetRenderContext } from "../../src/widgets/types";

/**
 * A copy of `config` with icons off, by selecting a pack that renders no glyphs: the only way a
 * user can turn them off, so a suite that wants the text fallbacks says it the same way
 * `theme = { icons = "none" }` does.
 *
 * Copies `theme` rather than assigning into it. Callers reach this helper as
 * `withoutIcons({ ...config })`, and that spread is shallow: writing `config.theme.icons` would
 * reach straight back through the shared `theme` and empty the caller's pack too, so a suite
 * comparing an icons-on render against an icons-off one would silently compare two icons-off
 * renders.
 */
export function withoutIcons<T extends Config>(config: T): T {
  return { ...config, theme: { ...config.theme, icons: { ...ICON_PACKS.none } } };
}

/**
 * {@link makeWidgetCtx}'s render clock when none is given. A test that normalizes a payload for that
 * context passes this to `createSnapshot`, so snapshot and widgets share one clock as in a render.
 */
export const WIDGET_CTX_NOW = new Date("2026-08-08T12:00:00.000Z");

/**
 * Builds a render context through the same factory the ProviderRegistry uses.
 *
 * Going through `createWidgetRenderContext` rather than a literal is deliberate: it is the shape
 * production renders against, inline budget included. The per-cell helpers (`glyph`, `detail`,
 * `tone`) are not on it; the vocabulary binds them per cell, so render through `renderWidgetSpans`
 * or `forCell` rather than calling a renderer with this context directly.
 */
export function makeWidgetCtx(overrides: Partial<WidgetRenderContext> = {}): WidgetRenderContext {
  const now = overrides.now ?? WIDGET_CTX_NOW;
  const runtime = overrides.runtime ?? new MockPlatformRuntime();
  return createWidgetRenderContext({
    snapshot: {},
    config: defaultConfig(),
    readings: {},
    cwd: "",
    // The registry's accessor, on the context's own clock, unless the caller brings one.
    readingStore: memoizeReadingStore(runtime, now),
    ...overrides,
    now,
    runtime,
  });
}
