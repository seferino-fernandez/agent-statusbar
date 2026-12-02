import { describe, expect, test } from "bun:test";
import { NO_COLOR, parseColor } from "../../src/text/color";
import type { Color } from "../../src/text/color";
import { ConfigEngine } from "../../src/config/engine";
import { defaultConfig } from "../../src/config/cascade";
import { classifyColor, descriptorColor, resolveColorToken } from "../../src/config/colorTokens";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { ProviderRegistry } from "../../src/providers/registry";
import { BUILTIN_PALETTES, BUILTIN_THEMES, defaultPalette } from "../../src/themes";
import { sgrOf } from "../helpers/ansi";
import { resolvedConfig, tomlSource } from "../helpers/config";

const tokyo = BUILTIN_PALETTES["tokyo-night"]!;
const classic = BUILTIN_PALETTES.classic!;

describe("resolveColorToken", () => {
  test("resolves the same token differently under different palettes", () => {
    // A semantic name must not be fixed to one value, and parseColor's global memo must never
    // see the name itself.
    const underTokyo = resolveColorToken("palette.surface", { palette: tokyo });
    const underCyberpunk = resolveColorToken("palette.surface", {
      palette: BUILTIN_PALETTES.cyberpunk!,
    });
    expect(underTokyo).toEqual(parseColor("#24283b"));
    expect(underCyberpunk).toEqual(parseColor("#1a102f"));
    expect(underTokyo).not.toEqual(underCyberpunk);
  });

  test("paints minimal-mono's accent bright white on either channel", () => {
    const mono = BUILTIN_PALETTES["minimal-mono"]!;
    const accent = resolveColorToken("palette.accent", { palette: mono });
    expect(sgrOf(accent, "fg")).toBe("\x1b[97m");
    expect(sgrOf(accent, "bg")).toBe("\x1b[107m");
  });

  test("resolves theme.<slot> from the synthesized slots", () => {
    const theme = defaultConfig().theme;
    expect(resolveColorToken("theme.git_branch", { theme })).toEqual(theme.git_branch);
    expect(resolveColorToken("theme.icons", { theme })).toEqual(NO_COLOR);
  });

  test("leaves a bare token name unresolved, so it renders unstyled", () => {
    // One spelling per token: only `palette.<token>` reaches the palette.
    expect(resolveColorToken("surface", { palette: tokyo })).toEqual(NO_COLOR);
    expect(resolveColorToken("success", { palette: tokyo })).toEqual(NO_COLOR);
    expect(resolveColorToken("palette.surface", { palette: tokyo })).toEqual(parseColor("#24283b"));
  });

  test("leaves `muted` meaning the built-in colour name", () => {
    // `muted` is the single overlap between the palette tokens and the built-in colour names.
    // Bare `muted` is the colour name; the one token spelling, `palette.muted`, reaches the palette.
    expect(classifyColor("muted")).toEqual({ kind: "named", name: "muted" });
    expect(resolveColorToken("muted", { palette: tokyo })).toEqual(parseColor("gray"));
    expect(resolveColorToken("palette.muted", { palette: tokyo })).toEqual(parseColor("#565f89"));
  });

  test("parses every other colour form, and takes a raw escape as no colour", () => {
    const cases: ReadonlyArray<readonly [string, Color]> = [
      ["#ff0000", { kind: "rgb", r: 255, g: 0, b: 0 }],
      ["rgb(1,2,3)", { kind: "rgb", r: 1, g: 2, b: 3 }],
      ["color(208)", { kind: "ansi256", index: 208 }],
      ["42", { kind: "ansi256", index: 42 }],
      ["blue", { kind: "ansi16", index: 4 }],
      ["", { kind: "none" }],
    ];
    for (const [value, color] of cases) {
      expect(resolveColorToken(value, { palette: tokyo })).toEqual(color);
    }
    expect(resolveColorToken("\x1b[31m", { palette: tokyo })).toEqual(NO_COLOR);
  });

  test("resolves an unknown namespaced token to no colour", () => {
    expect(resolveColorToken("palette.nope", { palette: tokyo })).toEqual(NO_COLOR);
    expect(resolveColorToken("theme.nope", { theme: defaultConfig().theme })).toEqual(NO_COLOR);
  });
});

/**
 * A reference writes its colour's bytes on the foreground and the background channel alike. Each
 * row's bytes are pinned: Classic for ANSI-16 (and its 256-colour orange), Tokyo Night for
 * truecolor.
 */
