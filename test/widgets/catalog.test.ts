import { describe, expect, test } from "bun:test";
import { parseColor } from "../../src/text/color";
import { text } from "../../src/text/styled";
import {
  CATALOG_FILES,
  WIDGETS,
  assembleCatalog,
  renderWidget,
  renderWidgetSpans,
} from "../../src/widgets/catalog";
import { CORE_WIDGETS } from "../../src/widgets/catalog/core";
import { defineWidget } from "../../src/widgets/define";
import type { WidgetDefinition } from "../../src/widgets/define";
import { ICON_SLOT_NAMES, THEME_SLOT_NAMES } from "../../src/themes/slots";
import { makeWidgetCtx } from "../helpers/widgetContext";

const noop = () => [];

function stub(overrides: Partial<Parameters<typeof defineWidget>[0]> = {}): WidgetDefinition {
  return defineWidget({ type: "stub", render: noop, ...overrides });
}

describe("the catalog is assembled, checked, and frozen", () => {
  test("WIDGETS is frozen, so nothing can add a widget after module load", () => {
    expect(Object.isFrozen(WIDGETS)).toBe(true);
    expect(() => {
      (WIDGETS as Record<string, WidgetDefinition>).late = stub({ type: "late" });
    }).toThrow();
    expect(WIDGETS.late).toBeUndefined();
  });

  test("a duplicate type is rejected", () => {
    expect(() => assembleCatalog([stub({ type: "twin" }), stub({ type: "twin" })])).toThrow(
      /duplicate widget type 'twin'/,
    );
  });

  test("two widgets cannot claim the same slot", () => {
    expect(() =>
      assembleCatalog([
        stub({ type: "one", slots: ["cwd"] }),
        stub({ type: "two", slots: ["cwd"] }),
      ]),
    ).toThrow(/theme slot 'cwd' is claimed by both 'one' and 'two'/);

    expect(() =>
      assembleCatalog([
        stub({ type: "one", icons: ["git"] }),
        stub({ type: "two", icons: ["git"] }),
      ]),
    ).toThrow(/icon slot 'git' is claimed by both 'one' and 'two'/);
  });

  test("a need with no collector is rejected", () => {
    expect(() =>
      // The cast is the point: the compiler already refuses this, and the runtime check is what
      // catches the same mistake arriving through a resolver the compiler cannot follow.
      assembleCatalog([stub({ type: "hungry", needs: ["weather" as never] })]),
    ).toThrow(/declares need 'weather', which has no collector/);
  });

  test("a claim on a slot that does not exist is rejected", () => {
    expect(() => assembleCatalog([stub({ slots: ["chartreuse" as never] })])).toThrow(
      /claims unknown theme slot 'chartreuse'/,
    );
    expect(() => assembleCatalog([stub({ icons: ["semaphore" as never] })])).toThrow(
      /claims unknown icon slot 'semaphore'/,
    );
  });

  test("no slot is claimed twice across the real catalog, and no claim is invented", () => {
    const themeSlots = new Set<string>(THEME_SLOT_NAMES);
    const iconSlots = new Set<string>(ICON_SLOT_NAMES);
    const claimedIcons: Array<string> = [];

    for (const definition of CATALOG_FILES) {
      for (const slot of definition.slots) {
        expect(themeSlots.has(slot)).toBe(true);
      }
      for (const slot of definition.icons) {
        expect(iconSlots.has(slot)).toBe(true);
        claimedIcons.push(slot);
      }
    }

    // Every icon slot has exactly one owner: an unowned glyph is a glyph no widget draws, so a pack
    // can lose it unnoticed.
    expect(claimedIcons.sort()).toEqual([...ICON_SLOT_NAMES].sort());
  });

  test("CORE_WIDGETS is a frozen subset of WIDGETS with identical definitions", () => {
    expect(Object.isFrozen(CORE_WIDGETS)).toBe(true);
    for (const [name, definition] of Object.entries(CORE_WIDGETS)) {
      expect(WIDGETS[name]).toBe(definition);
    }
  });

  test("renderWidgetSpans composes declared and descriptor styles beneath a widget's spans", () => {
    const catalog = assembleCatalog([
      defineWidget({
        type: "probe",
        color: "cwd",
        render: () => [text("p"), text("q", { fg: parseColor("red") })],
      }),
    ]);
    const base = makeWidgetCtx();
    const ctx = { ...base, config: { ...base.config, color: true } };

    expect(renderWidgetSpans({ type: "probe" }, ctx, catalog)).toEqual([
      { kind: "text", text: "p", style: { fg: ctx.config.theme.cwd } },
      { kind: "text", text: "q", style: { fg: parseColor("red") } },
    ]);

    const widget = { type: "probe", fg: "blue", bold: true } as const;
    expect(renderWidgetSpans(widget, ctx, catalog)).toEqual([
      { kind: "text", text: "p", style: { fg: parseColor("blue"), bold: true } },
      { kind: "text", text: "q", style: { fg: parseColor("red"), bold: true } },
    ]);
    expect(renderWidget(widget, ctx, catalog)).toBe("\x1b[1m\x1b[34mp\x1b[31mq\x1b[0m");
  });
});
