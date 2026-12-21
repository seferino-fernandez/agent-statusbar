/**
 * The default-preset widget subset loaded on the hot `statusline` render path.
 *
 * Keeping the fourteen widgets that `defaultPreset` and structural rows use in one small module
 * lets `ProviderRegistry` avoid loading the remaining twenty-six widgets (including
 * `templateFields.ts` and `commandRunner.ts`) on bare and default-layout renders, while
 * `src/widgets/catalog/index.ts` still imports and validates all forty definitions into `WIDGETS`.
 */

import agent_state from "./agent_state";
import agents from "./agents";
import context from "./context";
import cost from "./cost";
import cwd from "./cwd";
import execution_mode from "./execution_mode";
import git from "./git";
import model from "./model";
import separator from "./separator";
import spacer from "./spacer";
import todos from "./todos";
import tool_confirmation from "./tool_confirmation";
import tools from "./tools";
import usage from "./usage";
import vim from "./vim";

import type { WidgetDescriptor } from "../../config/types";
import type { HudSnapshot } from "../../providers/snapshot";
import type { Vocabulary } from "../../statusline/layout";
import { ICON_SLOT_NAMES, THEME_SLOT_NAMES } from "../../themes/slots";
import { DEFAULT_WIDGET_PRIORITY, WIDGET_DATA_NEEDS } from "../define";
import type { WidgetCatalog, WidgetDataNeed, WidgetDefinition } from "../define";
import type { WidgetRenderContext } from "../types";
import { buildVocabulary, foldWidgetType, lookupWidget } from "../vocabulary";

export const CORE_CATALOG_FILES: ReadonlyArray<WidgetDefinition> = [
  agent_state,
  agents,
  context,
  cost,
  cwd,
  execution_mode,
  git,
  model,
  separator,
  spacer,
  todos,
  tool_confirmation,
  tools,
  usage,
  vim,
];

/**
 * Cross-checks a set of definitions and freezes them.
 *
 * Three ways a catalog can be wrong, and all three are caught here rather than at render time:
 * two widgets under one name, two widgets claiming one theme or icon slot, and a widget asking
 * for a reading no collector supplies. A slot claim naming a slot that does not exist is the
 * fourth: it catches a rename in `themes/slots.ts` that a widget file did not follow.
 *
 * Exported (and re-exported from `src/widgets/catalog/index.ts`) so both `CORE_WIDGETS` and
 * `WIDGETS` assemble through the exact same validation path, and so tests can assemble isolated
 * catalogs instead of mutating the shipped ones.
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

/** The frozen default-preset catalog subset, assembled through {@link assembleCatalog}. */
export const CORE_WIDGETS: WidgetCatalog = assembleCatalog(CORE_CATALOG_FILES);

/** Whether every descriptor in `lines` resolves within `catalog` (e.g. {@link CORE_WIDGETS}). */
export function allWidgetsInCatalog(
  lines: ReadonlyArray<ReadonlyArray<WidgetDescriptor>>,
  catalog: WidgetCatalog,
): boolean {
  for (const row of lines) {
    for (const widget of row) {
      if (lookupWidget(catalog, widget.type) === undefined) {
        return false;
      }
    }
  }
  return true;
}

export function layoutDataNeedsFor(
  lines: ReadonlyArray<ReadonlyArray<WidgetDescriptor>>,
  snapshot: HudSnapshot | undefined,
  catalog: WidgetCatalog,
): Set<WidgetDataNeed> {
  const collected = new Set<WidgetDataNeed>();
  for (const row of lines) {
    for (const widget of row) {
      const def = lookupWidget(catalog, widget.type);
      if (!def) {
        continue;
      }
      for (const need of def.needs(widget, snapshot)) {
        collected.add(need);
      }
    }
  }
  return collected;
}

export function buildHudVocabulary(
  catalog: WidgetCatalog,
  deferred: ReadonlySet<WidgetDataNeed>,
): Vocabulary<WidgetRenderContext, WidgetDataNeed> {
  return buildVocabulary<WidgetRenderContext, WidgetDataNeed>(
    catalog,
    DEFAULT_WIDGET_PRIORITY,
    deferred.size === 0
      ? undefined
      : (widget, ctx) => {
          const needs = lookupWidget(catalog, widget.type)?.needs(widget, ctx.snapshot);
          if (!needs || needs.length === 0) {
            return [];
          }
          return needs.filter((need) => deferred.has(need));
        },
  );
}
