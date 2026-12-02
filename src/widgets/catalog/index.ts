/**
 * The catalog: every widget this build has, assembled once and frozen.
 *
 * A widget exists because a file in this directory exports a `defineWidget` call and this module
 * imports it: those are the only two edits adding one requires. Assembly happens at module load,
 * so by the time anything can ask for a widget the answer is already fixed, and by the time a test
 * runs there is nothing left to mutate.
 *
 * Import direction: catalog files depend on `../../themes/slots` (a leaf enumeration) and never
 * on the ThemeEngine, and no themes module imports the catalog. The slot-claim check below is
 * therefore a one-way read of an enumeration, not a cycle.
 */

import added_dirs from "./added_dirs";
import agent_name from "./agent_name";
import auth from "./auth";
import battery from "./battery";
import cache from "./cache";
import command from "./command";
import compactions from "./compactions";
import counters from "./counters";
import flags from "./flags";
import host_info from "./host_info";
import lines_changed from "./lines_changed";
import mcp from "./mcp";
import output_style from "./output_style";
import pr from "./pr";
import repo from "./repo";
import sandbox from "./sandbox";
import script from "./script";
import session_name from "./session_name";
import skills from "./skills";
import system_load from "./system_load";
import text from "./text";
import time from "./time";
import token_speed from "./token_speed";
import tool_confirmation from "./tool_confirmation";
import version from "./version";
import worktree from "./worktree";
import {
  CORE_CATALOG_FILES,
  assembleCatalog,
  buildHudVocabulary,
  layoutDataNeedsFor,
} from "./core";

import type { WidgetCatalog, WidgetDataNeed, WidgetDefinition } from "../define";
import type { WidgetDescriptor } from "../../config/types";
import type { HudSnapshot } from "../../providers/snapshot";
import type { Vocabulary } from "../../statusline/layout";
import { serialize, withBase } from "../../text/styled";
import type { StyledText } from "../../text/styled";
import type { WidgetRenderContext, WidgetRenderer } from "../types";
import { lookupWidget, renderCell } from "../vocabulary";

export { assembleCatalog };

/** Every catalog file, in one list. The only place a widget's name appears outside its own file. */
export const CATALOG_FILES: ReadonlyArray<WidgetDefinition> = [
  ...CORE_CATALOG_FILES,
  added_dirs,
  agent_name,
  auth,
  battery,
  cache,
  command,
  compactions,
  counters,
  flags,
  host_info,
  lines_changed,
  mcp,
  output_style,
  pr,
  repo,
  sandbox,
  script,
  session_name,
  skills,
  system_load,
  text,
  time,
  token_speed,
  tool_confirmation,
  version,
  worktree,
];

/** The frozen catalog. Nothing can add to it, and nothing tries. */
export const WIDGETS: WidgetCatalog = assembleCatalog(CATALOG_FILES);

export function getWidgetRenderer(type: string): WidgetRenderer | undefined {
  return lookupWidget(WIDGETS, type)?.render;
}

/** Lists the catalog's types so contract tests and the config validator can cover every widget. */
export function getRegisteredWidgetTypes(): Array<string> {
  return Object.keys(WIDGETS);
}

export function widgetDataNeeds(
  widget: WidgetDescriptor,
  snapshot?: HudSnapshot,
  catalog: WidgetCatalog = WIDGETS,
): ReadonlyArray<WidgetDataNeed> {
  return lookupWidget(catalog, widget.type)?.needs(widget, snapshot) ?? [];
}

export function layoutDataNeeds(
  lines: Array<Array<WidgetDescriptor>>,
  snapshot?: HudSnapshot,
  catalog: WidgetCatalog = WIDGETS,
): Set<WidgetDataNeed> {
  return layoutDataNeedsFor(lines, snapshot, catalog);
}

export function renderWidget(
  widget: WidgetDescriptor,
  ctx: WidgetRenderContext,
  catalog: WidgetCatalog = WIDGETS,
): string {
  return serialize(renderWidgetSpans(widget, ctx, catalog), ctx.config.color);
}

/**
 * The span-level view of a rendered widget: the surface a widget test asserts against once the
 * widget returns spans. {@link renderWidget} is its serialised form.
 */
export function renderWidgetSpans(
  widget: WidgetDescriptor,
  ctx: WidgetRenderContext,
  catalog: WidgetCatalog = WIDGETS,
): StyledText {
  const cell = renderCell(catalog, widget, ctx);
  return withBase(cell.text, cell.base);
}

/**
 * The catalog as the compositor sees it.
 *
 * `src/statusline/layout.ts` composes rows for both status-line lifecycles and knows what neither
 * of their widgets are: it asks a {@link Vocabulary} for a descriptor's priority, its text, and the
 * readings it is still waiting for. This is that view of the HUD catalog, and it is the only place
 * the descriptor's own `priority` override is weighed against the catalog file's default, through
 * `buildVocabulary` (`src/widgets/vocabulary.ts`), the same builder the task row's vocabulary uses,
 * with this catalog's default of {@link DEFAULT_WIDGET_PRIORITY}.
 *
 * `deferred` is the render's answer to which readings have not been collected yet, so a catalog
 * with nothing deferred returns a vocabulary with no `defer` at all; the compositor then stages
 * every cell in one pass, which is the ordinary case and the one every test wrapper takes.
 */
const HUD_WIDGETS: Vocabulary<WidgetRenderContext, WidgetDataNeed> = buildHudVocabulary(
  WIDGETS,
  new Set(),
);

export function hudWidgets(
  catalog: WidgetCatalog = WIDGETS,
  deferred: ReadonlySet<WidgetDataNeed> = new Set(),
): Vocabulary<WidgetRenderContext, WidgetDataNeed> {
  return catalog === WIDGETS && deferred.size === 0
    ? HUD_WIDGETS
    : buildHudVocabulary(catalog, deferred);
}
