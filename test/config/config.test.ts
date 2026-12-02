import { describe, expect, test } from "bun:test";
import path from "node:path";
import { ConfigEngine, defaultConfigPath } from "../../src/config/engine";
import { ConfigStore } from "../../src/config/store";
import { defaultConfig } from "../../src/config/cascade";
import { defaultIcons } from "../../src/themes";
import { sgrOf } from "../helpers/ansi";
import { resolvedConfig, toToml, tomlSource } from "../helpers/config";
import type { WriteFileSyncOptions } from "../../src/platform/platformRuntime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";

/** Mirrors real `fs.writeFileSync`'s EISDIR: MockPlatformRuntime otherwise writes through. */
class ThrowsWritingToDirectoryRuntime extends MockPlatformRuntime {
  override writeFileSync(filePath: string, data: string, options?: WriteFileSyncOptions): void {
    if (this.statSync(filePath)?.isDirectory()) {
      throw new Error(`EISDIR: illegal operation on a directory, open '${filePath}'`);
    }
    super.writeFileSync(filePath, data, options);
  }
}

test("default config is a complete resolved renderer input", () => {
  const config = defaultConfig();
  expect(config.color).toBe(true);
  expect(config.lines).toHaveLength(2);
  expect(config.theme.icons).toEqual(defaultIcons);
});

test("defaultConfigPath selects exactly one authoritative document", () => {
  const runtime = new MockPlatformRuntime();
  runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/explicit/config.toml");
  expect(defaultConfigPath(runtime)).toBe("/explicit/config.toml");

  runtime.setEnv("AGENT_STATUSBAR_CONFIG", undefined);
  runtime.setEnv("XDG_CONFIG_HOME", "/xdg");
  expect(defaultConfigPath(runtime)).toBe("/xdg/agent-statusbar/config.toml");

  runtime.setEnv("XDG_CONFIG_HOME", undefined);
  expect(defaultConfigPath(runtime)).toBe(
    path.join(runtime.homedir(), ".config", "agent-statusbar", "config.toml"),
  );
});

test("defaultConfigPath ignores a relative XDG_CONFIG_HOME and falls back to ~/.config", () => {
  const runtime = new MockPlatformRuntime({ env: { XDG_CONFIG_HOME: "rel" } });
  expect(defaultConfigPath(runtime)).toBe("/mock/home/.config/agent-statusbar/config.toml");
});

