import { describe, expect, test } from "bun:test";
import { validatePowerline } from "../../src/config/themeGrammar";
import type { PresentationDiagnostic } from "../../src/config/presentationPrimitives";
import { PALETTE_TOKEN_NAMES } from "../../src/themes/slots";
import { validateRows, validateThemeDoc } from "../helpers/config";

describe("AuthoredPresentation", () => {
  test("rejects unknown outer theme keys and unknown glyph names alike", () => {
    const unknown = validateRows([["model"]], { theme: { model_badgee: "#ffffff" } });
    const unknownGlyph = validateRows([["model"]], { theme: { glyphs: { custom_glyph: "*" } } });
    const valid = validateRows([["model"]], {
      theme: { accent: "#ffffff", slots: { model_badge: "#ffffff" }, glyphs: { cwd: "*" } },
    });

    expect(unknown.value).toBeNull();
    expect(unknown.diagnostics).toContainEqual({
      code: "presentation.theme.key.unknown",
      severity: "error",
      path: "$.theme.model_badgee",
      message: "Unknown theme key 'model_badgee'.",
    });
    expect(unknownGlyph.value).toBeNull();
    expect(unknownGlyph.diagnostics).toEqual([
      {
        code: "presentation.theme.key.unknown",
        severity: "error",
        path: "$.theme.glyphs.custom_glyph",
        message: "Unknown theme glyph 'custom_glyph'.",
      },
    ]);
    expect(valid.diagnostics).toEqual([]);
  });

  test("takes palette tokens at the top of [theme] and slots only under [theme.slots]", () => {
    const flatSlot = validateThemeDoc({ model_badge: "#ff0000" });
    expect(flatSlot.value).toBeNull();
    expect(flatSlot.diagnostics).toEqual([
      {
        code: "presentation.theme.key.unknown",
        severity: "error",
        path: "$.theme.model_badge",
        message: "Unknown theme key 'model_badge'. A slot override goes under [theme.slots].",
      },
    ]);

    const unknownSlot = validateThemeDoc({ slots: { accent: "#ff0000" } });
    expect(unknownSlot.diagnostics).toEqual([
      {
        code: "presentation.theme.key.unknown",
        severity: "error",
        path: "$.theme.slots.accent",
        message: "Unknown theme slot 'accent'.",
      },
    ]);

    const notATable = validateThemeDoc({ slots: "#ff0000" });
    expect(notATable.diagnostics).toEqual([
      expect.objectContaining({ code: "presentation.value.type", path: "$.theme.slots" }),
    ]);

    // Every one of the nine tokens is a key, including `muted` and `detail`, which are slot
    // names too: at the top of the table they are tokens.
    for (const token of PALETTE_TOKEN_NAMES) {
      expect(validateThemeDoc({ [token]: "#123456" }).diagnostics).toEqual([]);
    }
  });

  test("checks token and slot values through the colour classifier, as a warning", () => {
    const result = validateThemeDoc({
      accent: "ansi256:999",
      info: "palette.accent",
      slots: { cwd: "nope", git_branch: "theme.cwd", model_badge: "cyan" },
    });

    const unstyled: ReadonlyArray<readonly [string, string, string]> = [
      ["$.theme.accent", "theme.accent", "ansi256:999"],
      ["$.theme.info", "theme.info", "palette.accent"],
      ["$.theme.slots.cwd", "theme.slots.cwd", "nope"],
      ["$.theme.slots.git_branch", "theme.slots.git_branch", "theme.cwd"],
    ];
    expect(result.value).not.toBeNull();
    expect(result.diagnostics).toEqual(
      unstyled.map(([path, where, color]) => ({
        code: "presentation.color.unknown",
        severity: "warning",
        path,
        message: `Unrecognized color '${color}' in '${where}'; it will render unstyled.`,
      })),
    );
    expect(validateThemeDoc({ accent: 7 }).diagnostics).toEqual([
      expect.objectContaining({ code: "presentation.value.type", path: "$.theme.accent" }),
    ]);
  });

  // The theme rule's `name` branch in `validateThemeTable` (`src/config/themeGrammar.ts`) is the
  // only check that reports a non-string `theme.name`; `recordTheme`
  // (`src/config/themeOverrides.ts`) skips one silently, so nothing later reports it.
  test("refuses a theme name that is not a string", () => {
    expect(validateThemeDoc({ name: 5 }).diagnostics).toEqual([
      {
        code: "presentation.value.type",
        severity: "error",
        path: "$.theme.name",
        message: "'theme.name' must be a string.",
      },
    ]);
  });

  test("validatePowerline keeps only accepted keys and drops invalid values", () => {
    const diagnostics: Array<PresentationDiagnostic> = [];
    const accepted = validatePowerline(
      { enabled: true, style: "invalid", unknown: 42, invert_bg: "yes" },
      diagnostics,
    );
    expect(accepted).toEqual({ enabled: true });
    expect(diagnostics.map((d) => d.code)).toEqual([
      "presentation.value.enum",
      "presentation.powerline.key.unknown",
      "presentation.value.type",
    ]);
  });
});