describe("a palette. or theme. reference writes the same colour on both channels", () => {
  const ROWS: ReadonlyArray<readonly [theme: string, ref: string, fg: string, bg: string]> = [
    ["classic", "theme.git_branch", "\x1b[35m", "\x1b[45m"],
    ["classic", "theme.progress_medium_high", "\x1b[38;5;208m", "\x1b[48;5;208m"],
    ["classic", "palette.success", "\x1b[32m", "\x1b[42m"],
    ["classic", "palette.surface", "", ""],
    ["tokyo-night", "theme.git_branch", "\x1b[38;2;187;154;247m", "\x1b[48;2;187;154;247m"],
    [
      "tokyo-night",
      "theme.progress_medium_high",
      "\x1b[38;2;255;158;100m",
      "\x1b[48;2;255;158;100m",
    ],
    ["tokyo-night", "theme.detail", "\x1b[38;2;169;177;214m", "\x1b[48;2;169;177;214m"],
    ["tokyo-night", "palette.success", "\x1b[38;2;158;206;106m", "\x1b[48;2;158;206;106m"],
    ["tokyo-night", "palette.info", "\x1b[38;2;125;207;255m", "\x1b[48;2;125;207;255m"],
  ];

  test.each(ROWS)("%s %s", (name, ref, fg, bg) => {
    const source = { palette: BUILTIN_PALETTES[name]!, theme: BUILTIN_THEMES[name]! };
    const resolved = resolveColorToken(ref, source);
    expect(sgrOf(resolved, "fg")).toBe(fg);
    expect(sgrOf(resolved, "bg")).toBe(bg);
    // The descriptor path says the same, or nothing at all for an unpainted token.
    const described = descriptorColor(ref, source) ?? NO_COLOR;
    expect(sgrOf(described, "fg")).toBe(fg);
    expect(sgrOf(described, "bg")).toBe(bg);
  });
});

describe("descriptorColor", () => {
  const source = { palette: classic, theme: BUILTIN_THEMES.classic! };

  test("says nothing for an absent or empty field, or an unpainted token", () => {
    // An empty colour and no colour are the same instruction, so the
    // widget falls back to its own colour. Classic's `text` token is unpainted.
    expect(descriptorColor(undefined, source)).toBeUndefined();
    expect(descriptorColor("", source)).toBeUndefined();
    expect(descriptorColor("palette.text", source)).toBeUndefined();
  });

  test("keeps an authored colour that paints nothing, so the widget does not fall back", () => {
    expect(descriptorColor("nope", source)).toEqual(NO_COLOR);
    expect(descriptorColor("ansi256:999", source)).toEqual(NO_COLOR);
    expect(descriptorColor("\x1b[35m", source)).toEqual(NO_COLOR);
  });

  test("is the referenced value, or the parsed spelling", () => {
    expect(descriptorColor("palette.accent", source)).toEqual(classic.accent);
    expect(descriptorColor("theme.git_branch", source)).toEqual(source.theme.git_branch);
    expect(descriptorColor("#123456", source)).toEqual(parseColor("#123456"));
  });
});

describe("descriptor colour resolution", () => {
  test("keeps a palette-less custom theme and its semantic tokens on one Classic resolution", async () => {
    const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_THEMES_DIR: "/themes" } });
    runtime.writeFileSync("/themes/classic-slots.toml", '[slots]\ncwd = "#123456"\n');

    const config = (
      await new ConfigEngine(runtime, { antigravity: "default", claude: "default" }).resolve(
        "antigravity",
        tomlSource(
          {
            theme: { name: "classic-slots" },
            layout: { lines: [[{ type: "cwd", fg: "palette.accent" }]] },
          },
          "/config.toml",
        ),
      )
    ).config;

    expect(sgrOf(config.theme.cwd)).toBe("\x1b[38;2;18;52;86m");
    expect(config.palette.name).toBe("classic-slots");
    expect(config.palette.accent).toEqual(defaultPalette.accent);
    expect(descriptorColor(config.lines[0]![0]!.fg, config)).toEqual(defaultPalette.accent);
  });

  test.each([["detail_fg"]] as const)(
    "resolves palette.detail in %s from the active palette",
    async (field) => {
      const tokyoConfig = await resolvedConfig({
        theme: { name: "tokyo-night" },
        layout: { lines: [[{ type: "model", [field]: "palette.detail" }]] },
      });
      const cyberpunkConfig = await resolvedConfig({
        theme: { name: "cyberpunk" },
        layout: { lines: [[{ type: "model", [field]: "palette.detail" }]] },
      });
      const underTokyo = descriptorColor(tokyoConfig.lines[0]![0]![field], tokyoConfig);
      const underCyberpunk = descriptorColor(cyberpunkConfig.lines[0]![0]![field], cyberpunkConfig);

      expect(underTokyo).toEqual(tokyo.detail);
      expect(underCyberpunk).toEqual(BUILTIN_PALETTES.cyberpunk!.detail);
      expect(underTokyo).not.toEqual(underCyberpunk);
    },
  );

  test("resolves fg and bg against the config's palette, keeping the reference as authored", async () => {
    const config = await resolvedConfig({
      theme: { name: "tokyo-night" },
      layout: { lines: [[{ type: "model", fg: "palette.accent", bg: "palette.surface" }]] },
    });
    const descriptor = config.lines[0]![0]!;
    // The resolved Config keeps what was written, so `config show` prints it back.
    expect(descriptor.fg).toBe("palette.accent");
    expect(descriptor.bg).toBe("palette.surface");
    expect(descriptorColor(descriptor.fg, config)).toEqual(parseColor("#7aa2f7"));
    expect(descriptorColor(descriptor.bg, config)).toEqual(parseColor("#24283b"));
  });
});

