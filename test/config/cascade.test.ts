import { tomlSource } from "../helpers/config";
import { describe, expect, test } from "bun:test";
import { resolveAuthoredConfig } from "../../src/config/authoredEngine";
import { UNMAPPED_AGENT_FALLBACK_PRESET } from "../../src/config/types";
import { cascade, presetScopes, resolveTrustedProviderDefault } from "../../src/config/cascade";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { BUILTIN_PRESETS } from "../../src/presets/data";
import { parseColor } from "../../src/text/color";
import { BUILTIN_PALETTES, BUILTIN_THEMES, ICON_PACKS } from "../../src/themes";
import { THEME_SLOTS, THEME_SLOT_NAMES } from "../../src/themes/slots";
import type { ThemeSlot } from "../../src/themes/slots";
import { PROVIDER_DEFAULT_PRESETS } from "../../src/providers/defaults";
import type { BuiltinPresetName, PresetConfig } from "../../src/presets/types";

const BUILTIN_NAMES = Object.keys(BUILTIN_PRESETS) as Array<BuiltinPresetName>;
/** Both providers' agent keys, and one that no provider maps. */
const AGENT_KEYS = [...Object.keys(PROVIDER_DEFAULT_PRESETS), "unmapped-agent"];

function frozenThroughout(value: unknown, path = "$"): Array<string> {
  if (typeof value !== "object" || value === null) {
    return [];
  }
  const unfrozen = Object.isFrozen(value) ? [] : [path];
  return Object.entries(value)
    .flatMap(([key, child]) => frozenThroughout(child, `${path}.${key}`))
    .concat(unfrozen);
}

/**
 * Both of ConfigEngine's entrances are one cascade.
 *
 * ConfigEngine has two entrances (the fast path's trusted provider default, and the authored path
 * for any document at all), and both are one `cascade` call with a different number of layers, so
 * a machine with no configuration and a machine with an empty one must resolve to the same object,
 * member for member. The both-paths test below is what says so, for every agent over an empty
 * document; delete it and the two can silently drift apart.
 */
