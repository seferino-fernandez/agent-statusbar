import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultConfig } from "../../src/config/cascade";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { NO_COLOR, parseColor } from "../../src/text/color";
import {
  BUILTIN_PALETTES,
  BUILTIN_THEMES,
  ICON_PACKS,
  defaultIcons,
  defaultPalette,
  lookupTheme,
  resolveTheme,
  synthesizeTheme,
} from "../../src/themes";
import type { IconPackName, Theme, ThemeIcons } from "../../src/themes";
import { ICON_PACK_NAMES, ICON_SLOT_NAMES, THEME_SLOT_NAMES } from "../../src/themes/slots";
import { sgrOf } from "../helpers/ansi";
import { renderHud } from "../helpers/providerRegistry";

// Derived, not retyped: `ICON_SLOT_NAMES` (src/themes/slots.ts) is the one enumeration every pack,
// the `ThemeIcons` type, and the widget catalog's slot claims are all built from, so a slot added
// there is covered here, and there is nothing left here to drift.
const ALL_ICON_SLOTS: Array<keyof ThemeIcons> = [...ICON_SLOT_NAMES];

/** Every slot's glyph in every pack, as shipped. */
const EXPECTED_GLYPHS: Record<keyof ThemeIcons, Record<IconPackName, string>> = {
  cwd: { nerdfonts: " ", unicode: "📁 ", emoji: "📁 ", ascii: "[d] ", none: "" },
  model: { nerdfonts: " ", unicode: "✦ ", emoji: "✨ ", ascii: "[m] ", none: "" },
  pro: { nerdfonts: " ", unicode: "★ ", emoji: "⭐ ", ascii: "[+] ", none: "" },
  git: { nerdfonts: " ", unicode: "⎇ ", emoji: "🌿 ", ascii: "[g] ", none: "" },
  reset: { nerdfonts: "↻ ", unicode: "↻ ", emoji: "🔄 ", ascii: "[r] ", none: "" },
  confirm: { nerdfonts: " ", unicode: "⚠ ", emoji: "⚠️ ", ascii: "[!] ", none: "" },
  sandbox: { nerdfonts: " ", unicode: "⛨ ", emoji: "🛡️ ", ascii: "[s] ", none: "" },
  execution_mode: { nerdfonts: " ", unicode: "⚡ ", emoji: "⚡ ", ascii: "[e] ", none: "" },
  subagents: { nerdfonts: "󰚩 ", unicode: "▲ ", emoji: "🤖 ", ascii: "[sub] ", none: "" },
  tasks: { nerdfonts: " ", unicode: "⚙ ", emoji: "⚙️ ", ascii: "[tsk] ", none: "" },
  battery: { nerdfonts: "󰁹 ", unicode: "▰ ", emoji: "🔋 ", ascii: "[bat] ", none: "" },
  host: { nerdfonts: "󰒋 ", unicode: "⌂ ", emoji: "🖥️ ", ascii: "[host] ", none: "" },
  todos: { nerdfonts: "󰄬 ", unicode: "☑ ", emoji: "☑️ ", ascii: "[todo] ", none: "" },
  pending_input: { nerdfonts: " ", unicode: "✉ ", emoji: "📬 ", ascii: "[in] ", none: "" },
  artifacts: { nerdfonts: " ", unicode: "◈ ", emoji: "📦 ", ascii: "[art] ", none: "" },
  rules: { nerdfonts: " ", unicode: "§ ", emoji: "📜 ", ascii: "[rul] ", none: "" },
  mcps: { nerdfonts: " ", unicode: "⬡ ", emoji: "🔌 ", ascii: "[mcp] ", none: "" },
  hooks: { nerdfonts: "󰛢 ", unicode: "⌁ ", emoji: "🪝 ", ascii: "[hok] ", none: "" },
  memory: { nerdfonts: "󰍛 ", unicode: "◉ ", emoji: "🧠 ", ascii: "[mem] ", none: "" },
};

// Derived rather than retyped, for the reason given above `ALL_ICON_SLOTS`: an enumeration
// retyped here cannot notice `THEME_SLOT_NAMES` growing.
const ALL_COLOR_SLOTS: Array<keyof Omit<Theme, "icons">> = [...THEME_SLOT_NAMES];

// The pack names are an iteration source, so a retyped list would let a sixth pack be built into
// `ICON_PACKS` by `ICON_PACK_NAMES` and then skipped by every loop below. `GLYPHS` and
// `EXPECTED_GLYPHS` are both keyed by `IconPackName`, so `tsc` would demand the glyph column, but
// only these loops check that column against the pack it claims to describe.
const ALL_PACK_NAMES: Array<IconPackName> = [...ICON_PACK_NAMES];

