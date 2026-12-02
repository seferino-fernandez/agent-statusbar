import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseColor } from "../../src/text/color";
import { ConfigEngine } from "../../src/config/engine";
import { descriptorColor } from "../../src/config/colorTokens";
import type { Config } from "../../src/config/types";
import { resolveAuthoredConfig, validateAuthoredConfig } from "../../src/config/authoredEngine";
import { BunRuntimeAdapter } from "../../src/platform/platformRuntime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { BUILTIN_PRESETS } from "../../src/presets/data";
import { BUILTIN_PALETTES, BUILTIN_THEMES, resolveTheme } from "../../src/themes";
import { toToml, tomlSource } from "../helpers/config";

const defaults = { antigravity: "default", claude: "default" } as const;

function document(value: Record<string, unknown>) {
  return tomlSource(value, "/config.toml");
}

const cwdOf = (config: Config) => config.lines.flat().find((widget) => widget.type === "cwd");

async function unknownPreset(runtime: MockPlatformRuntime, preset: string) {
  const engine = new ConfigEngine(runtime, defaults);
  const source = document({ layout: { preset } });
  const expected = (await engine.resolve("claude", document({}))).config;
  const result = await engine.resolve("claude", source);
  const report = await engine.validate(source);
  const finding = {
    code: "config.preset.unknown",
    severity: "error",
    source: "/config.toml",
    scope: "global",
    path: "$.layout.preset",
    message: `Unknown preset '${preset}'.`,
  } as const;

  expect(result.usedFallback).toBe(true);
  expect(result.config).toEqual(expected);
  expect(result.diagnostics).toContainEqual(finding);
  expect(report.valid).toBe(false);
  expect(report.diagnostics).toContainEqual(finding);
}

function themeDiagnostics(diagnostics: ReadonlyArray<{ code: string }>) {
  return diagnostics.filter((entry) => entry.code.startsWith("config.theme."));
}

const gridTypes = (lines: ReadonlyArray<ReadonlyArray<{ type: string }>>) =>
  lines.map((row) => row.map((widget) => widget.type));

