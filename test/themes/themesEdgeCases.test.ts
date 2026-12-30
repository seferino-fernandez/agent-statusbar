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
import { parsedPalette } from "../helpers/ansi";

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
