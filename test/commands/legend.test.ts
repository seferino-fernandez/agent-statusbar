import { describe, expect, test } from "bun:test";
import { LegendCommand } from "../../src/commands/legend";
import type { Color } from "../../src/text/color";
import { serialize, text } from "../../src/text/styled";
import { BUILTIN_THEMES } from "../../src/themes/data";
import { DEFAULT_ICON_PACK, ICON_PACKS } from "../../src/themes/icons";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";

const CONFIG_PATH = "/mock/config.toml";

/**
 * `legend` run with `args`, on a truecolor terminal reading `config` when one is given, with
 * `env` added to its environment.
 */
async function legend(
  args: Array<string>,
  config?: string,
  env: Record<string, string> = {},
): Promise<{ code: number; out: string; err: string }> {
  const runtime = new MockPlatformRuntime({
    env: { COLORTERM: "truecolor", AGENT_STATUSBAR_CONFIG: CONFIG_PATH, ...env },
  });
  if (config !== undefined) {
    runtime.writeFileSync(CONFIG_PATH, config);
  }
  let out = "";
  let err = "";
  const code = await new LegendCommand().execute({
    args,
    runtime,
    stdout: (chunk) => {
      out += chunk;
    },
    stderr: (chunk) => {
      err += chunk;
    },
  });
  return { code, out, err };
}

/** One legend fragment as the chrome painter writes it: the colour, the text, a reset. */
const swatch = (str: string, color: Color): string => serialize([text(str, { fg: color })], true);

const nord = BUILTIN_THEMES.nord!;
const agentStatusbar = BUILTIN_THEMES["agent-statusbar"]!;
const NORD_ASCII = '[theme]\nname = "nord"\nicons = "ascii"\n';

/**
 * Legend output under `env`, cut at its numbered headings into each heading's own line and the
 * body below it. A body starts after its heading line and stops before the next heading line, so
 * a heading's escapes never count towards the swatches beneath it.
 */
const legendSections = async (env: Record<string, string>) => {
  let out = "";
  await new LegendCommand().execute({
    args: [],
    runtime: new MockPlatformRuntime({ env }),
    stdout: (chunk) => {
      out += chunk;
    },
    stderr: () => {},
  });
  const headings = [
    "1. Agent Lifecycle States:",
    "2. Usage meter:",
    "3. Context-window tiers:",
    "4. Metadata & Counter Icons:",
  ];
  const lineStart = (index: number): number => out.lastIndexOf("\n", index) + 1;
  const lineEnd = (index: number): number => out.indexOf("\n", index);
  const sections = headings.map((heading, i) => {
    const at = out.indexOf(heading);
    const next = headings[i + 1];
    return {
      heading: out.slice(lineStart(at), lineEnd(at)),
      body: out.slice(lineEnd(at) + 1, next ? lineStart(out.indexOf(next)) : out.length),
    };
  });
  const [states, meter, tiers, icons] = sections;
  return { out, states, meter, tiers, icons };
};

// From the Antigravity label's line to the start of the Claude Code label's line.
const antigravityPart = (legendOut: string): string => {
  const lineStart = (label: string): number =>
    legendOut.lastIndexOf("\n", legendOut.indexOf(label)) + 1;
  return legendOut.slice(lineStart("--- Antigravity ---"), lineStart("--- Claude Code ---"));
};

