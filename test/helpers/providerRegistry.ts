import type { Config, ConfigSource } from "../../src/config/types";
import { withRuntime } from "../../src/platform/platformRuntime";
import type { PlatformRuntime } from "../../src/platform/platformRuntime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { ProviderRegistry } from "../../src/providers/registry";
import type { AgentType } from "../../src/providers/types";
import { BUILTIN_PALETTES, BUILTIN_THEMES } from "../../src/themes";
import { hasSpelling, isColor, spelledColors } from "./ansi";
import { tomlSource } from "./config";

function authoredConfig(config: Config): ConfigSource {
  // The resolved theme, restated in the authored grammar: its palette as token overrides and
  // every synthesized slot as a slot override, so the re-resolved theme is this one exactly. A
  // built-in theme with a colour no spelling names (minimal-mono's bright white accent) is
  // selected by its name instead, which resolves to the same theme.
  const { name: _name, ...tokens } = config.palette;
  const { icons, ...slots } = config.theme;
  const builtin = builtinNamed(config);
  const document = {
    color: config.color,
    theme:
      builtin === undefined
        ? { ...spelledColors(tokens), glyphs: icons, slots: spelledColors(slots) }
        : { name: builtin, glyphs: icons },
    separator: config.separator,
    powerline: config.powerline,
    layout: { ...config.layout, lines: config.lines },
  };
  return tomlSource(document, "/test-resolved-config.toml");
}

/** The built-in whose palette and colour slots `config` carries, when one has an unspellable colour. */
function builtinNamed(config: Config): string | undefined {
  const values = [...Object.values(config.palette), ...Object.values(config.theme)];
  if (values.every((value) => !isColor(value) || hasSpelling(value))) {
    return undefined;
  }
  const { icons: _icons, ...slots } = config.theme;
  return Object.keys(BUILTIN_PALETTES).find((name) => {
    const { icons: _builtinIcons, ...builtinSlots } = BUILTIN_THEMES[name]!;
    return (
      Bun.deepEquals(BUILTIN_PALETTES[name], config.palette) && Bun.deepEquals(builtinSlots, slots)
    );
  });
}

export async function renderHud(
  input: string | Record<string, unknown>,
  config: Config,
  options: {
    runtime?: PlatformRuntime;
    agent?: AgentType;
    now?: Date;
    branch?: string;
  } = {},
): Promise<string> {
  const base = options.runtime ?? new MockPlatformRuntime();
  // oxlint-disable-next-line @nkzw/no-instanceof -- any PlatformRuntime can be passed, and only the mock has a clock to set
  if (options.now && base instanceof MockPlatformRuntime) {
    base.setNow(options.now);
  }
  const runtime = withBranch(base, options.branch);
  const raw = typeof input === "string" ? input : JSON.stringify(input);
  return new ProviderRegistry({ runtime }).render({
    input: raw,
    agent: options.agent ?? "antigravity",
    configSource: authoredConfig(config),
  });
}

/**
 * A runtime whose `AGENT_STATUSBAR_GIT_BRANCH` is `branch`, the last step of branch resolution. The
 * payload is left untouched: no payload field names a branch.
 */
function withBranch(runtime: PlatformRuntime, branch: string | undefined): PlatformRuntime {
  if (branch === undefined) {
    return runtime;
  }
  return withRuntime(runtime, {
    env: (name) => (name === "AGENT_STATUSBAR_GIT_BRANCH" ? branch : runtime.env(name)),
  });
}
