import { describe, expect, test } from "bun:test";
import { NO_COLOR, parseColor } from "../../src/text/color";
import { parsedPalette, parsedSlots, sgrOf } from "../helpers/ansi";
import { defaultConfig } from "../../src/config/cascade";
import type { Config } from "../../src/config/types";
import { renderHud } from "../helpers/providerRegistry";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import {
  BUILTIN_PALETTES,
  BUILTIN_THEMES,
  ICON_PACKS,
  defaultIcons,
  defaultPalette,
  defaultTheme,
  lookupTheme,
  resolveIconSet,
  resolveTheme,
  synthesizeTheme,
} from "../../src/themes";
import type { SemanticPalette, Theme, ThemeIcons, ThemeLookup } from "../../src/themes";
import { ICON_SLOT_NAMES, THEME_SLOT_NAMES } from "../../src/themes/slots";
import { themePaths } from "../../src/themes/loader";

/**
 * The slot lists, derived rather than retyped.
 *
 * A suite that retypes the enumeration it is checking cannot notice the enumeration growing: a
 * hand-written list that left out a slot would let a pack corrupt that slot's glyph and still pass
 * every "exhaustive" assertion below.
 */
const ALL_COLOR_SLOTS: Array<keyof Omit<Theme, "icons">> = [...THEME_SLOT_NAMES];

const ALL_ICON_SLOTS: Array<keyof ThemeIcons> = [...ICON_SLOT_NAMES];

/**
 * What `/t/probe.toml` with `content` resolves to, as the authored path's lookup reports it: the
 * file is read by the loader and judged by `validateThemeFile` (`src/config/themeGrammar.ts`).
 */