describe("exhaustive icon slots across all icon packs", () => {
  test("exact icon glyph matching for every pack and every slot", () => {
    // Driving the loop off `ICON_SLOT_NAMES` makes exhaustiveness structural: a slot added to the
    // enumeration and not to EXPECTED_GLYPHS fails here rather than quietly falling out of
    // coverage.
    //
    // The values themselves are pinned by hand on purpose. A glyph is user-visible output, and
    // changing one should be a decision somebody makes, not a diff that rides along.
    expect(Object.keys(EXPECTED_GLYPHS).sort()).toEqual([...ALL_ICON_SLOTS].sort());
    expect(ICON_PACKS.unicode).toBe(defaultIcons);

    for (const slot of ALL_ICON_SLOTS) {
      for (const pack of ALL_PACK_NAMES) {
        expect(ICON_PACKS[pack][slot], `${pack} pack, '${slot}' slot`).toBe(
          EXPECTED_GLYPHS[slot][pack],
        );
      }
    }
  });

  test("rendering icon-bearing readings uses each selected pack without invalid output", async () => {
    const fullPayload = {
      cwd: "/Users/dev/myproject",
      terminal_width: 140,
      session_id: "sess-all-icons",
      model: { id: "gemini-3.5-pro", display_name: "Gemini 3.5 Pro" },
      workspace: { current_dir: "myproject", project_dir: "myproject" },
      plan_tier: "Google AI Pro",
      agent_state: "working",
      cycle_mode: "plan",
      vcs: { type: "git" },
      sandbox: { enabled: true },
      tool_confirmation_pending: true,
      subagents: [{ name: "sub1" }, { name: "sub2" }],
      task_count: 3,
      pending_input_count: 2,
      artifact_count: 4,
      quota: {
        "gemini-5h": { remaining_fraction: 0.5, reset_in_seconds: 3600 },
      },
    };

    for (const packName of ALL_PACK_NAMES) {
      const theme = synthesizeTheme(defaultPalette, undefined, packName);
      const config = {
        ...defaultConfig(),
        theme,
        lines: [
          [
            { type: "model" },
            { type: "cwd" },
            { type: "git" },
            { type: "sandbox" },
            { type: "tool_confirmation" },
            { type: "execution_mode" },
            { type: "agent_state" },
          ],
          [{ type: "context" }, { type: "usage" }, { type: "counters" }],
        ],
      };

      const output = await renderHud(fullPayload, config, { branch: "main" });

      expect(output).not.toContain("undefined");
      expect(output).not.toContain("null");
      expect(output).not.toContain("NaN");

      if (packName === "ascii") {
        expect(output).toContain("[d] ");
        expect(output).toContain("[m] ");
        expect(output).toContain("[+] ");
        expect(output).toContain("[g] ");
        expect(output).toContain("[!] ");
        expect(output).toContain("[s] ");
        expect(output).toContain("[e] ");
      } else if (packName === "emoji") {
        expect(output).toContain("📁");
        expect(output).toContain("✨");
        expect(output).toContain("⭐");
        expect(output).toContain("🌿");
        expect(output).toContain("⚠️");
        expect(output).toContain("🛡️");
        expect(output).toContain("⚡");
      } else if (packName === "unicode") {
        expect(output).toContain("📁");
        expect(output).toContain("✦");
        expect(output).toContain("★");
        expect(output).toContain("⎇");
        expect(output).toContain("⚠");
        expect(output).toContain("⛨");
        expect(output).toContain("⚡");
      } else if (packName === "nerdfonts") {
        expect(output).toContain(" ");
        expect(output).toContain(" ");
        expect(output).toContain(" ");
        expect(output).toContain(" ");
        expect(output).toContain(" ");
        expect(output).toContain(" ");
      } else if (packName === "none") {
        expect(output).not.toContain("");
        expect(output).not.toContain("📁");
        expect(output).not.toContain("[d]");
      }
    }
  });
});

describe("TOML theme synthesis and registry invariants", () => {
  test("synthesizes slots from mixed colour formats, and an attribute-prefixed slot names no colour", () => {
    const tomlContent = `
accent = "rgb(100, 200, 255)"
muted = "#444444"
success = "green"
warning = "bright_yellow"
danger = "\\\\u001b[38;5;196m"
info = "cyan"
surface = "#101010"
text = "#ffffff"

[slots]
model_badge = "#ff00aa"
cwd = "bold rgb(255, 100, 0)"
counter_tasks = "underline magenta"
`;
    const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_THEMES_DIR: "/themes" } });
    runtime.writeFileSync("/themes/test.toml", tomlContent);
    const theme = resolveTheme("test", runtime).theme;

    expect(theme.model_badge).toEqual(parseColor("#ff00aa"));
    expect(theme.cwd).toEqual(NO_COLOR);
    expect(theme.counter_tasks).toEqual(NO_COLOR);
    expect(theme.state_idle).toEqual(parseColor("green"));
    expect(theme.state_auth).toEqual(parseColor("cyan"));
  });

  test("preserves built-in themes registry with one canonical hyphenated spelling", () => {
    const expectedBuiltins = [
      "agent-statusbar",
      "classic",
      "catppuccin-mocha",
      "tokyo-night",
      "dracula",
      "nord",
      "gruvbox",
      "cyberpunk",
      "minimal-mono",
    ];

    for (const name of expectedBuiltins) {
      expect(BUILTIN_THEMES[name]).toBeDefined();
      expect(BUILTIN_PALETTES[name]).toBeDefined();
      const resolved = resolveTheme(name);
      for (const slot of ALL_COLOR_SLOTS) {
        expect(sgrOf(resolved.theme[slot]).length).toBeGreaterThan(0);
      }
    }
  });

  test("partial TOML palette inherits defaultPalette tokens cleanly", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-partial-"));
    try {
      const tomlPath = path.join(tmpDir, "partial-palette.toml");
      fs.writeFileSync(tomlPath, 'accent = "#ff8800"\n', "utf8");

      const result = lookupTheme(tomlPath);
      expect(result.kind).toBe("file");
      if (result.kind !== "file") {
        return;
      }
      const loaded = result.resolution;

      expect(loaded.theme.model_badge).toEqual(parseColor("#ff8800"));
      expect(loaded.theme.git_branch).toEqual(parseColor("#ff8800"));
      expect(loaded.theme.state_idle).toEqual(defaultPalette.success);
      expect(loaded.theme.state_auth).toEqual(defaultPalette.info);
      expect(loaded.theme.tool_confirm).toEqual(defaultPalette.danger);
      expect(loaded.theme.icons.git).toBe(defaultIcons.git);
      expect(loaded.palette.name).toBe("partial-palette");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