describe("preset-declared themes", () => {
  test("resolves a theme named by a preset into a Theme object", async () => {
    // A preset's `theme` must arrive resolved: carried across as raw authored data, it leaves
    // `config.theme.icons` undefined and collapses the whole statusline to a single segment.
    const config = await resolvedConfig({ layout: { preset: "cyberpunk" } });
    expect(typeof config.theme).toBe("object");
    expect(typeof config.theme.icons).toBe("object");
    expect(sgrOf(config.theme.model_badge)).toBe("\x1b[38;2;255;0;127m");
  });

  test("tracks the palette alongside the theme a preset names", async () => {
    const config = await resolvedConfig({ layout: { preset: "cyberpunk" } });
    expect(config.palette.surface).toEqual(parseColor("#1a102f"));
  });

  test("keeps theme and palette in step when the user names a theme", async () => {
    const config = await resolvedConfig({ theme: { name: "gruvbox" } });
    expect(config.palette.accent).toEqual(parseColor("#d3869b"));
    expect(sgrOf(config.theme.git_branch)).toBe("\x1b[38;2;177;98;134m");
  });

  test("defaults the palette when nothing names a theme", () => {
    expect(sgrOf(defaultConfig().palette.accent)).toBe("\x1b[34m");
  });
});

const model = (fg: string) => `[layout]\nlines = [[{ type = "model", fg = "${fg}" }]]\n`;

/**
 * One spelling per token, at the terminal.
 *
 * `palette.<token>` and `theme.<slot>` are the only token spellings. A bare token name is an
 * unknown colour: it is warned about as rendering unstyled, and it does. `muted` is the one bare
 * token name that still paints, because it is a built-in colour name.
 */
describe("descriptor and theme colours as rendered", () => {
  const PAYLOAD = JSON.stringify({
    cwd: "agent-statusbar",
    workspace: { current_dir: "agent-statusbar", project_dir: "agent-statusbar" },
    model: { display_name: "Claude Opus" },
    context_window: { used_percentage: 12 },
  });

  async function render(content: string) {
    const runtime = new MockPlatformRuntime({
      env: { COLORTERM: "truecolor", AGENT_STATUSBAR_COLUMNS: "200" },
    });
    const source = tomlSource(content, "/config.toml");
    const [output, report] = await Promise.all([
      new ProviderRegistry({ runtime }).render({
        input: PAYLOAD,
        agent: "claude",
        configSource: source,
      }),
      new ConfigEngine(runtime).validate(source),
    ]);
    return { output, diagnostics: report.diagnostics };
  }

  test(`claude: a bare token name warns and renders without SGR`, async () => {
    const { output, diagnostics } = await render(model("accent"));

    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "presentation.color.unknown",
        severity: "warning",
        path: "$.layout.lines[0][0].fg",
        message: "Unrecognized color 'accent' in 'fg'; it will render unstyled.",
      }),
    ]);
    expect(output).toContain("Opus");
    expect(output).not.toContain("\x1b[");
  });

  test(`claude: palette.<token> and theme.<slot> render, and bare muted is grey`, async () => {
    const accent = sgrOf(BUILTIN_PALETTES["agent-statusbar"]!.accent);
    for (const [fg, sgr] of [
      ["palette.accent", accent],
      ["theme.model_badge", sgrOf(BUILTIN_THEMES["agent-statusbar"]!.model_badge)],
      ["muted", "\x1b[90m"],
    ] as const) {
      const { output, diagnostics } = await render(model(fg));
      expect(diagnostics).toEqual([]);
      expect(output.startsWith(sgr)).toBe(true);
    }
  });

  test(`claude: an out-of-range token override warns and renders without SGR`, async () => {
    const { output, diagnostics } = await render(
      '[theme]\naccent = "ansi256:999"\n\n[layout]\nlines = [["model"]]\n',
    );

    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "presentation.color.unknown",
        severity: "warning",
        path: "$.theme.accent",
        message: "Unrecognized color 'ansi256:999' in 'theme.accent'; it will render unstyled.",
      }),
    ]);
    expect(output).toContain("Opus");
    expect(output).not.toContain("\x1b[");
  });

  // A colour is a value, so an escape sequence is not a colour spelling. Authored as
  // `fg` or as a theme token it is the unrecognised-colour finding, and none of its bytes reach
  // the terminal.
  test(`claude: a raw escape authored as fg warns and none of its bytes render`, async () => {
    const { output, diagnostics } = await render(model("\\u001b[35m"));

    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "presentation.color.unknown",
        severity: "warning",
        path: "$.layout.lines[0][0].fg",
      }),
    ]);
    expect(output).toContain("Opus");
    expect(output).not.toContain("[35m");
  });

  test(`claude: a raw escape authored as a theme token warns and none of its bytes render`, async () => {
    const { output, diagnostics } = await render(
      '[theme]\naccent = "\\u001b[35m"\n\n[layout]\nlines = [[{ type = "model", fg = "palette.accent" }]]\n',
    );

    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "presentation.color.unknown",
        severity: "warning",
        path: "$.theme.accent",
      }),
    ]);
    expect(output).toContain("Opus");
    expect(output).not.toContain("[35m");
  });
});
