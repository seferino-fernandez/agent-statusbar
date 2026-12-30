import { describe, expect, test } from "bun:test";
import { parseColor } from "../../src/text/color";
import { parsedPalette, parsedSlots, sgrOf } from "../helpers/ansi";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import {
  BUILTIN_PALETTES,
  BUILTIN_THEMES,
  defaultIcons,
  defaultPalette,
  lookupTheme,
  resolveIconSet,
  resolveTheme,
  synthesizeTheme,
} from "../../src/themes";
import type { SemanticPalette, Theme } from "../../src/themes";
import { THEME_SLOT_NAMES } from "../../src/themes/slots";
import { themePaths } from "../../src/themes/loader";

/**
 * The slot lists, derived rather than retyped.
 *
 * A suite that retypes the enumeration it is checking cannot notice the enumeration growing: a
 * hand-written list that left out a slot would let a pack corrupt that slot's glyph and still pass
 * every "exhaustive" assertion below.
 */
const ALL_COLOR_SLOTS: Array<keyof Omit<Theme, "icons">> = [...THEME_SLOT_NAMES];

const SAMPLE = {
  name: "SamplePalette",
  accent: "#89b4fa",
  muted: "#6c7086",
  detail: "#a6adc8",
  success: "#a6e3a1",
  warning: "#fab387",
  danger: "#f38ba8",
  info: "#89dceb",
  surface: "#313244",
  text: "#cdd6f4",
};

const SAMPLE_PALETTE: SemanticPalette = parsedPalette(SAMPLE);

describe("ThemeEngine Test Suite", () => {
  describe("features", () => {
    describe("F1: Semantic Palette Synthesis", () => {
      test("synthesizes every statusline color slot from the semantic palette", () => {
        const theme = synthesizeTheme(SAMPLE_PALETTE);

        for (const slot of ALL_COLOR_SLOTS) {
          expect(sgrOf(theme[slot]).length).toBeGreaterThan(0);
        }

        expect(theme.model_badge).toEqual(parseColor(SAMPLE.accent));
        expect(theme.counter_tasks).toEqual(parseColor(SAMPLE.accent));
        expect(theme.counter_mcps).toEqual(parseColor(SAMPLE.accent));
        expect(theme.counter_hooks).toEqual(parseColor(SAMPLE.accent));

        expect(theme.cwd).toEqual(parseColor(SAMPLE.warning));
        expect(theme.state_busy).toEqual(parseColor(SAMPLE.warning));
        expect(theme.progress_medium_high).toEqual(parseColor(SAMPLE.warning));
        expect(theme.progress_medium).toEqual(parseColor(SAMPLE.warning));
        expect(theme.counter_artifacts).toEqual(parseColor(SAMPLE.warning));

        expect(theme.state_idle).toEqual(parseColor(SAMPLE.success));
        expect(theme.sandbox).toEqual(parseColor(SAMPLE.success));
        expect(theme.progress_low).toEqual(parseColor(SAMPLE.success));
        expect(theme.counter_pending_input).toEqual(parseColor(SAMPLE.success));
        expect(theme.counter_memory).toEqual(parseColor(SAMPLE.success));

        expect(theme.tool_confirm).toEqual(parseColor(SAMPLE.danger));
        expect(theme.progress_high).toEqual(parseColor(SAMPLE.danger));

        expect(theme.state_auth).toEqual(parseColor(SAMPLE.info));
        expect(theme.state_unknown).toEqual(parseColor(SAMPLE.info));
        expect(theme.state_needs_input).toEqual(parseColor(SAMPLE.danger));
        expect(theme.state_error).toEqual(parseColor(SAMPLE.danger));
        expect(theme.execution_mode).toEqual(parseColor(SAMPLE.info));
        expect(theme.counter_subagents).toEqual(parseColor(SAMPLE.info));
        expect(theme.counter_rules).toEqual(parseColor(SAMPLE.info));

        expect(theme.muted).toEqual(parseColor(SAMPLE.muted));

        expect(theme.detail).toEqual(parseColor(SAMPLE.detail));
      });
    });

    describe("F2: Color Slot Overrides", () => {
      test("allows overriding every slot independently", () => {
        const fullOverrides: Record<string, string> = {};
        for (const slot of ALL_COLOR_SLOTS) {
          fullOverrides[slot] = "magenta";
        }

        const theme = synthesizeTheme(SAMPLE_PALETTE, parsedSlots(fullOverrides));

        for (const slot of ALL_COLOR_SLOTS) {
          expect(sgrOf(theme[slot])).toBe("\x1b[35m");
        }
      });
    });

    describe("the built-in registry and the unknown-theme fallback", () => {
      test("selects auto from normalized COLORTERM and uses the same rule for fallbacks", () => {
        for (const value of ["truecolor", "24bit", " TRUECOLOR ", " 24BIT "]) {
          const runtime = new MockPlatformRuntime({ env: { COLORTERM: value } });
          expect(resolveTheme("auto", runtime).palette.name).toBe("agent-statusbar");
          expect(resolveTheme(undefined, runtime).palette.name).toBe("agent-statusbar");
          expect(resolveTheme("unknown-theme", runtime).palette.name).toBe("agent-statusbar");
        }

        const runtime = new MockPlatformRuntime();
        expect(resolveTheme("auto", runtime).palette).toBe(defaultPalette);
        expect(resolveTheme(undefined, runtime).palette).toBe(defaultPalette);
        expect(resolveTheme("unknown-theme", runtime).palette).toBe(defaultPalette);
      });

      test("synthesizes state_needs_input from danger in every built-in theme", () => {
        for (const name of [
          "agent-statusbar",
          "classic",
          "catppuccin-mocha",
          "tokyo-night",
          "dracula",
          "nord",
          "gruvbox",
          "cyberpunk",
          "minimal-mono",
        ]) {
          const resolution = resolveTheme(name);
          expect(resolution.theme.state_needs_input, name).toEqual(resolution.palette.danger);
        }
      });
    });
  });

  describe("boundary and corner cases", () => {
    describe("Malformed TOML Handling", () => {
      test("lookupTheme names each outcome, and resolveTheme renders auto for every failure", () => {
        const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_THEMES_DIR: "/t" } });
        runtime.writeFileSync("/t/good.toml", 'accent = "#123456"\n');
        runtime.writeFileSync("/t/bad.toml", "[palette\naccent = \n");
        runtime.writeFileSync("/t/wrong.toml", 'acent = "#123456"\n');
        const auto = resolveTheme("auto", runtime);

        expect(lookupTheme(" Auto ", runtime)).toEqual({ kind: "auto" });
        expect(lookupTheme("NORD", runtime)).toEqual({
          kind: "builtin",
          resolution: { theme: BUILTIN_THEMES.nord!, palette: BUILTIN_PALETTES.nord! },
        });
        const good = lookupTheme("good", runtime);
        expect(good.kind).toBe("file");
        expect(good.kind === "file" && good.resolution.palette.name).toBe("good");
        expect(lookupTheme("bad", runtime)).toMatchObject({
          kind: "unreadable",
          path: "/t/bad.toml",
          reason: "unparseable",
        });
        expect(lookupTheme("wrong", runtime)).toMatchObject({
          kind: "invalid",
          path: "/t/wrong.toml",
          findings: [expect.objectContaining({ path: "$.acent" })],
        });
        expect(lookupTheme("missing", runtime)).toEqual({ kind: "not-found" });
        // Built-ins fold case and trim only; `-`/`_` aliasing belongs to the file search.
        expect(lookupTheme("catppuccin_mocha", runtime)).toEqual({ kind: "not-found" });

        expect(resolveTheme("bad", runtime)).toEqual(auto);
        expect(resolveTheme("wrong", runtime)).toEqual(auto);
        expect(resolveTheme("missing", runtime)).toEqual(auto);
      });
    });

    describe("F5: Granular Partial [icons] Overrides with Sparse Fields", () => {
      test("allows partial icons dictionary as the first argument", () => {
        const icons = resolveIconSet({ model: "🤖 " });
        expect(icons.model).toBe("🤖 ");
        expect(icons.cwd).toBe(defaultIcons.cwd);
        expect(icons.git).toBe(defaultIcons.git);
      });
    });
  });
});