describe("ConfigEngine", () => {
  test("a valid document is used as written, and a bare resolve and a fallback use the provider default", async () => {
    const engine = new ConfigEngine(new MockPlatformRuntime(), defaults);

    const valid = await engine.resolve("claude", document({ widgets: { cwd: { depth: 2 } } }));
    expect(valid.usedFallback).toBe(false);
    expect(valid.diagnostics).toEqual([]);
    expect(cwdOf(valid.config)).toEqual({ type: "cwd", depth: 2 });

    // The default preset's narrow row, as the built-in preset table writes it.
    const bare = await engine.resolve("claude");
    expect(bare.usedFallback).toBe(false);
    expect(bare.config.separator).toBe(" │ ");
    expect(cwdOf(bare.config)).toEqual({ type: "cwd", depth: 1 });

    const invalid = await engine.resolve("claude", document({ separator: 1 }));
    expect(invalid.usedFallback).toBe(true);
    expect(invalid.diagnostics.length).toBeGreaterThan(0);
    expect(invalid.config).toEqual(bare.config);
  });

  test("reuses one deeply frozen provider default for every empty source shape", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.writeFileSync("/whitespace.json", " \n\t ");
    const engine = new ConfigEngine(runtime, defaults);

    const missing = (await engine.resolve("claude")).config;
    const absent = (await engine.resolve("claude", { kind: "path", path: "/absent.json" })).config;
    const empty = (await engine.resolve("claude", tomlSource("", "/empty.json"))).config;
    const whitespace = (await engine.resolve("claude", { kind: "path", path: "/whitespace.json" }))
      .config;

    expect(absent).toBe(missing);
    expect(empty).toBe(missing);
    expect(whitespace).toBe(missing);
    expect(Object.isFrozen(missing)).toBe(true);
    expect(Object.isFrozen(missing.layout?.breakpoints?.[0]?.lines[0]?.[0])).toBe(true);
    expect(missing.lines[0]?.[1]?.depth).toBe(1);
    expect(descriptorColor(missing.layout?.breakpoints?.[0]?.lines[0]?.[1]?.fg, missing)).toEqual(
      missing.theme.detail,
    );
  });

  test("an agent with no mapped default resolves the `default` preset with zero diagnostics", async () => {
    const runtime = new MockPlatformRuntime();
    const engine = new ConfigEngine(runtime, {});

    const result = await engine.resolve("mystery");

    expect(result.diagnostics).toEqual([]);
    expect(result.usedFallback).toBe(false);
  });

  test("treats a comment-only document as authored intent without changing presentation output", async () => {
    // A TOML document with nothing but a comment is nonblank content that parses to `{}`: the way
    // to author "no overrides" on purpose instead of leaving nothing behind. It must still take the
    // strict authored path, not the lazy empty/whitespace fast path.
    const engine = new ConfigEngine(new MockPlatformRuntime(), defaults);
    const providerDefault = (await engine.resolve("antigravity")).config;
    const authored = (
      await engine.resolve("antigravity", tomlSource("# nothing authored yet\n", "/config.toml"))
    ).config;

    expect(authored).toEqual(providerDefault);
    expect(authored).not.toBe(providerDefault);
  });

  test("preserves the first configuration read failure without reading the file again", async () => {
    class FirstReadFailsRuntime extends MockPlatformRuntime {
      reads = 0;

      override readFileSync(filePath: string): string {
        if (filePath === "/config.toml") {
          this.reads += 1;
          if (this.reads === 1) {
            throw new Error("first read failed");
          }
        }
        return super.readFileSync(filePath);
      }
    }

    const runtime = new FirstReadFailsRuntime();
    runtime.writeFileSync("/config.toml", toToml({ separator: "must not leak" }));
    const engine = new ConfigEngine(runtime, defaults);
    const result = await engine.resolve("antigravity", { kind: "path", path: "/config.toml" });
    const providerDefault = (
      await engine.resolve("antigravity", { kind: "path", path: "/missing.json" })
    ).config;

    expect(runtime.reads).toBe(1);
    expect(result.usedFallback).toBe(true);
    expect(result.config).toBe(providerDefault);
    expect(result.config.separator).toBe(" │ ");
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "config.read",
        source: "/config.toml",
        scope: "global",
      }),
    );
  });

  test("does not trust noncanonical provider-default names on the empty path", async () => {
    const engine = new ConfigEngine(new MockPlatformRuntime(), { antigravity: "DEFAULT" });
    const first = (await engine.resolve("antigravity")).config;
    const second = (await engine.resolve("antigravity")).config;

    expect(first.lines).toHaveLength(1);
    expect(second).not.toBe(first);
  });

  test("resolves preset, global options, agent preset, and agent options in order", async () => {
    const engine = new ConfigEngine(new MockPlatformRuntime(), defaults);
    const result = await engine.resolve(
      "claude",
      document({
        layout: { preset: "minimal" },
        separator: " global ",
        color: true,
        agents: {
          claude: {
            layout: { preset: "powerline" },
            color: false,
          },
        },
      }),
    );

    expect(result.usedFallback).toBe(false);
    expect(result.config.powerline?.enabled).toBe(true);
    expect(result.config.separator).toBe("");
    // `color` is the only top-level boolean, so it carries the option half of the cascade.
    expect(result.config.color).toBe(false);
  });

  test("resolves preset colour tokens against the final authored theme", async () => {
    const engine = new ConfigEngine(new MockPlatformRuntime(), defaults);
    const result = await engine.resolve(
      "antigravity",
      document({ layout: { preset: "powerline" }, theme: { name: "nord" } }),
    );
    const painted = result.config.lines
      .flat()
      .filter((widget) => ["context", "usage", "counters"].includes(widget.type));

    expect(painted).toHaveLength(3);
    expect(painted.map((widget) => descriptorColor(widget.bg, result.config))).toEqual([
      result.config.palette.surface,
      result.config.palette.surface,
      result.config.palette.surface,
    ]);
    expect(result.config.palette.surface).toEqual(parseColor("#3b4252"));
  });

  test("agent handwritten lines replace only layout and inherit global styling", async () => {
    const engine = new ConfigEngine(new MockPlatformRuntime(), defaults);
    const result = await engine.resolve(
      "claude",
      document({
        layout: { preset: "powerline" },
        separator: " inherited ",
        agents: { claude: { layout: { lines: [["model", "cwd"]] } } },
      }),
    );

    expect(result.config.lines.map((row) => row.map((widget) => widget.type))).toEqual([
      ["model", "cwd"],
    ]);
    expect(result.config.separator).toBe(" inherited ");
    expect(result.config.powerline?.enabled).toBe(true);
  });

  test("layout replacement carries base lines and breakpoints atomically", async () => {
    const engine = new ConfigEngine(new MockPlatformRuntime(), defaults);
    const withBreakpoints = (
      await engine.resolve(
        "claude",
        document({
          layout: {
            lines: [["model"]],
            breakpoints: [{ min_width: 140, lines: [["model", "cwd"]] }],
          },
        }),
      )
    ).config;
    const replaced = (
      await engine.resolve(
        "claude",
        document({
          layout: {
            lines: [["model"]],
            breakpoints: [{ min_width: 140, lines: [["model", "cwd"]] }],
          },
          agents: { claude: { layout: { lines: [["context"]] } } },
        }),
      )
    ).config;

    expect(withBreakpoints.layout?.breakpoints?.[0]?.lines[0]?.map((item) => item.type)).toEqual([
      "model",
      "cwd",
    ]);
    expect(replaced.lines[0]?.map((item) => item.type)).toEqual(["context"]);
    expect(replaced.layout?.breakpoints).toBeUndefined();
  });

  test("resolves breakpoint colour tokens against the final authored theme", async () => {
    const engine = new ConfigEngine(new MockPlatformRuntime(), defaults);
    const config = (
      await engine.resolve(
        "claude",
        document({
          theme: { name: "nord" },
          layout: {
            lines: [["model"]],
            breakpoints: [{ min_width: 140, lines: [[{ type: "cwd", fg: "palette.detail" }]] }],
          },
        }),
      )
    ).config;

    expect(descriptorColor(config.layout?.breakpoints?.[0]?.lines[0]?.[0]?.fg, config)).toEqual(
      config.palette.detail,
    );
    expect(Object.isFrozen(config.layout?.breakpoints?.[0]?.lines)).toBe(true);
  });

  test("an active error causes one atomic provider-default fallback", async () => {
    const engine = new ConfigEngine(new MockPlatformRuntime(), defaults);
    const result = await engine.resolve(
      "claude",
      document({
        separator: "must not leak",
        agents: { claude: { layout: { preset: "does-not-exist" } } },
      }),
    );

    expect(result.usedFallback).toBe(true);
    expect(result.config.lines).toHaveLength(1);
    expect(result.config.separator).toBe(" │ ");
    expect(result.diagnostics[0]?.code).toBe("config.preset.unknown");
  });

  describe("a preset name that matches no file", () => {
    const mine = toToml({ separator: " MINE ", layout: { lines: [["model"]] } });

    test("a misspelt name beside a real preset falls back, and validation calls it unknown", async () => {
      const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets" } });
      runtime.writeFileSync("/presets/mine.toml", mine);

      await unknownPreset(runtime, "mien");
    });

    test("a misspelt name is unknown when the next directory has the real preset", async () => {
      const runtime = new MockPlatformRuntime({
        env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets", XDG_CONFIG_HOME: "/xdg" },
      });
      runtime.writeFileSync("/presets/other.toml", mine);
      runtime.writeFileSync("/xdg/agent-statusbar/presets/mine.toml", mine);

      await unknownPreset(runtime, "mien");
    });

    test("a direct .toml path that does not exist is an unknown preset in config.toml", async () => {
      await unknownPreset(new MockPlatformRuntime({ cwd: "/workspace" }), "./gone.toml");
    });
  });

  test("a global invalid widget width takes the complete fallback and validation reports it", async () => {
    const engine = new ConfigEngine(new MockPlatformRuntime(), defaults);
    const source = document({
      separator: "must not leak",
      layout: { lines: [[{ type: "context", width: -1 }]] },
    });
    const expected = (await engine.resolve("claude", document({}))).config;
    const result = await engine.resolve("claude", source);
    const report = await engine.validate(source);

    expect(result.usedFallback).toBe(true);
    expect(result.config).toEqual(expected);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "presentation.widget.value.range",
        severity: "error",
        scope: "global",
        path: "$.layout.lines[0][0].width",
      }),
    );
    expect(report.valid).toBe(false);
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "presentation.widget.value.range",
        severity: "error",
        scope: "global",
        path: "$.layout.lines[0][0].width",
      }),
    );
  });

  test("an unknown global theme slot takes the complete fallback and validation reports it", async () => {
    const engine = new ConfigEngine(new MockPlatformRuntime(), defaults);
    const source = document({
      separator: "must not leak",
      theme: { model_badgee: "#ffffff" },
    });
    const expected = (await engine.resolve("claude", document({}))).config;
    const result = await engine.resolve("claude", source);
    const report = await engine.validate(source);

    expect(result.usedFallback).toBe(true);
    expect(result.config).toEqual(expected);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "presentation.theme.key.unknown",
        severity: "error",
        scope: "global",
        path: "$.theme.model_badgee",
      }),
    );
    expect(report.valid).toBe(false);
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "presentation.theme.key.unknown",
        severity: "error",
        scope: "global",
        path: "$.theme.model_badgee",
      }),
    );
  });

  test("an invalid active global preset falls back without authored values leaking", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.writeFileSync("/broken.json", toToml({ layout: { lines: [42] } }));
    const engine = new ConfigEngine(runtime, defaults);
    const expected = (await engine.resolve("claude", document({}))).config;
    const result = await engine.resolve(
      "claude",
      document({
        layout: { preset: "/broken.json" },
        separator: "must not leak",
        theme: { name: "cyberpunk" },
      }),
    );

    expect(result.usedFallback).toBe(true);
    expect(result.config).toEqual(expected);
    expect(result.config.lines).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      code: "presentation.lines.row.type",
      scope: "global",
      source: "/broken.json",
      // The path as written in the preset file, and the code config.toml gives the same row.
      path: "$.layout.lines[0]",
    });
  });

  test("an invalid active-agent preset takes the complete provider fallback", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.writeFileSync("/broken.json", toToml({ layout: { lines: [[]] } }));
    const engine = new ConfigEngine(runtime, defaults);
    const expected = (await engine.resolve("claude", document({}))).config;
    const result = await engine.resolve(
      "claude",
      document({
        layout: { preset: "minimal" },
        separator: "global value",
        agents: {
          claude: {
            layout: { preset: "/broken.json" },
            separator: "agent value",
            theme: { icons: "none" },
          },
        },
      }),
    );

    expect(result.usedFallback).toBe(true);
    expect(result.config).toEqual(expected);
    expect(result.diagnostics[0]).toMatchObject({
      code: "presentation.lines.row.empty",
      scope: "agent:claude",
      source: "/broken.json",
    });
  });

  test("errors in inactive agents do not degrade the active agent", async () => {
    const engine = new ConfigEngine(new MockPlatformRuntime(), defaults);
    const source = document({ agents: { claude: { layout: { preset: "missing" } } } });

    const active = await engine.resolve("antigravity", source);
    expect(active.usedFallback).toBe(false);
    expect(active.diagnostics).toHaveLength(0);

    const report = await engine.validate(source);
    expect(report.valid).toBe(false);
    expect(report.diagnostics[0]?.scope).toBe("agent:claude");
  });

  test("invalid inactive-agent preset files are reported only by full validation", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.writeFileSync("/broken.json", toToml({ layout: { lines: [[{ type: "missing" }]] } }));
    const engine = new ConfigEngine(runtime, defaults);
    const source = document({ agents: { claude: { layout: { preset: "/broken.json" } } } });

    const active = await engine.resolve("antigravity", source);
    expect(active.usedFallback).toBe(false);
    expect(active.config.lines).toHaveLength(1);
    expect(active.diagnostics).toEqual([]);

    const report = await engine.validate(source);
    expect(report.valid).toBe(false);
    expect(report.diagnostics[0]).toMatchObject({
      code: "presentation.widget.unknown",
      scope: "agent:claude",
      source: "/broken.json",
    });
  });

  test("a config selecting a custom preset that is not TOML is invalid", async () => {
    const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets" } });
    runtime.writeFileSync("/presets/broken.toml", "{ broken");
    let reason = "";
    try {
      Bun.TOML.parse("{ broken");
    } catch (error) {
      reason = String(error);
    }
    const engine = new ConfigEngine(runtime, defaults);

    const report = await engine.validate(document({ layout: { preset: "broken" } }));

    expect(report.valid).toBe(false);
    expect(report.diagnostics).toEqual([
      {
        code: "config.preset.parse",
        severity: "error",
        source: "/presets/broken.toml",
        scope: "global",
        path: "$",
        message: `Unable to parse preset at /presets/broken.toml as TOML: ${reason}`,
      },
    ]);
  });

  test("resolves each selected preset only once per engine pass", async () => {
    class CountingRuntime extends MockPlatformRuntime {
      reads = 0;
      override readFileSync(filePath: string): string {
        if (filePath === "/selected.json") {
          this.reads += 1;
        }
        return super.readFileSync(filePath);
      }
    }
    const runtime = new CountingRuntime();
    runtime.writeFileSync("/selected.json", toToml({ layout: { lines: [["model"]] } }));
    const engine = new ConfigEngine(runtime, defaults);

    const result = await engine.resolve(
      "antigravity",
      document({ layout: { preset: "/selected.json" } }),
    );

    expect(result.usedFallback).toBe(false);
    expect(runtime.reads).toBe(1);
  });

  test("rejects ambiguous layout intent and unknown scope keys", async () => {
    const engine = new ConfigEngine(new MockPlatformRuntime(), defaults);
    const report = await engine.validate(
      document({
        // A `show_*` key is an unknown key: a document that carries one is told so rather than
        // silently ignored.
        show_model: true,
        layout: {
          preset: "default",
          lines: [["model"]],
          breakpoints: [{ min_width: 140, lines: [["cwd"]] }],
          mystery: true,
        },
      }),
    );

    expect(report.diagnostics.map((entry) => entry.code)).toEqual([
      "config.key.unknown",
      "config.layout.key.unknown",
      "config.layout.ambiguous",
    ]);
  });

  describe("scope diagnostic locations", () => {
    test.each([
      [
        "global schema type",
        { $schema: 42 },
        {
          code: "config.value.type",
          severity: "error",
          source: "/config.toml",
          scope: "global",
          path: "$.$schema",
          message: "'$schema' must be a string.",
        },
      ],
      [
        "global layout type",
        { layout: 42 },
        {
          code: "config.layout.type",
          severity: "error",
          source: "/config.toml",
          scope: "global",
          path: "$.layout",
          message: "'layout' must be an object.",
        },
      ],
      [
        "global preset type",
        { layout: { preset: 42 } },
        {
          code: "config.preset.type",
          severity: "error",
          source: "/config.toml",
          scope: "global",
          path: "$.layout.preset",
          message: "'layout.preset' must be a non-empty string.",
        },
      ],
      [
        "global drop-marker enum",
        { layout: { drop_marker_only_rows: "sometimes" } },
        {
          code: "config.value.enum",
          severity: "error",
          source: "/config.toml",
          scope: "global",
          path: "$.layout.drop_marker_only_rows",
          message: "'layout.drop_marker_only_rows' must be 'auto', 'always', or 'never'.",
        },
      ],
      [
        "agent scope type",
        { agents: { claude: "broken" } },
        {
          code: "config.scope.type",
          severity: "error",
          source: "/config.toml",
          scope: "agent:claude",
          path: "$.agents.claude",
          message: "Configuration scope must be an object.",
        },
      ],
      [
        "agent scalar type",
        { agents: { claude: { color: "yes" } } },
        {
          code: "config.value.type",
          severity: "error",
          source: "/config.toml",
          scope: "agent:claude",
          path: "$.agents.claude.color",
          message: "'color' must be a boolean.",
        },
      ],
      [
        "agent layout type",
        { agents: { claude: { layout: 42 } } },
        {
          code: "config.layout.type",
          severity: "error",
          source: "/config.toml",
          scope: "agent:claude",
          path: "$.agents.claude.layout",
          message: "'layout' must be an object.",
        },
      ],
      [
        "agent preset type",
        { agents: { claude: { layout: { preset: 42 } } } },
        {
          code: "config.preset.type",
          severity: "error",
          source: "/config.toml",
          scope: "agent:claude",
          path: "$.agents.claude.layout.preset",
          message: "'layout.preset' must be a non-empty string.",
        },
      ],
      [
        "agent drop-marker enum",
        { agents: { claude: { layout: { drop_marker_only_rows: "sometimes" } } } },
        {
          code: "config.value.enum",
          severity: "error",
          source: "/config.toml",
          scope: "agent:claude",
          path: "$.agents.claude.layout.drop_marker_only_rows",
          message: "'layout.drop_marker_only_rows' must be 'auto', 'always', or 'never'.",
        },
      ],
    ] as const)("%s", async (_label, authored, expected) => {
      const engine = new ConfigEngine(new MockPlatformRuntime(), defaults);

      const report = await engine.validate(document(authored));

      expect(report.diagnostics).toEqual([expected]);
    });
  });

  test("a relative config path is relative to runtime.cwd(), never the host's directory", async () => {
    // The mock filesystem holds a different config at the host's directory, so only a read that
    // resolves against the injected runtime's cwd sees the one asserted on.
    const runtime = new MockPlatformRuntime({
      cwd: "/workspace",
      env: { AGENT_STATUSBAR_CONFIG: "agent-statusbar.toml" },
    });
    expect(runtime.cwd()).not.toBe(process.cwd());
    runtime.writeFileSync("/workspace/agent-statusbar.toml", toToml({ separator: " ~ " }));
    runtime.writeFileSync(
      path.join(process.cwd(), "agent-statusbar.toml"),
      toToml({ separator: " ! " }),
    );
    const engine = new ConfigEngine(runtime, defaults);

    const fromEnv = await engine.resolve("claude");
    expect(fromEnv.config.separator).toBe(" ~ ");
    // The path as written still labels the source.
    expect(fromEnv.source).toBe("agent-statusbar.toml");
    const fromPath = await engine.resolve("claude", { kind: "path", path: "agent-statusbar.toml" });
    expect(fromPath.config.separator).toBe(" ~ ");
  });

  test("the authored engine never reads a document or read-error source from the file system", () => {
    // The outer ConfigEngine performs the one read and hands over its result, so neither source
    // kind may probe or read a path: the counts stay at zero.
    class CountingRuntime extends MockPlatformRuntime {
      readonly statCalls: Array<string> = [];
      readonly readCalls: Array<string> = [];
      override statSync(filePath: string) {
        this.statCalls.push(filePath);
        return super.statSync(filePath);
      }
      override readFileSync(filePath: string): string {
        this.readCalls.push(filePath);
        return super.readFileSync(filePath);
      }
    }
    const runtime = new CountingRuntime();
    const document = tomlSource(
      {
        layout: { preset: "powerline" },
        theme: { name: "nord" },
        separator: " ~ ",
      },
      "agent-statusbar.toml",
    );
    const readError = {
      kind: "read-error" as const,
      path: "agent-statusbar.toml",
      error: new Error("EACCES: permission denied"),
    };

    expect(resolveAuthoredConfig(runtime, defaults, "claude", document).diagnostics).toEqual([]);
    expect(validateAuthoredConfig(runtime, document).valid).toBe(true);
    expect(
      resolveAuthoredConfig(runtime, defaults, "claude", readError).diagnostics,
    ).toContainEqual(
      expect.objectContaining({ code: "config.read", source: "agent-statusbar.toml" }),
    );
    expect(validateAuthoredConfig(runtime, readError).valid).toBe(false);
    expect(runtime.statCalls).toEqual([]);
    expect(runtime.readCalls).toEqual([]);
  });

  test("ConfigEngine.validate reads a relative path from runtime.cwd() and labels it as written", async () => {
    const runtime = new MockPlatformRuntime({ cwd: "/workspace" });
    runtime.writeFileSync("/workspace/agent-statusbar.toml", toToml({ color: 7 }));
    runtime.writeFileSync(
      path.join(process.cwd(), "agent-statusbar.toml"),
      toToml({ separator: " ! " }),
    );
    const engine = new ConfigEngine(runtime, defaults);

    const report = await engine.validate({ kind: "path", path: "agent-statusbar.toml" });
    expect(report.valid).toBe(false);
    expect(report.source).toBe("agent-statusbar.toml");
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({ source: "agent-statusbar.toml", path: "$.color" }),
    );
  });

  test("ConfigEngine.resolve labels a relative path's diagnostics with the path as written", async () => {
    const runtime = new MockPlatformRuntime({ cwd: "/workspace" });
    runtime.writeFileSync("/workspace/agent-statusbar.toml", toToml({ color: 7 }));
    runtime.writeFileSync(
      path.join(process.cwd(), "agent-statusbar.toml"),
      toToml({ separator: " ! " }),
    );
    const engine = new ConfigEngine(runtime, defaults);

    const resolution = await engine.resolve("claude", {
      kind: "path",
      path: "agent-statusbar.toml",
    });
    expect(resolution.source).toBe("agent-statusbar.toml");
    expect(resolution.diagnostics).toContainEqual(
      expect.objectContaining({ source: "agent-statusbar.toml", path: "$.color" }),
    );
  });

  test("reads the config file without a stat probe first", async () => {
    // The read answers whether the file is there.
    class StatCountingRuntime extends MockPlatformRuntime {
      readonly statPaths: Array<string> = [];
      override statSync(filePath: string) {
        this.statPaths.push(filePath);
        return super.statSync(filePath);
      }
    }
    const runtime = new StatCountingRuntime();
    runtime.writeFileSync("/config.toml", toToml({ separator: " ~ " }));
    runtime.writeFileSync("/file.toml", toToml({ separator: " ! " }));
    runtime.mkdirSync("/directory.toml", { recursive: true });
    const engine = new ConfigEngine(runtime, defaults);

    expect(
      (await engine.resolve("claude", { kind: "path", path: "/config.toml" })).config.separator,
    ).toBe(" ~ ");
    expect(runtime.statPaths).not.toContain("/config.toml");

    // Absent (ENOENT), and absent below a file (ENOTDIR), are the provider default with no
    // diagnostic, and the failed read alone says so: no stat follows it.
    const missing = (await engine.resolve("claude")).config;
    for (const absent of ["/absent.toml", "/file.toml/below.toml"]) {
      const resolution = await engine.resolve("claude", { kind: "path", path: absent });
      expect(resolution.config).toBe(missing);
      expect(resolution.diagnostics).toEqual([]);
      expect(resolution.source).toBe(absent);
      expect(await engine.validate({ kind: "path", path: absent })).toEqual({
        valid: true,
        diagnostics: [],
        source: absent,
      });
      expect(runtime.statPaths.filter((statted) => statted === absent)).toEqual([]);
    }

    // A directory is there but unreadable as a file (EISDIR), which is a read diagnostic.
    const directory = await engine.resolve("claude", { kind: "path", path: "/directory.toml" });
    expect(directory.diagnostics).toContainEqual(
      expect.objectContaining({ code: "config.read", source: "/directory.toml" }),
    );
  });

  test("any other read failure is a diagnostic only when something is at the path", async () => {
    // EACCES on the file itself is a read error; EACCES on a parent directory leaves nothing
    // inspectable, which is no config file.
    class DeniedRuntime extends MockPlatformRuntime {
      override readFileSync(filePath: string): string {
        if (filePath.startsWith("/denied")) {
          throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        }
        return super.readFileSync(filePath);
      }
    }
    const runtime = new DeniedRuntime();
    runtime.writeFileSync("/denied/config.toml", toToml({ separator: " ! " }));
    const engine = new ConfigEngine(runtime, defaults);

    expect(
      (await engine.validate({ kind: "path", path: "/denied/config.toml" })).diagnostics,
    ).toContainEqual(expect.objectContaining({ code: "config.read" }));
    expect(await engine.validate({ kind: "path", path: "/denied-dir/config.toml" })).toEqual({
      valid: true,
      diagnostics: [],
      source: "/denied-dir/config.toml",
    });
  });

  test("a real path below a file is no config file, not a read error", async () => {
    // ENOTDIR is a real-filesystem answer the mock only models, so this one runs against `fs`.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-config-"));
    try {
      const file = path.join(dir, "file.toml");
      fs.writeFileSync(file, toToml({ separator: " ! " }));
      const engine = new ConfigEngine(new BunRuntimeAdapter(), defaults);
      const below = path.join(file, "config.toml");

      expect(await engine.validate({ kind: "path", path: below })).toEqual({
        valid: true,
        diagnostics: [],
        source: below,
      });
      expect((await engine.resolve("claude", { kind: "path", path: below })).diagnostics).toEqual(
        [],
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("theme names", () => {
    const THEMES_DIR = "/themes";
    const agents = ["claude", "antigravity"] as const;

    function themedRuntime(): MockPlatformRuntime {
      return new MockPlatformRuntime({ env: { AGENT_STATUSBAR_THEMES_DIR: THEMES_DIR } });
    }

    /** Every filesystem call `runtime` gets for the themes directory or a path in it. */
    function recordThemeDirCalls(runtime: MockPlatformRuntime): Array<string> {
      const calls: Array<string> = [];
      const methods = ["readFileSync", "statSync", "lstatSync", "realpathSync", "readdirSync"];
      const target = runtime as unknown as Record<string, (filePath: string) => unknown>;
      for (const method of methods) {
        const original = target[method]!.bind(runtime);
        target[method] = (filePath) => {
          if (filePath === THEMES_DIR || filePath.startsWith(`${THEMES_DIR}/`)) {
            calls.push(`${method} ${filePath}`);
          }
          return original(filePath);
        };
      }
      return calls;
    }

    test("a near-miss theme name is an error with a suggestion, and falls back on both providers", async () => {
      const engine = new ConfigEngine(themedRuntime(), defaults);
      const source = document({ separator: "must not leak", theme: { name: "nrod" } });

      for (const agent of agents) {
        const providerDefault = (await engine.resolve(agent)).config;
        const result = await engine.resolve(agent, source);
        expect(result.usedFallback).toBe(true);
        expect(result.config).toBe(providerDefault);
        expect(themeDiagnostics(result.diagnostics)).toHaveLength(1);
      }
      const report = await engine.validate(source);
      expect(report.valid).toBe(false);
      expect(report.diagnostics).toEqual([
        expect.objectContaining({
          code: "config.theme.unknown",
          severity: "error",
          scope: "global",
          path: "$.theme.name",
          message: "Unknown theme 'nrod'. Did you mean 'nord'?",
        }),
      ]);
    });

    test("a distant theme name is the same error without a suggestion", async () => {
      const engine = new ConfigEngine(themedRuntime(), defaults);
      const source = document({ theme: { name: "nord-typo" } });

      for (const agent of agents) {
        const providerDefault = (await engine.resolve(agent)).config;
        const result = await engine.resolve(agent, source);
        expect(result.usedFallback).toBe(true);
        expect(result.config).toBe(providerDefault);
      }
      const report = await engine.validate(source);
      expect(report.valid).toBe(false);
      expect(report.diagnostics).toEqual([
        expect.objectContaining({
          code: "config.theme.unknown",
          severity: "error",
          path: "$.theme.name",
          message: "Unknown theme 'nord-typo'.",
        }),
      ]);
    });

    test("discovered theme files are suggestion candidates", async () => {
      const runtime = themedRuntime();
      runtime.writeFileSync(`${THEMES_DIR}/solarized.toml`, 'accent = "#268bd2"\n');
      const report = await new ConfigEngine(runtime, defaults).validate(
        document({ theme: { name: "solarised" } }),
      );

      expect(report.diagnostics[0]?.message).toBe(
        "Unknown theme 'solarised'. Did you mean 'solarized'?",
      );
    });

    test("a name holding a path separator and not ending in .toml is unknown, with the direct-path hint", async () => {
      const runtime = themedRuntime();
      for (const file of ["sub/foo.toml", "foo.toml", "bar.toml"]) {
        runtime.writeFileSync(`${THEMES_DIR}/${file}`, 'accent = "#268bd2"\n');
      }
      runtime.writeFileSync("/outside/bar.toml", 'accent = "#268bd2"\n');
      const engine = new ConfigEngine(runtime, defaults);

      // `n/ord` is one edit from `nord`, so only the hint keeps a near name from being suggested.
      const names = ["sub/foo", "../outside/bar", "sub/foo.TOML", "/outside/bar", "n/ord"];
      const reports = await Promise.all(
        names.map(async (name) => [
          name,
          (await engine.validate(document({ theme: { name } }))).diagnostics,
        ]),
      );
      expect(reports).toEqual(
        names.map((name) => [
          name,
          [
            expect.objectContaining({
              code: "config.theme.unknown",
              severity: "error",
              path: "$.theme.name",
              message: `Unknown theme '${name}'. A direct path must end in '.toml'.`,
            }),
          ],
        ]),
      );
    });

    test("a .toml value holding a path separator is still a direct path, and a missing one gets no hint", async () => {
      const runtime = themedRuntime();
      runtime.writeFileSync("/outside/bar.toml", 'accent = "#268bd2"\n');
      const engine = new ConfigEngine(runtime, defaults);

      const present = await engine.validate(document({ theme: { name: "/outside/bar.toml" } }));
      expect(present.diagnostics).toEqual([]);
      expect(present.valid).toBe(true);
      const missing = await engine.validate(document({ theme: { name: "/outside/nosuch.toml" } }));
      expect(missing.diagnostics).toEqual([
        expect.objectContaining({
          code: "config.theme.unknown",
          path: "$.theme.name",
          message: "Unknown theme '/outside/nosuch.toml'.",
        }),
      ]);
    });

    test("an unknown theme in an agent scope degrades only that agent", async () => {
      const engine = new ConfigEngine(themedRuntime(), defaults);
      const source = document({ agents: { claude: { theme: { name: "nope" } } } });

      const report = await engine.validate(source);
      expect(report.valid).toBe(false);
      expect(report.diagnostics).toEqual([
        expect.objectContaining({
          code: "config.theme.unknown",
          severity: "error",
          scope: "agent:claude",
          path: "$.agents.claude.theme.name",
        }),
      ]);

      const claude = await engine.resolve("claude", source);
      expect(claude.usedFallback).toBe(true);
      expect(claude.config).toBe((await engine.resolve("claude")).config);

      const antigravity = await engine.resolve("antigravity", source);
      expect(antigravity.usedFallback).toBe(false);
      expect(antigravity.diagnostics).toEqual([]);
    });

    test("a string theme is an error that names the table spelling, on both providers", async () => {
      const engine = new ConfigEngine(themedRuntime(), defaults);
      const source = tomlSource('theme = "nord"\n', "/config.toml");

      const report = await engine.validate(source);
      expect(report.valid).toBe(false);
      expect(report.diagnostics).toEqual([
        expect.objectContaining({
          code: "presentation.value.type",
          severity: "error",
          path: "$.theme",
          message: `'theme' must be a table: write [theme] with name = "nord".`,
        }),
      ]);
      for (const agent of agents) {
        expect((await engine.resolve(agent, source)).usedFallback).toBe(true);
      }
    });

    test("a blank name is presentation.theme.empty, not a silent auto", async () => {
      const engine = new ConfigEngine(themedRuntime(), defaults);
      for (const name of ["", "   "]) {
        const source = document({ theme: { name } });
        const report = await engine.validate(source);
        expect(report.diagnostics).toEqual([
          expect.objectContaining({
            code: "presentation.theme.empty",
            severity: "error",
            path: "$.theme.name",
            message: "'theme.name' must not be empty.",
          }),
        ]);
        expect((await engine.resolve("claude", source)).usedFallback).toBe(true);
      }
    });

    test("an empty [theme] table is valid and changes nothing", async () => {
      const engine = new ConfigEngine(themedRuntime(), defaults);
      const source = tomlSource("[theme]\n", "/config.toml");

      expect((await engine.validate(source)).diagnostics).toEqual([]);
      for (const agent of agents) {
        const result = await engine.resolve(agent, source);
        expect(result.usedFallback).toBe(false);
        expect(result.config).toEqual((await engine.resolve(agent)).config);
      }
    });

    test("a custom theme file that does not parse is an error naming the file", async () => {
      const runtime = themedRuntime();
      runtime.writeFileSync(`${THEMES_DIR}/mine.toml`, "[palette\naccent = \n");
      const engine = new ConfigEngine(runtime, defaults);
      const source = document({ separator: "must not leak", theme: { name: "mine" } });

      const report = await engine.validate(source);
      expect(report.valid).toBe(false);
      expect(report.diagnostics).toEqual([
        expect.objectContaining({
          code: "config.theme.unreadable",
          severity: "error",
          scope: "global",
          path: "$.theme.name",
          message: expect.stringContaining(`'${THEMES_DIR}/mine.toml'`),
        }),
      ]);
      expect(report.diagnostics[0]?.message).toContain("not valid TOML");
      for (const agent of agents) {
        const providerDefault = (await engine.resolve(agent)).config;
        const result = await engine.resolve(agent, source);
        expect(result.usedFallback).toBe(true);
        expect(result.config).toBe(providerDefault);
      }
    });

    test("a custom theme file with no theme content is an error naming the file", async () => {
      const runtime = themedRuntime();
      runtime.writeFileSync(`${THEMES_DIR}/blank.toml`, "# nothing here yet\n");
      const report = await new ConfigEngine(runtime, defaults).validate(
        document({ theme: { name: "blank" } }),
      );

      expect(report.diagnostics).toEqual([
        expect.objectContaining({
          code: "config.theme.unreadable",
          path: "$.theme.name",
          message: expect.stringContaining(`'${THEMES_DIR}/blank.toml'`),
        }),
      ]);
    });

    test("a custom theme file with a key the theme grammar does not have is an error in that file", async () => {
      const runtime = themedRuntime();
      runtime.writeFileSync(`${THEMES_DIR}/blank.toml`, "unrelated = 1\n");
      const report = await new ConfigEngine(runtime, defaults).validate(
        document({ theme: { name: "blank" } }),
      );

      expect(report.diagnostics).toEqual([
        {
          code: "presentation.theme.key.unknown",
          severity: "error",
          source: `${THEMES_DIR}/blank.toml`,
          scope: "global",
          path: "$.unrelated",
          message: "Unknown theme key 'unrelated'.",
        },
      ]);
    });

    test("auto, every built-in theme, a custom file and a direct path validate clean", async () => {
      const runtime = themedRuntime();
      const valid = 'accent = "#ff8800"\n';
      runtime.writeFileSync(`${THEMES_DIR}/my_theme.toml`, valid);
      runtime.writeFileSync("/elsewhere/direct.toml", valid);
      const engine = new ConfigEngine(runtime, defaults);
      const names = [
        "auto",
        "AUTO",
        ...Object.keys(BUILTIN_THEMES),
        ...Object.keys(BUILTIN_THEMES).map((name) => ` ${name.toUpperCase()} `),
        "my_theme",
        "my-theme",
        "my-theme.toml",
        "/elsewhere/direct.toml",
      ];
      expect(Object.keys(BUILTIN_THEMES).length).toBeGreaterThan(0);

      for (const name of names) {
        const theme = { name };
        const source = document({ theme, agents: { claude: { theme } } });
        const report = await engine.validate(source);
        expect({ name, diagnostics: report.diagnostics }).toEqual({ name, diagnostics: [] });
        const result = await engine.resolve("claude", source);
        expect(result.usedFallback).toBe(false);
        expect(result.config.palette).toEqual(resolveTheme(name, runtime).palette);
      }
    });

    test("a custom preset naming an unknown theme is an error against the preset file", async () => {
      const runtime = themedRuntime();
      runtime.writeFileSync(
        "/presets/mine.toml",
        toToml({ theme: { name: "nrod" }, layout: { lines: [["model", "context"]] } }),
      );
      const engine = new ConfigEngine(runtime, defaults);
      const source = document({ layout: { preset: "/presets/mine.toml" } });

      for (const agent of agents) {
        const providerDefault = (await engine.resolve(agent)).config;
        const result = await engine.resolve(agent, source);
        expect(result.usedFallback).toBe(true);
        expect(result.config).toBe(providerDefault);
      }
      const report = await engine.validate(source);
      expect(report.valid).toBe(false);
      expect(report.diagnostics).toEqual([
        expect.objectContaining({
          code: "config.theme.unknown",
          severity: "error",
          scope: "global",
          source: "/presets/mine.toml",
          path: "$.theme.name",
          message: "Unknown theme 'nrod'. Did you mean 'nord'?",
        }),
      ]);
    });

    test("a custom preset naming a built-in theme validates clean", async () => {
      const runtime = themedRuntime();
      runtime.writeFileSync(
        "/presets/fine.toml",
        toToml({ theme: { name: "nord" }, layout: { lines: [["model", "context"]] } }),
      );
      const engine = new ConfigEngine(runtime, defaults);
      const source = document({ agents: { claude: { layout: { preset: "/presets/fine.toml" } } } });

      expect((await engine.validate(source)).diagnostics).toEqual([]);
      const result = await engine.resolve("claude", source);
      expect(result.usedFallback).toBe(false);
      expect(result.config.palette.name).toBe("Nord");
    });

    // A preset's agent scopes name themes too; each is checked against the preset
    // file at the path the file wrote it, not only the preset's root theme.
    test("an unknown theme in a custom preset's agent scope is an error against the preset file", async () => {
      const runtime = themedRuntime();
      runtime.writeFileSync(
        "/presets/scoped.toml",
        toToml({
          layout: { lines: [["model", "context"]] },
          agents: { claude: { theme: { name: "nrod" } } },
        }),
      );
      const report = await new ConfigEngine(runtime, defaults).validate(
        document({ layout: { preset: "/presets/scoped.toml" } }),
      );

      expect(report.valid).toBe(false);
      expect(report.diagnostics).toEqual([
        {
          code: "config.theme.unknown",
          severity: "error",
          scope: "global",
          source: "/presets/scoped.toml",
          path: "$.agents.claude.theme.name",
          message: "Unknown theme 'nrod'. Did you mean 'nord'?",
        },
      ]);
    });

    // A preset may set presentation alone; selecting it by name must not swap the
    // provider default's grid for layer zero's.
    function presetRuntime(): MockPlatformRuntime {
      const runtime = new MockPlatformRuntime({
        env: { AGENT_STATUSBAR_THEMES_DIR: THEMES_DIR, AGENT_STATUSBAR_PRESETS_DIR: "/presets" },
      });
      runtime.writeFileSync("/presets/nord-only.toml", '[theme]\nname = "nord"\n');
      return runtime;
    }

    test("a named preset with no lines narrows the provider default, as the inline theme does", async () => {
      const engine = new ConfigEngine(presetRuntime(), defaults);
      const viaPreset = document({ layout: { preset: "nord-only" } });
      const inline = document({ theme: { name: "nord" } });

      expect((await engine.validate(viaPreset)).diagnostics).toEqual([]);
      expect((await engine.validate(inline)).diagnostics).toEqual([]);
      for (const agent of agents) {
        const providerDefault = (await engine.resolve(agent)).config;
        const expected = await engine.resolve(agent, inline);
        const result = await engine.resolve(agent, viaPreset);
        expect(result.usedFallback).toBe(false);
        expect({ agent, lines: result.config.lines }).toEqual({
          agent,
          lines: expected.config.lines,
        });
        expect({ agent, breakpoints: result.config.layout?.breakpoints }).toEqual({
          agent,
          breakpoints: expected.config.layout?.breakpoints,
        });
        expect(gridTypes(result.config.lines)).toEqual(gridTypes(providerDefault.lines));
        expect(result.config.layout?.breakpoints?.map(({ lines }) => gridTypes(lines))).toEqual(
          providerDefault.layout?.breakpoints?.map(({ lines }) => gridTypes(lines)),
        );
        expect(result.config.palette).toEqual(expected.config.palette);
        expect(result.config.authoredTheme).toEqual(expected.config.authoredTheme);
        expect(result.config.palette.name).toBe("Nord");
      }
    });

    test("a named preset with lines still replaces the provider default's grid", async () => {
      const engine = new ConfigEngine(presetRuntime(), defaults);
      const source = document({ layout: { preset: "minimal" } });

      expect((await engine.validate(source)).diagnostics).toEqual([]);
      for (const agent of agents) {
        const providerDefault = (await engine.resolve(agent)).config;
        const result = await engine.resolve(agent, source);
        expect(result.usedFallback).toBe(false);
        expect(gridTypes(result.config.lines)).toEqual(
          gridTypes(BUILTIN_PRESETS.minimal.layout!.lines!),
        );
        expect(gridTypes(result.config.lines)).not.toEqual(gridTypes(providerDefault.lines));
        expect(result.config.layout?.breakpoints).toEqual(
          BUILTIN_PRESETS.minimal.layout!.breakpoints,
        );
      }
    });

    test("an agent preset with no lines keeps the global preset's grid", async () => {
      const engine = new ConfigEngine(presetRuntime(), defaults);
      const globalOnly = document({ layout: { preset: "minimal" } });
      const source = document({
        layout: { preset: "minimal" },
        agents: Object.fromEntries(
          agents.map((agent) => [agent, { layout: { preset: "nord-only" } }]),
        ),
      });

      expect((await engine.validate(source)).diagnostics).toEqual([]);
      for (const agent of agents) {
        const expected = (await engine.resolve(agent, globalOnly)).config;
        const result = await engine.resolve(agent, source);
        expect(result.usedFallback).toBe(false);
        expect(result.config.lines).toEqual(expected.lines);
        expect(result.config.layout?.breakpoints).toEqual(expected.layout?.breakpoints);
        expect(result.config.palette.name).toBe("Nord");
      }
    });

    test("a built-in preset's theme is trusted, not looked up on disk", async () => {
      const runtime = themedRuntime();
      const themeDirCalls = recordThemeDirCalls(runtime);
      const engine = new ConfigEngine(runtime, defaults);
      const source = document({ layout: { preset: "cyberpunk" } });

      expect((await engine.validate(source)).diagnostics).toEqual([]);
      const result = await engine.resolve("claude", source);
      expect(result.usedFallback).toBe(false);
      expect(result.config.palette.name).toBe(BUILTIN_PALETTES.cyberpunk!.name);
      expect(themeDirCalls).toEqual([]);
    });

    test("the trusted no-config path never looks a theme name up", async () => {
      // The provider default is memoized per process, by agent among other things, and earlier
      // tests have already built it for the real agents. Agent keys used nowhere else make each
      // built-in preset's default be built here.
      const pinAgents = Object.fromEntries(
        Object.keys(BUILTIN_PRESETS).map((preset) => [`theme-lookup-pin-${preset}`, preset]),
      );
      const runtime = themedRuntime();
      const themeDirCalls = recordThemeDirCalls(runtime);
      const engine = new ConfigEngine(runtime, pinAgents);
      for (const agent of Object.keys(pinAgents)) {
        expect((await engine.resolve(agent)).usedFallback).toBe(false);
        expect((await engine.resolve(agent, document({}))).usedFallback).toBe(false);
      }
      expect(themeDirCalls).toEqual([]);

      // The recording is live: the authored path does look an unknown name up in the directory.
      await engine.validate(document({ theme: { name: "nope" } }));
      expect(themeDirCalls).not.toEqual([]);
    });

    test("a custom theme file is read once on the authored path", async () => {
      const runtime = themedRuntime();
      runtime.writeFileSync(`${THEMES_DIR}/mine.toml`, 'accent = "#ff8800"\n');
      const read = spyOn(runtime, "readFileSync");
      const result = await new ConfigEngine(runtime, defaults).resolve(
        "claude",
        document({ theme: { name: "mine" } }),
      );

      expect(result.config.palette.accent).toEqual(parseColor("#ff8800"));
      expect(read.mock.calls.filter(([file]) => file === `${THEMES_DIR}/mine.toml`)).toHaveLength(
        1,
      );
    });

    test("a custom theme file's display name is its file name", async () => {
      const runtime = themedRuntime();
      runtime.writeFileSync(`${THEMES_DIR}/mine.toml`, 'accent = "#ff8800"\n');
      const engine = new ConfigEngine(runtime, defaults);
      const source = document({ theme: { name: "mine" } });

      expect((await engine.validate(source)).diagnostics).toEqual([]);
      for (const agent of agents) {
        const result = await engine.resolve(agent, source);
        expect(result.usedFallback).toBe(false);
        expect(result.config.palette.name).toBe("mine");
      }
    });

    test("a theme file that sets name is an error in that file, wherever it is named from", async () => {
      const runtime = themedRuntime();
      runtime.writeFileSync(`${THEMES_DIR}/mine.toml`, 'name = "Display"\naccent = "#ff8800"\n');
      runtime.writeFileSync(
        "/presets/mine.toml",
        toToml({ theme: { name: "mine" }, layout: { lines: [["model"]] } }),
      );
      const engine = new ConfigEngine(runtime, defaults);
      const error = (scope: "global" | `agent:${string}`) => ({
        code: "presentation.theme.key.unknown",
        severity: "error" as const,
        source: `${THEMES_DIR}/mine.toml`,
        scope,
        path: "$.name",
        message: "Unknown theme key 'name'. A theme file is named by its file name.",
      });

      const authored = document({
        theme: { name: "mine" },
        agents: { claude: { theme: { name: "mine" } } },
      });
      expect((await engine.validate(authored)).diagnostics).toEqual([error("global")]);
      for (const agent of agents) {
        expect((await engine.resolve(agent, authored)).usedFallback).toBe(true);
      }

      const viaPreset = document({ layout: { preset: "/presets/mine.toml" } });
      expect((await engine.validate(viaPreset)).diagnostics).toEqual([error("global")]);
    });
  });
});
