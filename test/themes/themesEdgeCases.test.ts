import { tomlSource } from "../helpers/config";
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigEngine } from "../../src/config/engine";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { NO_COLOR, parseColor } from "../../src/text/color";
import {
  ICON_PACKS,
  defaultPalette,
  defaultTheme,
  lookupTheme,
  resolveIconSet,
  resolveTheme,
  synthesizeTheme,
} from "../../src/themes";
import type { Theme } from "../../src/themes";
import { THEME_SLOT_NAMES } from "../../src/themes/slots";
import { parsedPalette, sgrOf } from "../helpers/ansi";

const ALL_COLOR_SLOTS: Array<keyof Omit<Theme, "icons">> = [...THEME_SLOT_NAMES];

describe("theme engine edge cases", () => {
  describe("built-in registry boundaries", () => {
    test("treats prototype-shaped built-in names as ordinary misses while still loading custom themes", () => {
      const fallback = { theme: defaultTheme, palette: defaultPalette };
      const fallbackRuntime = new MockPlatformRuntime();

      for (const name of ["constructor", "__proto__", "prototype"]) {
        expect(resolveTheme(name, fallbackRuntime)).toEqual(fallback);
      }

      const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_THEMES_DIR: "/themes" } });
      runtime.writeFileSync("/themes/constructor.toml", 'accent = "#112233"');

      const resolution = resolveTheme("constructor", runtime);
      expect(resolution.palette.name).toBe("constructor");
      expect(resolution.theme.model_badge).toEqual(parseColor("#112233"));
    });
  });

  describe("theme-file content, judged by the document's theme rule", () => {
    const defaults = { antigravity: "default", claude: "default" } as const;
    const NAMES_HOSTILE = tomlSource('[theme]\nname = "hostile"\n', "/config.toml");

    function engineWith(content: string): ConfigEngine {
      const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_THEMES_DIR: "/themes" } });
      runtime.writeFileSync("/themes/hostile.toml", content);
      return new ConfigEngine(runtime, defaults);
    }

    test("reports severely malformed content as an error, without throwing", async () => {
      const malformedInputs = [
        `[palette\nname = "unclosed bracket`,
        `accent = "unclosed string`,
        `accent = 'unclosed single quote`,
        `accent = """unclosed triple quote`,
        `= "missing key"`,
        `key_without_equals`,
        `[[[[[[nested invalid brackets]]]]]]`,
        `palette = "string instead of table"`,
        `slots = 12345`,
        `glyphs = true`,
        `icons = true`,
        `name = \x00\x01\x02\x03`,
        `\x1b[31m[slots]\x1b[0m\ncwd = "red"`,
        `accent = # missing value with comment`,
        `accent = #\nmuted = "test"`,
        `${"a".repeat(10_000)} = "${"b".repeat(10_000)}"`,
        `[unknown_section]\nkey = 'value'`,
      ];

      for (const input of malformedInputs) {
        const engine = engineWith(input);
        const report = await engine.validate(NAMES_HOSTILE);
        expect({ input, valid: report.valid }).toEqual({ input, valid: false });
        expect(report.diagnostics.length).toBeGreaterThan(0);
        expect((await engine.resolve("claude", NAMES_HOSTILE)).usedFallback).toBe(true);
      }
    });

    test("judges a large table without exhausting memory or time", async () => {
      let largeToml = "[slots]\n";
      for (let i = 0; i < 500; i++) {
        largeToml += `custom_slot_${i} = "#${(i % 256).toString(16).padStart(2, "0")}0000"\n`;
      }
      const report = await engineWith(largeToml).validate(NAMES_HOSTILE);
      expect(report.valid).toBe(false);
      expect(report.diagnostics).toHaveLength(500);
      expect(report.diagnostics[0]).toMatchObject({
        code: "presentation.theme.key.unknown",
        path: "$.slots.custom_slot_0",
      });
    });
  });

  describe("partial semantic palettes and slot synthesis", () => {
    test("handles partial semantic palettes with 1 token", () => {
      const minimalPalette = parsedPalette({
        name: "OnlyAccent",
        accent: "#ff0077",
      });

      const theme = synthesizeTheme(minimalPalette);
      expect(theme.model_badge).toEqual(parseColor("#ff0077"));
      expect(theme.cwd).toEqual(NO_COLOR);
      expect(theme.state_idle).toEqual(NO_COLOR);
      expect(theme.tool_confirm).toEqual(NO_COLOR);

      for (const slot of ALL_COLOR_SLOTS) {
        expect(typeof theme[slot]).toBe("object");
      }
      expect(theme.icons).toBeDefined();
    });

    test("synthesizes a slot-only theme file (no tokens)", () => {
      const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_THEMES_DIR: "/themes" } });
      runtime.writeFileSync(
        "/themes/slots-only.toml",
        'icons = "ascii"\n\n[slots]\nmodel_badge = "#ff00aa"\ncwd = "yellow"\n',
      );
      const { theme, palette } = resolveTheme("slots-only", runtime);
      expect(palette).toEqual({ ...defaultPalette, name: "slots-only" });
      expect(theme.model_badge).toEqual(parseColor("#ff00aa"));
      expect(sgrOf(theme.cwd)).toBe("\x1b[33m");
      expect(theme.icons.git).toBe(ICON_PACKS.ascii.git);
    });
  });

  describe("colour parsing and normalization edge cases", () => {
    test("handles empty strings and null/undefined values in parseColor", () => {
      expect(parseColor("")).toEqual(NO_COLOR);
      expect(parseColor("   ")).toEqual(NO_COLOR);
      expect(parseColor(undefined)).toEqual(NO_COLOR);
      expect(parseColor(null as unknown as string)).toEqual(NO_COLOR);
    });
  });

  describe("icon pack resolution and per-glyph overrides", () => {
    test("handles all variations of pack names (case, whitespace, hyphens, underscores)", () => {
      expect(resolveIconSet("NERDFONTS")).toEqual(ICON_PACKS.nerdfonts);
      expect(resolveIconSet("nerd-fonts")).toEqual(ICON_PACKS.nerdfonts);
      expect(resolveIconSet("nerd_fonts")).toEqual(ICON_PACKS.nerdfonts);

      expect(resolveIconSet("UNICODE")).toEqual(ICON_PACKS.unicode);
      expect(resolveIconSet("  unicode  ")).toEqual(ICON_PACKS.unicode);

      expect(resolveIconSet("EMOJI")).toEqual(ICON_PACKS.emoji);
      // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- an icon-set name, not an encoding
      expect(resolveIconSet("ASCII")).toEqual(ICON_PACKS.ascii);
      expect(resolveIconSet("NONE")).toEqual(ICON_PACKS.none);
    });

    test("falls back to defaultIcons (unicode) on unknown pack names", () => {
      expect(resolveIconSet("wingdings")).toEqual(ICON_PACKS.unicode);
      expect(resolveIconSet("custom_nonexistent_pack")).toEqual(ICON_PACKS.unicode);
      expect(resolveIconSet("12345")).toEqual(ICON_PACKS.unicode);
      expect(resolveIconSet("")).toEqual(ICON_PACKS.unicode);
      expect(resolveIconSet(null as unknown as string)).toEqual(ICON_PACKS.unicode);
    });

    test("falls back to unicode for prototype-chain property names", () => {
      for (const name of ["constructor", "__proto__", "toString"]) {
        expect(resolveIconSet(name)).toEqual(ICON_PACKS.unicode);
      }
    });

    test("preserves empty string icon overrides", () => {
      const resolved = resolveIconSet("nerdfonts", { git: "", cwd: "" });
      expect(resolved.git).toBe("");
      expect(resolved.cwd).toBe("");
      expect(resolved.model).toBe(ICON_PACKS.nerdfonts.model);
    });

    test("filters out non-string values in overrides dictionary safely", () => {
      const overrides = {
        git: "🔱 ",
        model: 12_345 as unknown as string,
        cwd: null as unknown as string,
        pro: undefined as unknown as string,
        tasks: {} as unknown as string,
      };

      const resolved = resolveIconSet("unicode", overrides);
      expect(resolved.git).toBe("🔱 ");
      expect(resolved.model).toBe(ICON_PACKS.unicode.model);
      expect(resolved.cwd).toBe(ICON_PACKS.unicode.cwd);
      expect(resolved.pro).toBe(ICON_PACKS.unicode.pro);
      expect(resolved.tasks).toBe(ICON_PACKS.unicode.tasks);
    });

    test("guarantees immutability of ICON_PACKS presets", () => {
      const customResolved = resolveIconSet("nerdfonts");
      customResolved.git = "MODIFIED_GIT";
      const freshResolved = resolveIconSet("nerdfonts");
      expect(freshResolved.git).toBe(ICON_PACKS.nerdfonts.git);
      expect(freshResolved.git).not.toBe("MODIFIED_GIT");
    });
  });

  describe("filesystem discovery, error handling and unusual paths", () => {
    test("handles permission errors or read errors gracefully", () => {
      const mockRuntime = new MockPlatformRuntime();
      mockRuntime.writeFileSync("/mock/themes/unreadable.toml", "accent = 'red'");

      const originalRead = mockRuntime.readFileSync.bind(mockRuntime);
      mockRuntime.readFileSync = (p: string) => {
        if (p.includes("unreadable")) {
          throw new Error("EACCES: permission denied");
        }
        return originalRead(p);
      };

      expect(lookupTheme("/mock/themes/unreadable.toml", mockRuntime)).toMatchObject({
        kind: "unreadable",
        path: "/mock/themes/unreadable.toml",
        reason: "unreadable",
      });
      expect(resolveTheme("/mock/themes/unreadable.toml", mockRuntime)).toEqual({
        theme: defaultTheme,
        palette: defaultPalette,
      });
    });

    test("handles a directory named like a theme file", () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-dir-test-"));
      const directory = path.join(tempDir, "looks-like.toml");
      fs.mkdirSync(directory);
      try {
        expect(lookupTheme(directory)).toMatchObject({ kind: "unreadable", reason: "unreadable" });
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