describe("ConfigStore", () => {
  test("materializes authored TOML objects as null-prototype maps", () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/config.toml");
    runtime.writeFileSync(
      "/config.toml",
      toToml({
        agents: { claude: { color: false } },
        lines: [{ widget: "model" }],
      }),
    );
    const store = new ConfigStore(runtime);

    const document = store.read();
    const agents = document.agents as Record<string, unknown>;
    const claude = agents.claude as Record<string, unknown>;
    const lines = document.lines as Array<Record<string, unknown>>;

    expect(Object.getPrototypeOf(document)).toBeNull();
    expect(Object.getPrototypeOf(agents)).toBeNull();
    expect(Object.getPrototypeOf(claude)).toBeNull();
    expect(Array.isArray(lines)).toBe(true);
    expect(Object.getPrototypeOf(lines[0]!)).toBeNull();
  });

  test("does not expose inherited path values", () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/config.toml");
    runtime.writeFileSync("/config.toml", toToml({ agents: {} }));
    const store = new ConfigStore(runtime);

    try {
      (Object.prototype as Record<string, unknown>).hud_inherited = true;
      expect(store.get("__proto__")).toBeUndefined();
      expect(store.get("constructor")).toBeUndefined();
      expect(store.get("toString")).toBeUndefined();
      expect(store.get("agents.hud_inherited")).toBeUndefined();
    } finally {
      delete (Object.prototype as Record<string, unknown>).hud_inherited;
    }
  });

  test("a path that runs through a scalar or a missing table names no key", () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/config.toml");
    runtime.writeFileSync(
      "/config.toml",
      toToml({ layout: { preset: "default" }, agents: { claude: { color: false } } }),
    );
    const store = new ConfigStore(runtime);

    expect(store.get("layout.preset")).toBe("default");
    // A string has an own `length`, so only stopping at the scalar keeps it from answering 7.
    expect(store.get("layout.preset.length")).toBeUndefined();
    expect(store.get("agents.missing.x")).toBeUndefined();
  });

  test("a key with an empty segment names no key, even where the document has an empty-named key", () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/config.toml");
    runtime.writeFileSync("/config.toml", '[a]\n"" = { b = 7 }\n');
    const store = new ConfigStore(runtime);

    expect(store.read()).toEqual({ a: { "": { b: 7 } } });
    expect(store.get("a..b")).toBeUndefined();
    expect(store.get("a.")).toBeUndefined();
    expect(store.get("")).toBeUndefined();
  });

  test("an authored reserved key names no key, though the document holds it", () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/config.toml");
    runtime.writeFileSync(
      "/config.toml",
      'constructor = "c"\nprototype = "p"\n"__proto__" = "x"\n\n[agents]\nconstructor = "n"\n',
    );
    const store = new ConfigStore(runtime);

    const document = store.read();
    for (const key of ["constructor", "prototype", "__proto__"]) {
      expect(Object.hasOwn(document, key)).toBe(true);
      expect(store.get(key)).toBeUndefined();
    }
    expect(store.get("agents.constructor")).toBeUndefined();
  });

  test("a key is read exactly as written, with no case folding or hyphen alias", () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/config.toml");
    runtime.writeFileSync(
      "/config.toml",
      '[layout]\ndrop_marker_only_rows = "auto"\n"my-key" = 1\nMixed = 2\n',
    );
    const store = new ConfigStore(runtime);

    expect(store.get("layout.drop_marker_only_rows")).toBe("auto");
    expect(store.get("layout.drop-marker-only-rows")).toBeUndefined();
    expect(store.get("Layout.drop_marker_only_rows")).toBeUndefined();
    // An authored key that is not snake_case is reachable only as written.
    expect(store.get("layout.my-key")).toBe(1);
    expect(store.get("layout.my_key")).toBeUndefined();
    expect(store.get("layout.Mixed")).toBe(2);
    expect(store.get("layout.mixed")).toBeUndefined();
  });

  test("resolves a relative AGENT_STATUSBAR_CONFIG against the runtime cwd, as ConfigEngine does", async () => {
    // A store that used the path as written would have `config init` and `config get` read and
    // write relative to the process while the engine renders from the same path under
    // `runtime.cwd()`.
    const cwd = "/mock/project";
    expect(cwd).not.toBe(process.cwd());
    const runtime = new MockPlatformRuntime({ cwd });
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "rel/config.toml");
    const store = new ConfigStore(runtime);

    expect(store.path).toBe("/mock/project/rel/config.toml");
    const result = await store.initialize();
    expect(result.success).toBe(true);
    expect(result.path).toBe("/mock/project/rel/config.toml");
    expect(runtime.readFileSync("/mock/project/rel/config.toml")).toContain('preset = "default"');

    runtime.writeFileSync("/mock/project/rel/config.toml", toToml({ layout: { preset: "rel" } }));
    expect(store.read()).toEqual({ layout: { preset: "rel" } });
  });

  test("initializes a validated, well-commented starter document defaulting to default", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/fresh/config.toml");
    const store = new ConfigStore(runtime);

    const result = await store.initialize();

    expect(result.success).toBe(true);
    expect(result.path).toBe("/fresh/config.toml");
    const content = runtime.readFileSync("/fresh/config.toml");
    // The examples stay commented out: the document parses to the active layout.preset line alone.
    expect(Bun.TOML.parse(content)).toEqual({ layout: { preset: "default" } });
    const report = await new ConfigEngine(runtime, {
      antigravity: "default",
      claude: "default",
    }).validate(tomlSource(content, "/fresh/config.toml"));
    expect(report.valid).toBe(true);
    expect(report.diagnostics).toEqual([]);
  });

  test("commented schema, separator, and theme hints in the starter document validate when uncommented", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/fresh/config.toml");
    const store = new ConfigStore(runtime);

    expect((await store.initialize()).success).toBe(true);
    const content = runtime.readFileSync("/fresh/config.toml");
    expect(content).toContain('# "$schema" = ');
    expect(content).toContain('# separator = " │ "');
    expect(content).toContain('# icons = "nerdfonts"');

    const uncommented = content
      .replace(/^# ("\$schema" = .*)$/m, "$1")
      .replace(/^# (separator = .*)$/m, "$1")
      .replace(/^# (\[theme\])$/m, "$1")
      .replace(/^# (name = .*)$/m, "$1")
      .replace(/^# (icons = .*)$/m, "$1");
    const report = await new ConfigEngine(runtime, {
      antigravity: "default",
      claude: "default",
    }).validate(tomlSource(uncommented, "/fresh/config.toml"));
    expect(report.valid).toBe(true);
    expect(report.diagnostics).toEqual([]);
  });

  test("writes the chosen preset into the active layout.preset line", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/fresh/config.toml");
    const store = new ConfigStore(runtime);

    const result = await store.initialize("minimal");

    expect(result.success).toBe(true);
    const content = runtime.readFileSync("/fresh/config.toml");
    expect(Bun.TOML.parse(content)).toEqual({ layout: { preset: "minimal" } });
  });

  test("rejects an unknown preset without writing", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/fresh/config.toml");
    const store = new ConfigStore(runtime);

    const result = await store.initialize("missing");

    expect(result.success).toBe(false);
    expect(result.error).toBe("Unknown preset 'missing'.");
    expect(runtime.statSync("/fresh/config.toml")).toBeNull();
  });

  test("reports a preset's first error, not the warning found ahead of it, without writing", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/fresh/config.toml");
    runtime.writeFileSync(
      "/presets/p.toml",
      '[theme]\nicons = "zzz"\n\n[layout]\nlines = [[{ type = "nope" }]]\n',
    );
    const store = new ConfigStore(runtime);

    const result = await store.initialize("/presets/p.toml");

    expect(result.success).toBe(false);
    expect(result.diagnostics?.map((entry) => [entry.severity, entry.message])).toEqual([
      ["warning", "Unrecognized icon pack 'zzz'; it will use the unicode pack."],
      ["error", "Unknown widget 'nope'. Did you mean 'cost'?"],
    ]);
    expect(result.error).toBe("Unknown widget 'nope'. Did you mean 'cost'?");
    expect(runtime.statSync("/fresh/config.toml")).toBeNull();
  });

  test("writes the starter document with private file and directory permissions", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/fresh/nested/config.toml");
    const store = new ConfigStore(runtime);

    expect((await store.initialize()).success).toBe(true);

    expect((runtime.statSync("/fresh/nested/config.toml")?.mode ?? 0) & 0o777).toBe(0o600);
    expect((runtime.statSync("/fresh/nested")?.mode ?? 0) & 0o777).toBe(0o700);
  });

  test("refuses to overwrite an existing file without --force", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/config.toml");
    const original = '[theme]\nname = "nord"\n';
    runtime.writeFileSync("/config.toml", original);
    const store = new ConfigStore(runtime);

    const result = await store.initialize();

    expect(result.success).toBe(false);
    expect(result.error).toContain("already exists");
    expect(runtime.readFileSync("/config.toml")).toBe(original);
  });

  test("overwrites an existing regular file when forced", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/config.toml");
    runtime.writeFileSync("/config.toml", '[theme]\nname = "nord"\n');
    const store = new ConfigStore(runtime);

    const result = await store.initialize("default", { force: true });

    expect(result.success).toBe(true);
    expect(runtime.readFileSync("/config.toml")).toContain('preset = "default"');
  });

  test("refuses to write through an existing symbolic link even when forced", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/config.toml");
    runtime.writeFileSync("/elsewhere.toml", '[theme]\nname = "nord"\n');
    runtime.symlinkSync("/elsewhere.toml", "/config.toml");
    const store = new ConfigStore(runtime);

    const forced = await store.initialize("default", { force: true });
    const unforced = await store.initialize();

    expect(forced.success).toBe(false);
    expect(forced.error).toContain("symbolic link");
    expect(unforced.success).toBe(false);
    expect(unforced.error).toContain("symbolic link");
    expect(runtime.readFileSync("/elsewhere.toml")).toBe('[theme]\nname = "nord"\n');
  });

  test("refuses to write through a dangling symbolic link even when forced", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/config.toml");
    runtime.symlinkSync("/nowhere.toml", "/config.toml");
    const store = new ConfigStore(runtime);

    const result = await store.initialize("default", { force: true });

    expect(result.success).toBe(false);
    expect(result.error).toContain("symbolic link");
    expect(runtime.statSync("/nowhere.toml")).toBeNull();
  });

  test("returns a failure instead of throwing when the path is a directory", async () => {
    // A directory is something at the path, so `--force` is what reaches the write section;
    // writeFileSync on a directory throws (EISDIR on a real filesystem), and that write section
    // must turn the throw into a ConfigStoreResult rather than letting it escape the method.
    const runtime = new ThrowsWritingToDirectoryRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/config.toml");
    runtime.mkdirSync("/config.toml", { recursive: true });
    const store = new ConfigStore(runtime);

    const result = await store.initialize("default", { force: true });

    expect(result.success).toBe(false);
    expect(result.error).toContain("EISDIR");
    expect(runtime.statSync("/config.toml")?.isDirectory()).toBe(true);
  });
});

