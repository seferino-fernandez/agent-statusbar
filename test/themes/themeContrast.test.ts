import { describe, expect, test } from "bun:test";
import { paints, sameColor } from "../../src/text/color";
import type { Color } from "../../src/text/color";
import {
  agentStatusbarPalette,
  BUILTIN_THEMES,
  catppuccinMochaPalette,
  cyberpunkPalette,
  defaultPalette,
  draculaPalette,
  gruvboxPalette,
  minimalMonoPalette,
  nordPalette,
  tokyoNightPalette,
} from "../../src/themes";
import type { SemanticPalette } from "../../src/themes";
import { spellingOf } from "../helpers/ansi";

const ANSI_16_PALETTES: ReadonlyArray<{
  id: string;
  palette: SemanticPalette;
}> = [
  { id: "classic", palette: defaultPalette },
  { id: "minimal-mono", palette: minimalMonoPalette },
];

const TRUECOLOR_PALETTES: ReadonlyArray<{
  id: string;
  palette: SemanticPalette;
  background: string;
}> = [
  { id: "agent-statusbar", palette: agentStatusbarPalette, background: "#1e1e1e" },
  { id: "catppuccin-mocha", palette: catppuccinMochaPalette, background: "#1e1e2e" },
  { id: "tokyo-night", palette: tokyoNightPalette, background: "#1a1b26" },
  { id: "dracula", palette: draculaPalette, background: "#282a36" },
  { id: "nord", palette: nordPalette, background: "#2e3440" },
  { id: "gruvbox", palette: gruvboxPalette, background: "#282828" },
  { id: "cyberpunk", palette: cyberpunkPalette, background: "#0d0221" },
];

function relativeLuminance(hex: string): number {
  const rgb = [hex.slice(1, 3), hex.slice(3, 5), hex.slice(5, 7)].map((channel) =>
    Number.parseInt(channel, 16),
  );
  const linear = rgb.map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrastRatio(foreground: string, background: string): number {
  const foregroundLuminance = relativeLuminance(foreground);
  const backgroundLuminance = relativeLuminance(background);
  const lighter = Math.max(foregroundLuminance, backgroundLuminance);
  const darker = Math.min(foregroundLuminance, backgroundLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

function detailValue(palette: SemanticPalette): Color | undefined {
  const detail = (palette as SemanticPalette & { detail?: Color }).detail;
  return paints(detail) ? detail : undefined;
}

/** A truecolor token as the `#rrggbb` the luminance arithmetic reads. */
function hex(color: Color): string {
  return spellingOf(color);
}

describe("truecolor semantic detail contrast", () => {
  test("clears the WCAG AA 4.5:1 contrast floor in every truecolor palette", () => {
    const failures = TRUECOLOR_PALETTES.flatMap(({ id, palette, background }) => {
      const detail = detailValue(palette);
      if (!detail) {
        return [`${id}: detail is missing`];
      }
      const ratio = contrastRatio(hex(detail), background);
      return ratio < 4.5 ? [`${id}: ${ratio.toFixed(2)}:1`] : [];
    });

    expect(failures).toEqual([]);
  });

  test("keeps detail below text contrast in every truecolor palette", () => {
    const failures = TRUECOLOR_PALETTES.flatMap(({ id, palette, background }) => {
      const detail = detailValue(palette);
      if (!detail) {
        return [`${id}: detail is missing`];
      }
      const detailRatio = contrastRatio(hex(detail), background);
      // An empty text token means the terminal foreground. Use a representative modern terminal
      // foreground for that explicit contract rather than dropping agent-statusbar from this assertion.
      const textRatio = contrastRatio(
        paints(palette.text) ? hex(palette.text) : "#d4d4d4",
        background,
      );
      return detailRatio >= textRatio
        ? [`${id}: detail ${detailRatio.toFixed(2)}:1, text ${textRatio.toFixed(2)}:1`]
        : [];
    });

    expect(failures).toEqual([]);
  });

  test("keeps detail distinct from accent and muted except for the documented ANSI-16 muted match", () => {
    const truecolorFailures = TRUECOLOR_PALETTES.flatMap(({ id, palette }) => {
      const detail = detailValue(palette);
      if (!detail) {
        return [`${id}: detail is missing`];
      }

      const matches = [
        sameColor(detail, palette.accent) ? "accent" : undefined,
        sameColor(detail, palette.muted) ? "muted" : undefined,
      ].filter((token): token is string => token !== undefined);
      return matches.length > 0 ? [`${id}: detail matches ${matches.join(" and ")}`] : [];
    });
    const ansiFailures = ANSI_16_PALETTES.flatMap(({ id, palette }) => {
      const detail = detailValue(palette);
      if (!detail) {
        return [`${id}: detail is missing`];
      }
      if (sameColor(detail, palette.accent)) {
        return [`${id}: detail matches accent`];
      }
      return sameColor(detail, palette.muted) ? [] : [`${id}: detail must match muted`];
    });

    expect([...truecolorFailures, ...ansiFailures]).toEqual([]);
  });
});

describe("agent-statusbar palette contrast on dark and light terminals", () => {
  const coloredTokens = [
    "accent",
    "muted",
    "detail",
    "success",
    "warning",
    "danger",
    "info",
  ] as const;

  test("keeps every authored colour readable against both reference backgrounds", () => {
    const failures = coloredTokens.flatMap((token) => {
      const color = hex(agentStatusbarPalette[token]);
      const dark = contrastRatio(color, "#1e1e1e");
      const light = contrastRatio(color, "#ffffff");
      return dark < 4.5 || light < 3
        ? [`${token}: dark ${dark.toFixed(2)}:1, light ${light.toFixed(2)}:1`]
        : [];
    });

    expect(failures).toEqual([]);
  });

  test("keeps secondary and chrome tiers distinct on the dark reference background", () => {
    const detail = contrastRatio(hex(agentStatusbarPalette.detail), "#1e1e1e");
    const muted = contrastRatio(hex(agentStatusbarPalette.muted), "#1e1e1e");

    expect(detail).toBeGreaterThanOrEqual(4.5);
    expect(detail).toBeLessThanOrEqual(7.5);
    expect(muted).toBeLessThan(detail);
  });
});

describe("built-in progress ladders", () => {
  const PROGRESS_TIERS = [
    "progress_low",
    "progress_medium",
    "progress_medium_high",
    "progress_high",
  ] as const;

  // A tier sharing its neighbour's colour hides that step of the context bar, e.g. the
  // 75-90% warning before compaction.
  test("gives every built-in theme four pairwise-distinct meter tiers", () => {
    const failures = Object.keys(BUILTIN_THEMES).flatMap((id) => {
      const theme = BUILTIN_THEMES[id]!;
      return PROGRESS_TIERS.flatMap((tier, index) =>
        PROGRESS_TIERS.slice(index + 1)
          .values()
          .filter((other) => sameColor(theme[tier], theme[other]))
          .map((other) => `${id}: ${tier} matches ${other}`)
          .toArray(),
      );
    });

    expect(failures).toEqual([]);
  });
});