describe("one cascade", () => {
  test("both resolutions are frozen all the way down", () => {
    const runtime = new MockPlatformRuntime();
    const trusted = resolveTrustedProviderDefault("claude", "default", runtime);
    const authored = resolveAuthoredConfig(
      runtime,
      PROVIDER_DEFAULT_PRESETS,
      "claude",
      tomlSource("", "<empty>"),
    ).config;

    expect(Object.isFrozen(trusted)).toBe(true);
    expect(Object.isFrozen(authored)).toBe(true);
    expect(frozenThroughout(trusted)).toEqual([]);
    expect(frozenThroughout(authored)).toEqual([]);
  });

  /**
   * PRODUCTION SAFETY, NOT REGRESSION COVER. Deleting this test silently reopens the
   * malformed built-in hole.
   *
   * `src/config/cascade.ts`'s `resolveTrustedProviderDefault` reads `BUILTIN_PRESETS` raw and
   * emits no diagnostics, because the render path must not load the validator. What
   * makes that shortcut sound is that it is proved to return exactly what the validating path
   * returns, for every built-in, which is this test. Together with
   * `test/presets/presets.test.ts`'s "a built-in's trusted resolution is exactly what the
   * validator would produce", which holds every built-in table to the grammar, it is the entire
   * safety net for a fast path that has no opinion about what it is carrying.
   */
  test.each(BUILTIN_NAMES)(
    "the trusted default for '%s' equals the same preset applied through the authored path",
    (name) => {
      // Every agent key the engine can be asked about: both providers, and a key no provider
      // maps, because a preset resolves per agent (its root, then that agent's own scope) and the
      // trusted path memoizes per agent key.
      for (const agent of AGENT_KEYS) {
        const runtime = new MockPlatformRuntime();
        const trusted = resolveTrustedProviderDefault(agent, name, runtime);

        const authored = resolveAuthoredConfig(
          runtime,
          { [agent]: name },
          agent,
          tomlSource("", "<empty>"),
        );

        expect({ agent, config: authored.config }).toStrictEqual({ agent, config: trusted! });
      }
    },
  );

  test("an agent no provider maps gets the unmapped fallback preset on both paths", () => {
    for (const agent of AGENT_KEYS) {
      const runtime = new MockPlatformRuntime();
      const trusted = resolveTrustedProviderDefault(agent, UNMAPPED_AGENT_FALLBACK_PRESET, runtime);
      // No map entry at all, so the authored engine falls back on its own.
      const authored = resolveAuthoredConfig(runtime, {}, agent, tomlSource("", "<empty>"));

      expect({ agent, config: authored.config }).toStrictEqual({ agent, config: trusted! });
    }
  });

  test("the trusted-default memo separates automatic theme and colour environments", () => {
    const classic = resolveTrustedProviderDefault("claude", "default", new MockPlatformRuntime());
    const truecolor = resolveTrustedProviderDefault(
      "claude",
      "default",
      new MockPlatformRuntime({ env: { COLORTERM: "truecolor" } }),
    );
    const noColor = resolveTrustedProviderDefault(
      "claude",
      "default",
      new MockPlatformRuntime({ env: { NO_COLOR: "1" } }),
    );

    expect(classic?.palette.name).toBe("Classic");
    expect(truecolor?.palette.name).toBe("agent-statusbar");
    expect(noColor?.color).toBe(false);
    expect(truecolor).not.toBe(classic);
    expect(noColor).not.toBe(classic);
  });

  test("an empty scope list is the bare default, and scopes narrow it left to right", () => {
    const runtime = new MockPlatformRuntime();
    const bare = cascade([], runtime);
    const minimal = presetScopes(BUILTIN_PRESETS.minimal, "claude");
    const withPreset = cascade(minimal, runtime);
    const overridden = cascade([...minimal, { color: false }], runtime);

    expect(bare.separator).toBe(" │ ");
    expect(withPreset.separator).toBe("  ");
    expect(bare.color).toBe(true);
    expect(overridden.color).toBe(false);
    expect(overridden.separator).toBe("  ");
  });

  test("a preset applies to one agent as its root scope, then that agent's own scope", () => {
    const runtime = new MockPlatformRuntime();
    const preset: PresetConfig = {
      separator: " ~ ",
      layout: { lines: [[{ type: "model" }]] },
      agents: {
        claude: { separator: " ! ", widgets: { model: { bold: true } } },
        antigravity: { layout: { lines: [[{ type: "cwd" }]] } },
      },
    };

    expect(presetScopes(preset, "claude")).toEqual([preset, preset.agents!.claude!]);
    expect(presetScopes(preset, "codex")).toEqual([preset]);
    // A name the prototype answers is not an agent scope the preset wrote.
    expect(presetScopes(preset, "constructor")).toEqual([preset]);

    const claude = cascade(presetScopes(preset, "claude"), runtime);
    expect(claude.separator).toBe(" ! ");
    expect(claude.lines).toEqual([[{ type: "model", bold: true }]]);
    const antigravity = cascade(presetScopes(preset, "antigravity"), runtime);
    expect(antigravity.separator).toBe(" ~ ");
    expect(antigravity.lines).toEqual([[{ type: "cwd" }]]);
  });

  test("layer zero selects agent-statusbar only for truecolor terminals", () => {
    const truecolor = cascade([], new MockPlatformRuntime({ env: { COLORTERM: "truecolor" } }));
    const classic = cascade([], new MockPlatformRuntime());

    expect(truecolor.palette.name).toBe("agent-statusbar");
    expect(classic.palette.name).toBe("Classic");
  });

  test("NO_COLOR disables layer zero while an authored color statement still wins", () => {
    const runtime = new MockPlatformRuntime({ env: { NO_COLOR: "0" } });

    expect(cascade([], runtime).color).toBe(false);
    expect(cascade([{ color: true }], runtime).color).toBe(true);
    expect(cascade([{ color: false }], runtime).color).toBe(false);
  });

  // A preset's scope and an authored scope are one shape applied by one function, so one scope
  // naming `auto` covers both.
  test("auto is accepted as a scope's theme name", () => {
    const runtime = new MockPlatformRuntime({ env: { COLORTERM: "24bit" } });

    expect(cascade([{ theme: { name: "auto" } }], runtime).palette.name).toBe("agent-statusbar");
  });
});

function resolve(content: string, agent: string = "claude", runtime = new MockPlatformRuntime()) {
  return resolveAuthoredConfig(
    runtime,
    PROVIDER_DEFAULT_PRESETS,
    agent,
    tomlSource(content, "/config.toml"),
  );
}