function lookupThemeFile(content: string): ThemeLookup {
  const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_THEMES_DIR: "/t" } });
  runtime.writeFileSync("/t/probe.toml", content);
  return lookupTheme("probe", runtime);
}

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
      test("applies explicit slot overrides with parseColor normalization", () => {
        const overrides = parsedSlots({
          model_badge: "#ff00ff",
          cwd: "blue",
          tool_confirm: "\x1b[35m",
          git_branch: "rgb(255, 100, 50)",
          detail: "#112233",
        });

        const theme = synthesizeTheme(SAMPLE_PALETTE, overrides);

        expect(theme.model_badge).toEqual(parseColor("#ff00ff"));
        expect(sgrOf(theme.cwd)).toBe("\x1b[34m");
        // An escape sequence is not a colour: the override names none.
        expect(theme.tool_confirm).toEqual(NO_COLOR);
        expect(theme.git_branch).toEqual(parseColor("rgb(255, 100, 50)"));
        expect(theme.detail).toEqual(parseColor("#112233"));

        expect(theme.state_idle).toEqual(parseColor(SAMPLE.success));
        expect(theme.muted).toEqual(parseColor(SAMPLE.muted));
        expect(theme.progress_high).toEqual(parseColor(SAMPLE.danger));
      });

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

    describe("F3: Zero-Boilerplate Default Icon Fallback", () => {
      test("falls back to defaultIcons automatically when icons parameter is omitted", () => {
        const theme = synthesizeTheme(SAMPLE_PALETTE);

        for (const iconSlot of ALL_ICON_SLOTS) {
          expect(theme.icons[iconSlot]).toBe(defaultIcons[iconSlot]);
        }
      });

      test("preserves explicit custom icons when supplied to synthesizeTheme", () => {
        const customIcons: ThemeIcons = {
          ...defaultIcons,
          git: "🔱 ",
          model: "🧠 ",
        };

        const theme = synthesizeTheme(SAMPLE_PALETTE, undefined, customIcons);
        expect(theme.icons.git).toBe("🔱 ");
        expect(theme.icons.model).toBe("🧠 ");
        expect(theme.icons.cwd).toBe(defaultIcons.cwd);
      });
    });

    describe("F7: Declarative TOML Theme Files, judged by the theme rule", () => {
      test("rejects a non-string icons value rather than ignoring it", () => {
        expect(lookupThemeFile('icons = 7\naccent = "#268bd2"\n')).toEqual({
          kind: "invalid",
          path: "/t/probe.toml",
          findings: [
            expect.objectContaining({
              code: "presentation.value.type",
              severity: "error",
              path: "$.icons",
            }),
          ],
        });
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

      test("registers a palette for every built-in theme", () => {
        expect(Object.keys(BUILTIN_PALETTES).sort()).toEqual(Object.keys(BUILTIN_THEMES).sort());
      });
    });
  });

  describe("boundary and corner cases", () => {
    describe("Malformed TOML Handling", () => {
      test("reports invalid TOML syntax as unparseable without throwing", () => {
        const invalidTOMLs = [
          `[palette\nname = "broken`,
          `[[invalid toml syntax @@@`,
          `accent = "`,
          `key_without_value = `,
        ];

        for (const badToml of invalidTOMLs) {
          expect(lookupThemeFile(badToml)).toMatchObject({
            kind: "unreadable",
            path: "/t/probe.toml",
            reason: "unparseable",
          });
        }
        // Valid TOML of the wrong shape is the theme rule's to judge, not the parser's.
        expect(lookupThemeFile("palette = 12345")).toMatchObject({
          kind: "invalid",
          findings: [expect.objectContaining({ path: "$.palette", severity: "error" })],
        });
      });

      test("reports a direct theme path that does not exist as not found, and renders auto", () => {
        const runtime = new MockPlatformRuntime();
        expect(lookupTheme("/non/existent/path/theme.toml", runtime)).toEqual({
          kind: "not-found",
        });
        expect(resolveTheme("/non/existent/path/theme.toml", runtime)).toEqual({
          theme: defaultTheme,
          palette: defaultPalette,
        });
      });

      test("reports a theme file that sets no key as empty, and one with only foreign keys as invalid", () => {
        const runtime = new MockPlatformRuntime();
        runtime.writeFileSync("/mock/themes/whitespace.toml", "  \n");
        runtime.writeFileSync("/mock/themes/comments.toml", "# nothing yet\n");
        runtime.writeFileSync("/mock/themes/blank.toml", "unrelated = 1\n");

        for (const file of ["/mock/themes/whitespace.toml", "/mock/themes/comments.toml"]) {
          expect(lookupTheme(file, runtime)).toMatchObject({
            kind: "unreadable",
            path: file,
            reason: "empty",
          });
        }
        expect(lookupTheme("/mock/themes/blank.toml", runtime)).toEqual({
          kind: "invalid",
          path: "/mock/themes/blank.toml",
          findings: [
            expect.objectContaining({
              code: "presentation.theme.key.unknown",
              path: "$.unrelated",
            }),
          ],
        });
      });

      test("names a custom theme by its file name, and rejects a name the file sets", () => {
        const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_THEMES_DIR: "/t" } });
        runtime.writeFileSync("/t/mine.toml", 'accent = "#123456"\n');
        runtime.writeFileSync("/t/old.toml", 'name = "Old"\naccent = "#654321"\n');
        runtime.writeFileSync("/t/only-name.toml", 'name = "Only"\n');

        const mine = lookupTheme("mine", runtime);
        expect(mine).toEqual({
          kind: "file",
          path: "/t/mine.toml",
          resolution: expect.anything(),
          findings: [],
        });
        expect(mine.kind === "file" && mine.resolution.palette).toEqual({
          ...defaultPalette,
          name: "mine",
          accent: parseColor("#123456"),
        });

        const nameKey = expect.objectContaining({
          code: "presentation.theme.key.unknown",
          severity: "error",
          path: "$.name",
        });
        expect(lookupTheme("old", runtime)).toEqual({
          kind: "invalid",
          path: "/t/old.toml",
          findings: [nameKey],
        });
        expect(lookupTheme("only-name", runtime)).toEqual({
          kind: "invalid",
          path: "/t/only-name.toml",
          findings: [nameKey],
        });
      });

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

    describe("Empty, Whitespace, Null, and Undefined Inputs", () => {
      test("handles undefined, empty, and whitespace theme names in resolveTheme", () => {
        const fallback = { theme: defaultTheme, palette: defaultPalette };
        const runtime = new MockPlatformRuntime();
        expect(resolveTheme(undefined, runtime)).toEqual(fallback);
        expect(resolveTheme("", runtime)).toEqual(fallback);
        expect(resolveTheme("   ", runtime)).toEqual(fallback);
        expect(resolveTheme("\t\n  ", runtime)).toEqual(fallback);
        expect(resolveTheme(null as any, runtime)).toEqual(fallback);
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

  describe("cross-feature combinations", () => {
    test("synthesizes a complete theme from a file specifying custom tokens, named icon pack, slot overrides, and glyph overrides", () => {
      const fullToml = `
icons = "emoji"
accent = "#ff007f"
muted = "#555577"
success = "#00ff9f"
warning = "#ffe600"
danger = "#ff0055"
info = "#00f0ff"
surface = "#1a102f"
text = "#ffffff"

[slots]
model_badge = "blue"
cwd = "#ff5500"
tool_confirm = "yellow"

[glyphs]
git = "🌴 "
memory = "🧠 "
`;
      const found = lookupThemeFile(fullToml);
      expect(found).toMatchObject({ kind: "file", findings: [] });
      if (found.kind !== "file") {
        return;
      }
      const theme = found.resolution.theme;

      expect(sgrOf(theme.model_badge)).toBe("\x1b[34m");
      expect(theme.cwd).toEqual(parseColor("#ff5500"));
      expect(sgrOf(theme.tool_confirm)).toBe("\x1b[33m");

      expect(theme.state_idle).toEqual(parseColor("#00ff9f"));
      expect(theme.muted).toEqual(parseColor("#555577"));
      expect(theme.progress_high).toEqual(parseColor("#ff0055"));

      expect(theme.icons.git).toBe("🌴 ");
      expect(theme.icons.memory).toBe("🧠 ");
      expect(theme.icons.subagents).toBe(ICON_PACKS.emoji.subagents);
    });

    test("applies synthesized and TOML themes to statusline segment colorization", async () => {
      const customPalette: SemanticPalette = parsedPalette({
        name: "CustomStatuslinePalette",
        accent: "#123456",
        muted: "#654321",
        detail: "#abcdef",
        success: "#abcdef",
        warning: "#fedcba",
        danger: "#ff0000",
        info: "#00ffff",
        surface: "#000000",
        text: "#ffffff",
      });

      const theme = synthesizeTheme(customPalette, parsedSlots({ cwd: "#aabbcc" }));

      const config: Config = {
        ...defaultConfig(),
        theme,
        color: true,
      };

      const payload = {
        cwd: "/Users/test/workspace/agent-statusbar",
        model: { id: "gemini-2.5-pro", display_name: "Gemini Pro" },
        terminal_width: 120,
        agent_state: "working",
      };

      const output = await renderHud(payload, config);

      expect(output).toContain(sgrOf(parseColor("#aabbcc"))); // custom cwd
      expect(output).toContain(sgrOf(parseColor("#fedcba"))); // warning / busy state
    });
  });
});

// A theme token is a colour and nothing else, so no built-in token can carry an attribute such as
// bold (SGR 1): minimal-mono's accent is bright white.
describe("theme tokens are colours", () => {
  /** One colour on one channel, and no attribute: SGR 30-37, 90-97, 38;5;n or 38;2;r;g;b. */
  const FOREGROUND_COLOUR_ONLY = /^(?:\x1b\[(?:3[0-7]|9[0-7]|38;5;\d+|38;2;\d+;\d+;\d+)m)?$/;

  test("paints minimal-mono's accent slots bright white on either channel", () => {
    const mono = BUILTIN_THEMES["minimal-mono"]!;
    const accentSlots = THEME_SLOT_NAMES.filter(
      (slot) => sgrOf(mono[slot]) === sgrOf(BUILTIN_PALETTES["minimal-mono"]!.accent),
    );
    expect(accentSlots).toContain("model_badge");
    for (const slot of accentSlots) {
      expect(sgrOf(mono[slot], "fg")).toBe("\x1b[97m");
      expect(sgrOf(mono[slot], "bg")).toBe("\x1b[107m");
    }
  });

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
  test("themePaths resolves XDG_CONFIG_HOME and AGENT_STATUSBAR_THEMES_DIR", () => {
    const runtime = new MockPlatformRuntime({
      env: {
        AGENT_STATUSBAR_THEMES_DIR: "/tmp/custom-themes",
        XDG_CONFIG_HOME: "/tmp/xdg-config",
      },
    });
    const paths = themePaths(runtime);
    expect(paths).toContain("/tmp/custom-themes");
    expect(paths).toContain("/tmp/xdg-config/agent-statusbar/themes");
  });

  test("themePaths ignores a relative XDG_CONFIG_HOME and keeps the ~/.config path", () => {
    const runtime = new MockPlatformRuntime({ env: { XDG_CONFIG_HOME: "rel" } });
    expect(themePaths(runtime)).toEqual(["/mock/home/.config/agent-statusbar/themes"]);
  });
});