// A theme token is a colour and nothing else, so no built-in token can carry an attribute such as
// bold (SGR 1): minimal-mono's accent is bright white.
describe("theme tokens are colours", () => {
  /** One colour on one channel, and no attribute: SGR 30-37, 90-97, 38;5;n or 38;2;r;g;b. */
  const FOREGROUND_COLOUR_ONLY = /^(?:\x1b\[(?:3[0-7]|9[0-7]|38;5;\d+|38;2;\d+;\d+;\d+)m)?$/;

  test("holds no attribute in any built-in palette token or slot", () => {
    for (const [name, palette] of Object.entries(BUILTIN_PALETTES)) {
      const { name: _display, ...tokens } = palette;
      for (const [token, color] of Object.entries(tokens)) {
        expect({ name, token, sgr: sgrOf(color) }).toEqual({
          name,
          token,
          sgr: expect.stringMatching(FOREGROUND_COLOUR_ONLY),
        });
      }
      const theme = BUILTIN_THEMES[name]!;
      for (const slot of THEME_SLOT_NAMES) {
        expect({ name, slot, sgr: sgrOf(theme[slot]) }).toEqual({
          name,
          slot,
          sgr: expect.stringMatching(FOREGROUND_COLOUR_ONLY),
        });
      }
    }
  });
});

describe("Theme Path Resolution", () => {
  test("themePaths ignores a relative XDG_CONFIG_HOME and keeps the ~/.config path", () => {
    const runtime = new MockPlatformRuntime({ env: { XDG_CONFIG_HOME: "rel" } });
    expect(themePaths(runtime)).toEqual(["/mock/home/.config/agent-statusbar/themes"]);
  });
});
