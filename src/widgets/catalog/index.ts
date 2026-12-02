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
import agent_state from "./agent_state";
import agents from "./agents";
import auth from "./auth";
import battery from "./battery";
import cache from "./cache";
import command from "./command";
import compactions from "./compactions";
import context from "./context";
import cost from "./cost";
import counters from "./counters";
import cwd from "./cwd";
import execution_mode from "./execution_mode";
import flags from "./flags";
import git from "./git";
import host_info from "./host_info";
import lines_changed from "./lines_changed";
import mcp from "./mcp";
import model from "./model";
import output_style from "./output_style";
import pr from "./pr";
import repo from "./repo";
import sandbox from "./sandbox";
import script from "./script";
import separator from "./separator";
import session_name from "./session_name";
import skills from "./skills";
import spacer from "./spacer";
import system_load from "./system_load";
import text from "./text";
import time from "./time";
import todos from "./todos";
import token_speed from "./token_speed";
import tool_confirmation from "./tool_confirmation";
import tools from "./tools";
import usage from "./usage";
import version from "./version";
import vim from "./vim";
import worktree from "./worktree";

import { DEFAULT_WIDGET_PRIORITY, WIDGET_DATA_NEEDS } from "../define";
import type { WidgetCatalog, WidgetDataNeed, WidgetDefinition } from "../define";
import { ICON_SLOT_NAMES, THEME_SLOT_NAMES } from "../../themes/slots";
import type { WidgetDescriptor } from "../../config/types";
import type { HudSnapshot } from "../../providers/snapshot";
import type { Vocabulary } from "../../statusline/layout";
import { serialize, withBase } from "../../text/styled";
import type { StyledText } from "../../text/styled";
import type { WidgetRenderContext, WidgetRenderer } from "../types";
import { buildVocabulary, foldWidgetType, lookupWidget, renderCell } from "../vocabulary";

/** Every catalog file, in one list. The only place a widget's name appears outside its own file. */
export const CATALOG_FILES: ReadonlyArray<WidgetDefinition> = [
  added_dirs,
  agent_name,
  agent_state,
  agents,
  auth,
  battery,
  cache,
  command,
  compactions,
  context,
  cost,
  counters,
  cwd,
  execution_mode,
  flags,
  git,
  host_info,
  lines_changed,
  mcp,
  model,
  output_style,
  pr,
  repo,
  sandbox,
  script,
  separator,
  session_name,
  skills,
  spacer,
  system_load,
  text,
  time,
  todos,
  token_speed,
  tool_confirmation,
  tools,
  usage,
  version,
  vim,
  worktree,
];

/**
 * Cross-checks a set of definitions and freezes them.
 *
 * Three ways a catalog can be wrong, and all three are caught here rather than at render time:
 * two widgets under one name, two widgets claiming one theme or icon slot, and a widget asking
 * for a reading no collector supplies. A slot claim naming a slot that does not exist is the
 * fourth: it catches a rename in `themes/slots.ts` that a widget file did not follow.
 *
 * Exported so a test can assemble a catalog of its own instead of mutating this one.
 */
export function assembleCatalog(definitions: ReadonlyArray<WidgetDefinition>): WidgetCatalog {
  const catalog: Record<string, WidgetDefinition> = {};
  const themeSlots = new Set<string>(THEME_SLOT_NAMES);
  const iconSlots = new Set<string>(ICON_SLOT_NAMES);
  const claimedTheme = new Map<string, string>();
  const claimedIcon = new Map<string, string>();
  const needs = new Set<string>(WIDGET_DATA_NEEDS);

  for (const definition of definitions) {
    const type = foldWidgetType(definition.type);
    if (type === "") {
      throw new Error("Widget catalog: a definition has an empty type.");
    }
    if (Object.hasOwn(catalog, type)) {
      throw new Error(`Widget catalog: duplicate widget type '${type}'.`);
    }
    catalog[type] = definition;

    for (const slot of definition.slots) {
      if (!themeSlots.has(slot)) {
        throw new Error(`Widget catalog: '${type}' claims unknown theme slot '${slot}'.`);
      }
      const owner = claimedTheme.get(slot);
      if (owner !== undefined) {
        throw new Error(
          `Widget catalog: theme slot '${slot}' is claimed by both '${owner}' and '${type}'.`,
        );
      }
      claimedTheme.set(slot, type);
    }

    for (const slot of definition.icons) {
      if (!iconSlots.has(slot)) {
        throw new Error(`Widget catalog: '${type}' claims unknown icon slot '${slot}'.`);
      }
      const owner = claimedIcon.get(slot);
      if (owner !== undefined) {
        throw new Error(
          `Widget catalog: icon slot '${slot}' is claimed by both '${owner}' and '${type}'.`,
        );
      }
      claimedIcon.set(slot, type);
    }

    // A resolver's needs cannot be enumerated ahead of a descriptor, so the flat form is checked
    // here and the resolver form is checked by the catalog test against every catalog entry.
    for (const need of definition.needs({ type })) {
      if (!needs.has(need)) {
        throw new Error(
          `Widget catalog: '${type}' declares need '${need}', which has no collector.`,
        );
      }
    }
  }

  return Object.freeze(catalog);
}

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
  const collected = new Set<WidgetDataNeed>();
  for (const row of lines) {
    for (const widget of row) {
      for (const need of widgetDataNeeds(widget, snapshot, catalog)) {
        collected.add(need);
      }
    }
  }
  return collected;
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
function buildHudWidgets(
  catalog: WidgetCatalog,
  deferred: ReadonlySet<WidgetDataNeed>,
): Vocabulary<WidgetRenderContext, WidgetDataNeed> {
  return buildVocabulary<WidgetRenderContext, WidgetDataNeed>(
    catalog,
    DEFAULT_WIDGET_PRIORITY,
    deferred.size === 0
      ? undefined
      : (widget, ctx) =>
          widgetDataNeeds(widget, ctx.snapshot, catalog).filter((need) => deferred.has(need)),
  );
}

/** The frozen catalog's vocabulary, with nothing deferred: the view every ordinary render takes. */
const HUD_WIDGETS: Vocabulary<WidgetRenderContext, WidgetDataNeed> = buildHudWidgets(
  WIDGETS,
  new Set(),
);

export function hudWidgets(
  catalog: WidgetCatalog = WIDGETS,
  deferred: ReadonlySet<WidgetDataNeed> = new Set(),
): Vocabulary<WidgetRenderContext, WidgetDataNeed> {
  return catalog === WIDGETS && deferred.size === 0
    ? HUD_WIDGETS
    : buildHudWidgets(catalog, deferred);
}