/** Every slot whose palette default is `token`. */
function slotsOf(token: string): Array<ThemeSlot> {
  return THEME_SLOT_NAMES.filter((slot) => THEME_SLOTS[slot] === token);
}

/**
 * The theme is authored as a palette, and merged key by key.
 *
 * `[theme]` holds a `name`, the nine palette tokens and `icons`; `[theme.slots]` holds per-slot
 * overrides. Every key is its own statement: the last layer (preset, then global, then agent)
 * to set `name`, a token, or a slot wins that key alone. The palette of the winning `name` takes
 * the merged tokens, the slots are synthesized once from that palette, and the merged slot
 * overrides go on last.
 */
describe("the authored theme", () => {
  const AGENTS = ["claude", "antigravity"] as const;
  const RED = parseColor("#ff0000");
  const BLUE = parseColor("#0000ff");
  const GREEN = parseColor("#00ff00");

  test("an accent override validates clean and repaints every slot drawn from accent", () => {
    for (const agent of AGENTS) {
      const result = resolve('[theme]\naccent = "#ff0000"\n', agent);

      expect(result.diagnostics).toEqual([]);
      expect(result.usedFallback).toBe(false);
      expect(result.config.palette.accent).toEqual(RED);
      expect(slotsOf("accent").length).toBeGreaterThan(0);
      for (const slot of slotsOf("accent")) {
        expect(result.config.theme[slot]).toEqual(RED);
      }
      // Nothing that was not drawn from accent moved.
      const untouched = resolve("", agent).config;
      for (const slot of THEME_SLOT_NAMES.filter((name) => THEME_SLOTS[name] !== "accent")) {
        expect(result.config.theme[slot]).toEqual(untouched.theme[slot]);
      }
    }
  });

  test("a [theme.slots] override sets that one slot and nothing else", () => {
    for (const agent of AGENTS) {
      const result = resolve('[theme.slots]\nmodel_badge = "#ff0000"\n', agent);
      const untouched = resolve("", agent).config;

      expect(result.diagnostics).toEqual([]);
      expect(result.config.theme.model_badge).toEqual(RED);
      expect(result.config.palette).toEqual(untouched.palette);
      for (const slot of THEME_SLOT_NAMES.filter((name) => name !== "model_badge")) {
        expect(result.config.theme[slot]).toEqual(untouched.theme[slot]);
      }
    }
  });

  test("a name and a token give that theme's palette with the token replaced, synthesized", () => {
    const result = resolve('[theme]\nname = "nord"\naccent = "#ff0000"\n');

    expect(result.diagnostics).toEqual([]);
    expect(result.config.palette).toEqual({ ...BUILTIN_PALETTES.nord!, accent: RED });
    for (const slot of slotsOf("accent")) {
      expect(result.config.theme[slot]).toEqual(RED);
    }
    // A slot drawn from an untouched token keeps Nord's own value, tuning included.
    expect(result.config.theme.state_busy).toEqual(BUILTIN_THEMES.nord!.state_busy);
    expect(result.config.theme.cwd).toEqual(BUILTIN_THEMES.nord!.cwd);
  });

  describe("precedence, global then agent", () => {
    test("a global slot override survives an agent layer that sets accent", () => {
      const result = resolve(
        '[theme.slots]\nmodel_badge = "#0000ff"\n\n[agents.claude.theme]\naccent = "#ff0000"\n',
      );

      expect(result.diagnostics).toEqual([]);
      expect(result.config.theme.model_badge).toEqual(BLUE);
      expect(result.config.theme.git_branch).toEqual(RED);
    });

    test("a global slot override survives an agent layer that sets name", () => {
      const result = resolve(
        '[theme.slots]\nmodel_badge = "#0000ff"\n\n[agents.claude.theme]\nname = "nord"\n',
      );

      expect(result.config.palette.name).toBe(BUILTIN_PALETTES.nord!.name);
      expect(result.config.theme.model_badge).toEqual(BLUE);
      expect(result.config.theme.cwd).toEqual(BUILTIN_THEMES.nord!.cwd);
    });

    test("a global accent survives an agent layer's name", () => {
      const result = resolve(
        '[theme]\naccent = "#ff0000"\n\n[agents.claude.theme]\nname = "nord"\n',
      );

      expect(result.config.palette).toEqual({ ...BUILTIN_PALETTES.nord!, accent: RED });
      for (const slot of slotsOf("accent")) {
        expect(result.config.theme[slot]).toEqual(RED);
      }
    });

    test("when both layers set the same key, the agent layer wins it", () => {
      const result = resolve(
        [
          "[theme]",
          'name = "gruvbox"',
          'accent = "#ff0000"',
          'info = "#00ff00"',
          "[theme.slots]",
          'cwd = "#ff0000"',
          'model_badge = "#00ff00"',
          "",
          "[agents.claude.theme]",
          'name = "nord"',
          'accent = "#0000ff"',
          "[agents.claude.theme.slots]",
          'cwd = "#0000ff"',
          "",
        ].join("\n"),
      );

      expect(result.diagnostics).toEqual([]);
      expect(result.config.palette).toEqual({
        ...BUILTIN_PALETTES.nord!,
        accent: BLUE,
        info: GREEN,
      });
      expect(result.config.theme.cwd).toEqual(BLUE);
      expect(result.config.theme.model_badge).toEqual(GREEN);
      expect(result.config.theme.git_branch).toEqual(BLUE);
      // The other agent never sees the agent layer.
      const antigravity = resolve(
        '[theme]\nname = "gruvbox"\naccent = "#ff0000"\n\n[agents.claude.theme]\nname = "nord"\n',
        "antigravity",
      );
      expect(antigravity.config.palette).toEqual({
        ...BUILTIN_PALETTES.gruvbox!,
        accent: RED,
      });
    });

    test("a preset's theme is overridden key by key by the global layer", () => {
      const runtime = new MockPlatformRuntime();
      runtime.writeFileSync(
        "/presets/tinted.toml",
        [
          "[layout]",
          'lines = [["model", "cwd"]]',
          "[theme]",
          'name = "nord"',
          'accent = "#ff0000"',
          'info = "#ff0000"',
          "[theme.slots]",
          'cwd = "#00ff00"',
          "",
        ].join("\n"),
      );
      const result = resolve(
        '[theme]\naccent = "#0000ff"\n\n[layout]\npreset = "/presets/tinted.toml"\n',
        "claude",
        runtime,
      );

      expect(result.diagnostics).toEqual([]);
      expect(result.config.palette).toEqual({
        ...BUILTIN_PALETTES.nord!,
        accent: BLUE,
        info: RED,
      });
      expect(result.config.theme.cwd).toEqual(GREEN);
      expect(result.config.theme.model_badge).toEqual(BLUE);

      // The built-in preset's name survives a global token override the same way.
      const cyberpunk = resolve('[theme]\ninfo = "#ff0000"\n\n[layout]\npreset = "cyberpunk"\n');
      expect(cyberpunk.config.palette).toEqual({
        ...BUILTIN_PALETTES.cyberpunk!,
        info: RED,
      });
    });
  });

  test("the record of what was authored holds the strings as written, merged per key", () => {
    const result = resolve(
      [
        "[theme]",
        'name = "nord"',
        'accent = "#ff0000"',
        'icons = "ascii"',
        "[theme.slots]",
        'cwd = "cyan"',
        "",
        "[agents.claude.theme.glyphs]",
        'git = "G"',
        "",
      ].join("\n"),
    );

    expect(result.config.authoredTheme).toEqual({
      name: "nord",
      palette: { accent: "#ff0000" },
      slots: { cwd: "cyan" },
      iconPack: "ascii",
      glyphs: { git: "G" },
    });
    expect(result.config.theme.icons).toEqual({ ...ICON_PACKS.ascii, git: "G" });
    // The trusted fast path records a built-in preset's theme name too, and nothing more.
    expect(
      resolveTrustedProviderDefault("claude", "cyberpunk", new MockPlatformRuntime())
        ?.authoredTheme,
    ).toEqual({
      name: "cyberpunk",
      palette: {},
      slots: {},
      glyphs: {},
    });
    expect(
      resolveTrustedProviderDefault("claude", "default", new MockPlatformRuntime())?.authoredTheme,
    ).toEqual({
      palette: {},
      slots: {},
      glyphs: {},
    });
  });
});

