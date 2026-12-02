import { describe, expect, test } from "bun:test";
import { strip } from "../../src/text/ansi";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { ConfigEngine } from "../../src/config/engine";
import { defaultConfig } from "../../src/config/cascade";
import { validateThemeDoc, toToml } from "../helpers/config";
import { renderHud } from "../helpers/providerRegistry";
import { ICON_PACKS } from "../../src/themes/icons";
import { renderWidget } from "../../src/widgets/catalog";
import { makeWidgetCtx } from "../helpers/widgetContext";

const ICON_TEST_PAYLOAD = JSON.stringify({
  cwd: "agent-statusbar",
  workspace: { current_dir: "agent-statusbar", project_dir: "agent-statusbar" },
  model: { display_name: "Claude Opus" },
  context_window: { used_percentage: 12 },
  agent_state: "idle",
  terminal_width: 200,
  vcs: { type: "git" },
});

async function renderedThemeIcons(
  theme: Record<string, unknown>,
): Promise<{ statusline: string; counters: string }> {
  const runtime = new MockPlatformRuntime();
  const configPath = "/home/user/.config/agent-statusbar/config.toml";
  runtime.writeFileSync(
    configPath,
    toToml({
      theme,
      layout: { lines: [["model", "cwd", "git"]] },
    }),
  );
  const config = (
    await new ConfigEngine(runtime, { antigravity: "default" }).resolve("antigravity", {
      kind: "path",
      path: configPath,
    })
  ).config;
  return {
    statusline: strip(await renderHud(ICON_TEST_PAYLOAD, config, { runtime, branch: "main" })),
    counters: strip(
      renderWidget(
        { type: "counters" },
        makeWidgetCtx({
          snapshot: { cwd: "agent-statusbar" },
          config,
          readings: {
            workspace: { memoryFile: "MEMORY.md", rulesCount: 0, mcpCount: 1, hooksCount: 0 },
          },
        }),
      ),
    ),
  };
}

describe("theme icon packs in configuration", () => {
  for (const pack of ["nerdfonts", "unicode", "emoji", "ascii"] as const) {
    test(`renders ${pack} icons without undefined`, async () => {
      const rendered = await renderedThemeIcons({ icons: pack });

      expect(rendered.statusline).toContain(ICON_PACKS[pack].model);
      expect(rendered.statusline).toContain(ICON_PACKS[pack].cwd);
      expect(rendered.statusline).toContain(ICON_PACKS[pack].git);
      expect(rendered.counters).toContain(ICON_PACKS[pack].mcps);
      expect(rendered.counters).toContain(ICON_PACKS[pack].memory);
      expect(rendered.statusline).not.toContain("undefined");
      expect(rendered.counters).not.toContain("undefined");
    });
  }

  test("renders the none pack without icons or undefined", async () => {
    const rendered = await renderedThemeIcons({ icons: "none" });

    expect(rendered.statusline).not.toContain(defaultConfig().theme.icons.model);
    expect(rendered.statusline).not.toContain(defaultConfig().theme.icons.cwd);
    expect(rendered.statusline).not.toContain(defaultConfig().theme.icons.git);
    expect(rendered.statusline).not.toContain("undefined");
    expect(rendered.counters).not.toContain("undefined");
  });

  test("keeps per-slot icon overrides working", async () => {
    const rendered = await renderedThemeIcons({ glyphs: { cwd: "[d] ", git: "[g] " } });

    expect(rendered.statusline).toContain(defaultConfig().theme.icons.model);
    expect(rendered.statusline).toContain("[d] agent-statusbar");
    expect(rendered.statusline).toContain("[g] main");
    expect(rendered.statusline).not.toContain("undefined");
    expect(rendered.counters).not.toContain("undefined");
  });

  test("warns about an unrecognized icon pack at theme.icons", async () => {
    const result = validateThemeDoc({ icons: "wingdings" });
    const warnings = result.diagnostics.filter((entry) => entry.severity === "warning");

    expect(result.value).not.toBeNull();
    expect(result.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
    expect(warnings).toEqual([
      expect.objectContaining({
        code: "presentation.theme.icons.unknown",
        path: "$.theme.icons",
        message: "Unrecognized icon pack 'wingdings'; it will use the unicode pack.",
      }),
    ]);
  });
});