describe("LegendCommand", () => {
  test("with no config and no COLORTERM, exits 0 and draws in the Classic theme's colours", async () => {
    let stdoutData = "";
    const legend = new LegendCommand();
    const code = await legend.execute({
      args: [],
      runtime: new MockPlatformRuntime(),
      stdout: (chunk) => {
        stdoutData += chunk;
      },
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(stdoutData).toContain(
      `\x1b[35m${ICON_PACKS[DEFAULT_ICON_PACK].git}main*\x1b[0m : Active branch`,
    );
  });

  test("uses the auto-selected truecolor theme", async () => {
    let stdoutData = "";
    await new LegendCommand().execute({
      args: [],
      runtime: new MockPlatformRuntime({ env: { COLORTERM: "truecolor" } }),
      stdout: (chunk) => {
        stdoutData += chunk;
      },
      stderr: () => {},
    });
    const gitLine = stdoutData.split("\n").find((line) => line.includes("Active branch"));

    expect(gitLine).toContain("\x1b[38;2;");
  });

  // With no authored `color`, legend's chrome follows NO_COLOR, as the HUD does.
  test("honours NO_COLOR: no escape byte anywhere, theme-slot icon rows included", async () => {
    const { out } = await legendSections({ NO_COLOR: "1" });

    expect(out).toContain("1. Agent Lifecycle States:\n");
    expect(out).toContain("  ● Auth         : Authenticating\n");
    expect(out).toContain("main* : Active branch");
    expect(out).not.toContain("● Thinking");
    expect(out).not.toContain("\x1b");
  });

  test("with colour on, every heading and every section body carries SGR", async () => {
    const { states, meter, tiers, icons } = await legendSections({});
    // An opening colour or attribute, never the reset that closes one.
    const sgr = /\x1b\[(?!0m)[0-9;]*m/;

    for (const section of [states, meter, tiers, icons]) {
      expect(section?.heading).toMatch(sgr);
    }
    expect(states?.body).toMatch(sgr);
    expect(meter?.body).toMatch(sgr);
    expect(tiers?.body).toMatch(sgr);
    expect(icons?.body).toMatch(sgr);
  });

  // Legend draws with the theme and icon pack the user's HUD draws with.
  test("draws a configured theme's slots and icon pack's glyphs", async () => {
    const { code, out, err } = await legend([], NORD_ASCII);

    expect(code).toBe(0);
    expect(err).toBe("");
    // Nord's own colours, written out, so the assertion does not lean on the table it tests.
    expect(out).toContain("\x1b[38;2;180;142;173m[g] main*\x1b[0m : Active branch");
    expect(out).toContain("\x1b[38;2;208;135;112m████████░░ 80%\x1b[0m : High context warning");
    expect(out).toContain(`  ${swatch("● Needs input", nord.state_needs_input)}  : Waiting`);
    expect(out).toContain(`  ${swatch("● Working", nord.state_busy)}      : Working, using`);
    expect(out).toContain(`  ${swatch("████░░░░░░ 40%", nord.progress_low)} : Low context`);
    expect(out).toContain(`  ${swatch("██████████ 95%", nord.progress_high)} : Critical context`);
    expect(out).toContain(`  ${swatch("Later window: 17%", nord.detail)} : Later windows`);
    expect(out).toContain(
      `${swatch(`${ICON_PACKS.ascii.memory}MEMORY.md`, nord.counter_memory)} :`,
    );
    expect(out).toContain("CLAUDE.md, then MEMORY.md, for Claude Code");
    expect(out).toContain(`${swatch(`${ICON_PACKS.ascii.hooks}4`, nord.counter_hooks)} `);
    for (const glyph of Object.values(ICON_PACKS.nerdfonts)) {
      if (glyph.trim() !== "") {
        expect(out).not.toContain(glyph.trim());
      }
    }
    // Both agents read the same global theme, so there is one legend and no agent label.
    expect(out).not.toContain("--- ");
    expect(out.match(/1\. Agent Lifecycle States:/g)).toHaveLength(1);
  });

  test("prints one labelled legend per agent when their scopes draw differently", async () => {
    const { code, out } = await legend([], '[agents.claude.theme]\nname = "nord"\n');
    const antigravityAt = out.indexOf("--- Antigravity ---");
    const claudeAt = out.indexOf("--- Claude Code ---");

    expect(code).toBe(0);
    expect(antigravityAt).toBeGreaterThan(-1);
    expect(claudeAt).toBeGreaterThan(antigravityAt);
    expect(out).toContain(`${swatch("--- Antigravity ---", agentStatusbar.muted)}\n`);
    expect(out).toContain(`${swatch("--- Claude Code ---", nord.muted)}\n`);
    const antigravity = out.slice(antigravityAt, claudeAt);
    const claude = out.slice(claudeAt);
    expect(antigravity).toContain(
      swatch(`${agentStatusbar.icons.git}main*`, agentStatusbar.git_branch),
    );
    expect(claude).toContain(swatch(`${nord.icons.git}main*`, nord.git_branch));
    expect(antigravity.match(/1\. Agent Lifecycle States:/g)).toHaveLength(1);
    expect(claude.match(/1\. Agent Lifecycle States:/g)).toHaveLength(1);
  });

  test("agents whose scopes differ only in icon pack get a legend each", async () => {
    const { out } = await legend([], '[agents.claude.theme]\nicons = "ascii"\n');
    const claudeAt = out.indexOf("--- Claude Code ---");

    expect(out.indexOf("--- Antigravity ---")).toBeGreaterThan(-1);
    expect(claudeAt).toBeGreaterThan(out.indexOf("--- Antigravity ---"));
    expect(out.slice(0, claudeAt)).toContain(`${ICON_PACKS[DEFAULT_ICON_PACK].git}main*`);
    expect(out.slice(claudeAt)).toContain(`${ICON_PACKS.ascii.git}main*`);
  });

  test("--agent selects one scope and prints its legend unlabelled", async () => {
    const config = '[agents.claude.theme]\nname = "nord"\n';
    const claude = await legend(["--agent=claude"], config);
    const antigravity = await legend(["--agent", "antigravity"], config);

    expect(claude.code).toBe(0);
    expect(claude.out).not.toContain("--- ");
    expect(claude.out).toContain(swatch(`${nord.icons.git}main*`, nord.git_branch));
    expect(antigravity.code).toBe(0);
    expect(antigravity.out).not.toContain("--- ");
    expect(antigravity.out).toContain(
      swatch(`${agentStatusbar.icons.git}main*`, agentStatusbar.git_branch),
    );
  });

  // Legend paints each scope by its resolved `color`, the setting the HUD draws with.
  test("color = false draws the NO_COLOR legend, with no escape byte", async () => {
    const plain = await legend([], undefined, { NO_COLOR: "1" });
    const plainClaude = await legend(["--agent=claude"], undefined, { NO_COLOR: "1" });
    const both = await legend([], "color = false\n");
    const claude = await legend(["--agent=claude"], "color = false\n");

    expect(plain.out).not.toContain("\x1b");
    expect(both.out).not.toContain("\x1b");
    expect(claude.out).not.toContain("\x1b");
    expect(both.out).toBe(plain.out);
    expect(claude.out).toBe(plainClaude.out);
  });

  test("color = true under NO_COLOR draws the coloured legend", async () => {
    const coloured = await legend([]);
    const authored = await legend([], "color = true\n", { NO_COLOR: "1" });

    expect(coloured.out).not.toContain("⚠ config ignored");
    expect(coloured.out).toMatch(/\x1b\[(?!0m)[0-9;]*m/);
    expect(authored.out).toBe(coloured.out);
  });

  test("an agent's own color = false splits the legend and draws only that agent plain", async () => {
    const config = "[agents.claude]\ncolor = false\n";
    const { code, out } = await legend([], config);
    // The Antigravity legend a split legend prints when the agents differ in theme alone.
    const split = (await legend([], '[agents.claude.theme]\nname = "nord"\n')).out;
    const claude = out.slice(out.indexOf("--- Claude Code ---"));
    const claudeAlone = await legend(["--agent=claude"], config);
    const plainClaude = await legend(["--agent=claude"], undefined, { NO_COLOR: "1" });

    expect(code).toBe(0);
    expect(out.indexOf("--- Antigravity ---")).toBeGreaterThan(-1);
    expect(out.indexOf("--- Claude Code ---")).toBeGreaterThan(out.indexOf("--- Antigravity ---"));
    expect(out).toContain(`${swatch("--- Antigravity ---", agentStatusbar.muted)}\n`);
    expect(antigravityPart(out)).toBe(antigravityPart(split));
    expect(claude).toStartWith("--- Claude Code ---\n\n");
    expect(claude).not.toContain("\x1b");
    expect(claudeAlone.out).not.toContain("--- ");
    expect(claudeAlone.out).not.toContain("\x1b");
    expect(claudeAlone.out).toBe(plainClaude.out);
  });

  test("an explicit --agent=both is the default", async () => {
    const config = '[agents.claude.theme]\nname = "nord"\n';

    expect((await legend(["--agent=both"], config)).out).toBe((await legend([], config)).out);
  });

  test("an invalid config draws the provider default with the config-ignored marker", async () => {
    const { code, out } = await legend([], "bogus = 1\n");

    expect(code).toBe(0);
    expect(out).toContain("⚠ config ignored");
    expect(out).toContain(swatch(`${agentStatusbar.icons.git}main*`, agentStatusbar.git_branch));
    expect(out).not.toContain("--- ");
  });

  test("a glyph holding a control code point is refused, so legend draws none of it", async () => {
    const { code, out } = await legend([], '[theme.glyphs]\ngit = "T\\u001b]0;THEME\\u0007"\n');

    expect(code).toBe(0);
    expect(out).toContain("⚠ config ignored");
    expect(out).not.toContain("]0;THEME");
    expect(out).not.toContain("\x07");
    expect(out).toContain(swatch(`${agentStatusbar.icons.git}main*`, agentStatusbar.git_branch));
  });

  test.each([[["--bogus"]], [["extra"]]])(
    "refuses %p, printing the usage and nothing on stdout",
    async (args) => {
      const { code, out, err } = await legend(args);

      expect(code).toBe(1);
      expect(out).toBe("");
      expect(err).toEndWith("usage: agent-statusbar legend [--agent=claude|antigravity|both]\n");
    },
  );

  test("refuses an --agent value preview refuses", async () => {
    const { code, out, err } = await legend(["--agent=codex"]);

    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe("Unknown --agent value 'codex'. Valid values: claude, antigravity, both.\n");
  });

  test("names a refused --agent value's control code points as visible escapes", async () => {
    const { code, out, err } = await legend(["--agent=x\x1b]0;PWNED\x07"]);

    expect({ code, out, err }).toEqual({
      code: 1,
      out: "",
      err: "Unknown --agent value 'x\\u001b]0;PWNED\\u0007'. Valid values: claude, antigravity, both.\n",
    });
  });
});