/**
 * Where an agent scope's selected preset goes in the authored order: immediately before the scope
 * that named it, so every key the agent scope wrote by hand lands on top of the preset's. The
 * engine lists the two in that order; nothing else in the suite resolves an agent scope that both
 * names a preset and writes the same keys, so this is the test that notices if they swap.
 */
describe("a preset an agent scope selects", () => {
  /** A preset that writes a separator, a grid, and a task row with breakpoints of its own. */
  const PRESET = [
    'separator = " ~ "',
    "",
    "[layout]",
    'lines = [["model", "cwd"]]',
    "",
    "[agents.claude.agent_panel]",
    'line = ["status", "model", "elapsed"]',
    "",
    "[[agents.claude.agent_panel.breakpoints]]",
    "min_width = 100",
    'line = ["status", "model", "effort", "elapsed"]',
    "",
  ].join("\n");

  function resolve(content: string) {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_PRESETS_DIR", "/presets");
    runtime.writeFileSync("/presets/paneled.toml", PRESET);
    const resolution = resolveAuthoredConfig(
      runtime,
      PROVIDER_DEFAULT_PRESETS,
      "claude",
      tomlSource(content, "/config.toml"),
    );
    expect(resolution.diagnostics).toEqual([]);
    expect(resolution.usedFallback).toBe(false);
    return resolution.config;
  }

  /** An agent scope that names the preset and writes a separator and a task row of its own. */
  const AGENT_SCOPE = [
    "[agents.claude]",
    'separator = " ! "',
    "",
    "[agents.claude.layout]",
    'preset = "paneled"',
    "",
    "[agents.claude.agent_panel]",
    'line = ["identity"]',
    "",
  ].join("\n");

  test("goes beneath the agent scope's own keys: its separator wins", () => {
    const config = resolve(AGENT_SCOPE);

    // The preset was selected and applied: the grid it wrote, and the agent scope did not, is here.
    expect(config.lines).toEqual([[{ type: "model" }, { type: "cwd" }]]);
    expect(config.separator).toBe(" ! ");
  });

  test("a hand-written task row in the agent scope replaces the preset's wholesale", () => {
    const config = resolve(AGENT_SCOPE);

    // The agent scope's row is the row, whole: none of the preset's members or breakpoints.
    expect(config.agentPanel).toEqual({ line: [{ type: "identity" }] });
    expect(config.agentPanel?.breakpoints).toBeUndefined();
  });

  test("still supplies every key the agent scope left unwritten", () => {
    const config = resolve('[agents.claude.layout]\npreset = "paneled"\n');

    expect(config.separator).toBe(" ~ ");
    expect(config.agentPanel).toEqual({
      line: [{ type: "status" }, { type: "model" }, { type: "elapsed" }],
      breakpoints: [
        {
          min_width: 100,
          line: [{ type: "status" }, { type: "model" }, { type: "effort" }, { type: "elapsed" }],
        },
      ],
    });
  });
});