test("ConfigEngine applies a custom theme's glyph with the named theme's colours on every resolve", async () => {
  const engine = new ConfigEngine(new MockPlatformRuntime(), { antigravity: "default" });
  const source = tomlSource(
    { theme: { name: "tokyo-night", glyphs: { git: "[g] " } } },
    "/config.toml",
  );
  const first = (await engine.resolve("antigravity", source)).config;
  const second = (await engine.resolve("antigravity", source)).config;
  for (const config of [first, second]) {
    expect(sgrOf(config.theme.git_branch)).toBe("\x1b[38;2;187;154;247m");
    expect(config.theme.icons.git).toBe("[g] ");
  }
});

test("ConfigEngine rejects prototype-shaped own authored theme keys atomically", async () => {
  const engine = new ConfigEngine(new MockPlatformRuntime(), { antigravity: "default" });
  const expected = (
    await engine.resolve("antigravity", tomlSource("# nothing authored yet\n", "/baseline.toml"))
  ).config;
  const authoredTheme = JSON.parse(
    '{"name":"tokyo-night","constructor":"red","__proto__":"green","slots":{"git_branch":"blue"}}',
  );
  const result = await engine.resolve(
    "antigravity",
    tomlSource({ theme: authoredTheme }, "/config.toml"),
  );

  expect(result.usedFallback).toBe(true);
  expect(result.config).toEqual(expected);
  expect(Object.hasOwn(result.config.theme, "constructor")).toBe(false);
  expect(Object.hasOwn(result.config.theme, "__proto__")).toBe(false);
  expect(result.diagnostics).toEqual([
    {
      code: "presentation.theme.key.unknown",
      severity: "error",
      source: "/config.toml",
      scope: "global",
      path: "$.theme.constructor",
      message: "Unknown theme key 'constructor'.",
    },
    {
      code: "presentation.theme.key.unknown",
      severity: "error",
      source: "/config.toml",
      scope: "global",
      path: "$.theme.__proto__",
      message: "Unknown theme key '__proto__'.",
    },
  ]);
});

test("normalizes string shorthands into WidgetDescriptor objects", async () => {
  const config = await resolvedConfig({
    layout: {
      lines: [
        ["model", "cwd", "git", "spacer", "agent_state"],
        [{ type: "context", style: "bar", width: 10 }, { type: "usage" }, "counters"],
      ],
    },
  });
  const lines = config.lines;
  expect(lines).toHaveLength(2);
  expect(lines[0]!.map((widget) => widget.type)).toEqual([
    "model",
    "cwd",
    "git",
    "spacer",
    "agent_state",
  ]);
  expect(lines[1]![0]).toMatchObject({ type: "context", style: "bar", width: 10 });
  expect(lines[1]![1]!.type).toBe("usage");
  expect(lines[1]![2]!.type).toBe("counters");
});