function resolvePreset(content: string, agent = "claude") {
  const runtime = new MockPlatformRuntime();
  const resolution = resolveAuthoredConfig(
    runtime,
    PROVIDER_DEFAULT_PRESETS,
    agent,
    tomlSource(content, "/config.toml"),
  );
  expect(resolution.diagnostics).toEqual([]);
  expect(resolution.usedFallback).toBe(false);
  return resolution.config;
}

/**
 * `layout.drop_marker_only_rows` is the one layout key that is a policy rather than a grid, and it
 * cascades like any other scalar: a valid authored value reaches `Config.layout`, and an agent
 * scope's value beats the global one for that agent alone.
 */
describe("layout.drop_marker_only_rows", () => {
  test("authored at global scope, it is on the resolved layout for every agent", () => {
    const content = '[layout]\ndrop_marker_only_rows = "never"\n';

    for (const agent of ["claude", "antigravity"]) {
      expect(resolvePreset(content, agent).layout?.drop_marker_only_rows).toBe("never");
    }
  });

  test("an agent scope's value beats the global one for that agent and not the other", () => {
    const content = [
      "[layout]",
      'drop_marker_only_rows = "never"',
      "",
      "[agents.claude.layout]",
      'drop_marker_only_rows = "always"',
      "",
    ].join("\n");

    expect(resolvePreset(content, "claude").layout?.drop_marker_only_rows).toBe("always");
    expect(resolvePreset(content, "antigravity").layout?.drop_marker_only_rows).toBe("never");
  });
});
