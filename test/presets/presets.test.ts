import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigEngine } from "../../src/config/engine";
import type { Config, WidgetDescriptor } from "../../src/config/types";
import { BunRuntimeAdapter } from "../../src/platform/platformRuntime";
import { CaseInsensitiveRuntime, TempRootRuntime } from "../helpers/runtime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { selectNamedFile } from "../../src/config/namedFileSearch";
import {
  BUILTIN_PRESETS,
  findPreset,
  listPresets,
  loadPresetFromFile,
  parsePresetContent,
  presetSearchPaths,
  validatePreset,
} from "../../src/presets";
import type { PresetResolution, ResolvedPreset } from "../../src/presets";
import { toToml, tomlSource } from "../helpers/config";

function resolved(result: PresetResolution): ResolvedPreset {
  expect(result.status).toBe("resolved");
  if (result.status === "failed") {
    throw new Error(result.diagnostics[0]?.message);
  }
  return result;
}

/** The reason Bun's TOML parser gives for `content`, as the loader quotes it. */
function tomlParseError(content: string): string {
  try {
    Bun.TOML.parse(content);
  } catch (error) {
    return String(error);
  }
  throw new Error("expected the content not to parse as TOML");
}

/**
 * The two mock filesystems, and the real one under a temporary root, because behaviour here
 * depends on filesystem semantics. Each world writes the named preset files and hands back its
 * runtime and how to clean it up. A bare file name is written in the
 * presets directory; a path, such as `xdg/agent-statusbar/presets/a.toml`, under the root, with
 * `XDG_CONFIG_HOME` at `xdg`.
 */
const underRoot = (file: string) => (file.includes("/") ? file : path.join("presets", file));

/** The source `name` resolves to, from the root, or the code it fails with. */
function presetAt(name: string, runtime: MockPlatformRuntime | TempRootRuntime): string {
  const found = findPreset(name, runtime);
  if (found.status === "failed") {
    return found.diagnostics[0]?.code ?? "failed";
  }
  return "root" in runtime ? `/${path.relative(runtime.root, found.source)}` : found.source;
}

describe("PresetEngine Test Suite", () => {
  describe("Built-in Presets Resolution", () => {
    test("the one default has a complete base layout and one 80-column breakpoint", () => {
      const preset = resolved(findPreset("default")).fragment;
      const base = preset.layout?.lines as Array<Array<WidgetDescriptor>>;
      expect(base.map((row) => row.map((widget) => widget.type))).toEqual([
        ["model", "cwd", "vim", "tool_confirmation", "context", "usage"],
      ]);
      expect(base[0]?.[1]?.depth).toBe(1);
      expect(base[0]?.[4]?.style).toBe("compact");
      expect(base.flat().some((widget) => widget.type === "spacer")).toBe(false);

      expect(preset.layout?.breakpoints?.map((breakpoint) => breakpoint.min_width)).toEqual([80]);
      const at80 = preset.layout?.breakpoints?.[0];
      expect(at80?.lines.map((row) => row.map((widget) => widget.type))).toEqual([
        ["model", "cwd", "git", "execution_mode", "vim", "agent_state", "cost"],
        ["context", "usage"],
        ["tools"],
        ["agents"],
        ["todos"],
      ]);

      const [identity, meters] = at80?.lines ?? [];
      expect(identity?.[0]?.fg).toBeUndefined();
      // An authored `fg` replaces a widget's own colours, so `execution_mode` keeps
      // its declared colour and `agent_state` its state tones by authoring none.
      const ownColour = new Set(["agent_state", "execution_mode"]);
      for (const widget of identity?.slice(1) ?? []) {
        expect(widget.fg, widget.type).toBe(
          ownColour.has(widget.type) ? undefined : "theme.detail",
        );
      }
      // Likewise `context` and `usage`, whose bars draw their level colour.
      expect(meters?.[0]?.fg).toBeUndefined();
      expect(meters?.[1]?.fg).toBeUndefined();
    });

    test("directly exported built-in presets are deeply frozen on import", async () => {
      const { defaultPreset, minimalPreset, powerlinePreset } =
        await import("../../src/presets/data");
      for (const preset of [defaultPreset, minimalPreset, powerlinePreset]) {
        expect(Object.isFrozen(preset)).toBe(true);
        expect(Object.isFrozen(preset.layout)).toBe(true);
        expect(Object.isFrozen(preset.layout?.lines)).toBe(true);
        expect(Object.isFrozen(preset.layout?.lines?.[0])).toBe(true);
        expect(Object.isFrozen(preset.layout?.lines?.[0]?.[0])).toBe(true);
      }
    });

    test("resolves built-in presets by name", () => {
      const defaultLayout = resolved(findPreset("default")).fragment;
      expect(defaultLayout.separator).toBe(" │ ");
      expect(Array.isArray(defaultLayout.layout?.lines)).toBe(true);

      expect(resolved(findPreset("minimal")).fragment.separator).toBe("  ");
      expect(resolved(findPreset("minimal")).fragment.layout?.lines?.length).toBe(1);
      expect(resolved(findPreset("powerline")).fragment.powerline?.enabled).toBe(true);
      expect(resolved(findPreset("powerline")).fragment.powerline?.style).toBe("slant");
      expect(resolved(findPreset("dense")).fragment.layout?.lines?.length).toBe(3);
      expect(resolved(findPreset("cyberpunk")).fragment.separator).toBe(" ");
    });

    test("a built-in's trusted resolution is exactly what the validator would produce", () => {
      // Identical canonical output: trusting a built-in changes nothing but who pays.
      for (const [name, preset] of Object.entries(BUILTIN_PRESETS)) {
        expect(findPreset(name), name).toEqual(validatePreset(preset, `<builtin:${name}>`));
      }
    });

    test("no process runs the preset validator over a built-in", () => {
      // A fresh process, because `findPreset` memoizes each built-in's resolution for the life of
      // the process and the tests above have already warmed every one. The spy is installed on
      // the loader's namespace before `src/presets` is first imported.
      const script = `
        import { spyOn } from "bun:test";
        import * as loader from "./src/presets/loader";
        const validate = spyOn(loader, "validatePreset");
        const { BUILTIN_PRESETS, findPreset } = await import("./src/presets");
        const statuses = Object.keys(BUILTIN_PRESETS).map((name) => findPreset(name).status);
        const builtinCalls = validate.mock.calls.length;
        // The spy is live: a custom preset document still goes through the validator.
        loader.parsePresetContent('separator = " "');
        console.log(JSON.stringify({ statuses, builtinCalls, liveCalls: validate.mock.calls.length }));
      `;
      const result = Bun.spawnSync(["bun", "-e", script], {
        cwd: path.resolve(import.meta.dir, "../.."),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const { statuses, builtinCalls, liveCalls } = JSON.parse(result.stdout.toString());
      expect(statuses).toEqual(Object.keys(BUILTIN_PRESETS).map(() => "resolved"));
      expect(builtinCalls).toBe(0);
      expect(liveCalls).toBe(1);
    });

    test("a built-in resolves to exactly what its table declares", () => {
      for (const [name, preset] of Object.entries(BUILTIN_PRESETS)) {
        const builtin = resolved(findPreset(name)).fragment;

        // Every key the table declares, and only those, down to each descriptor: a built-in is a
        // config fragment, so its resolution must not grow a key the table did not write, least of
        // all a `flex` the compositor's spacer rule already answers.
        expect(Object.keys(builtin), name).toEqual(Object.keys(preset));
        expect(builtin, name).toEqual(preset);
        const descriptors = [
          ...(builtin.layout?.lines ?? []),
          ...(builtin.layout?.breakpoints ?? []).flatMap((breakpoint) => breakpoint.lines),
        ].flat();
        const written = [
          ...(preset.layout?.lines ?? []),
          ...(preset.layout?.breakpoints ?? []).flatMap((breakpoint) => breakpoint.lines),
        ].flat();
        expect(
          descriptors.map((descriptor) => Object.keys(descriptor)),
          name,
        ).toEqual(written.map((descriptor: WidgetDescriptor) => Object.keys(descriptor)));
        expect(Object.isFrozen(builtin), name).toBe(true);
        expect(Object.isFrozen(builtin.layout?.lines?.[0]?.[0]), name).toBe(true);
      }
    });

    test("cannot corrupt built-ins or later provider defaults through returned data", async () => {
      const defaultLayout = resolved(findPreset("default")).fragment;
      const firstWidget = defaultLayout.layout?.lines?.[0]?.[0];
      expect(firstWidget?.type).toBe("model");
      try {
        if (firstWidget) {
          firstWidget.type = "corrupted";
        }
      } catch {
        // A frozen fragment refuses the write; either way the next lookup must be unchanged.
      }

      expect(resolved(findPreset("default")).fragment.layout?.lines?.[0]?.[0]?.type).toBe("model");
      const config = (
        await new ConfigEngine(new MockPlatformRuntime(), { mutation_test: "default" }).resolve(
          "mutation_test",
        )
      ).config;
      expect(config.lines[0]?.[0]?.type).toBe("model");
      expect(Object.isFrozen(config.lines[0]?.[0])).toBe(true);
    });

    test("handles case-insensitivity and hyphen/underscore normalization", () => {
      expect(findPreset("CyberPunk")).toEqual(findPreset("cyberpunk"));
      expect(findPreset("POWER-LINE")).toEqual(findPreset("powerline"));
    });

    test("returns a typed not-found failure for unknown names", () => {
      const result = findPreset("non-existent-preset-999");
      expect(result.status).toBe("failed");
      expect(result.diagnostics[0]).toMatchObject({
        code: "preset.not_found",
        severity: "error",
        source: "non-existent-preset-999",
        path: "$",
      });
    });

    test.each(["constructor", "__proto__"])(
      "treats prototype-shaped preset name '%s' as a plain unknown preset",
      (presetName) => {
        const result = findPreset(presetName);

        expect(result.status).toBe("failed");
        expect(result.diagnostics[0]).toEqual({
          code: "preset.not_found",
          severity: "error",
          source: presetName,
          path: "$",
          message: `Unknown preset '${presetName}'.`,
        });
      },
    );
  });

  describe("Declarative TOML & JSON User Presets", () => {
    test("loads complete responsive layouts from a custom TOML preset", () => {
      const result = parsePresetContent(
        [
          "[layout]",
          'lines = [["model"]]',
          "[[layout.breakpoints]]",
          "min_width = 140",
          'lines = [["model", "cwd"]]',
        ].join("\n"),
        "/responsive.toml",
      );
      const preset = resolved(result).fragment;

      expect(preset.layout?.breakpoints?.[0]?.min_width).toBe(140);
      expect(preset.layout?.breakpoints?.[0]?.lines[0]?.map((widget) => widget.type)).toEqual([
        "model",
        "cwd",
      ]);
    });

    test("loads and normalizes a valid flat custom TOML preset", () => {
      const runtime = new MockPlatformRuntime();
      const presetPath = "/home/mockuser/.config/agent-statusbar/presets/custom-flat.toml";
      runtime.writeFileSync(
        presetPath,
        toToml({ separator: " :: ", layout: { lines: [["model", "cwd"]] } }),
      );

      const preset = resolved(loadPresetFromFile(presetPath, runtime)).fragment;
      expect(preset.separator).toBe(" :: ");
      expect(preset.layout?.lines).toEqual([[{ type: "model" }, { type: "cwd" }]]);
    });

    test("discovers user presets from ~/.config/agent-statusbar/presets/", () => {
      const runtime = new MockPlatformRuntime();
      const presetsDir = path.join(runtime.homedir(), ".config", "agent-statusbar", "presets");
      runtime.mkdirSync(presetsDir, { recursive: true });
      runtime.writeFileSync(
        path.join(presetsDir, "my-neon.toml"),
        `separator = " ~ "\n[layout]\nlines = [ ["model", "git"] ]`,
      );

      expect(resolved(findPreset("my-neon", runtime)).fragment.separator).toBe(" ~ ");
    });

    test("ignores a relative XDG_CONFIG_HOME and keeps the ~/.config preset directory", () => {
      const runtime = new MockPlatformRuntime({ env: { XDG_CONFIG_HOME: "rel" } });
      expect(presetSearchPaths(runtime)).toEqual(["/mock/home/.config/agent-statusbar/presets"]);
    });

    test("with no home directory and no preset or XDG directory, nothing is searched", () => {
      const runtime = new MockPlatformRuntime();
      runtime.homedir = () => "";
      expect(presetSearchPaths(runtime)).toEqual([]);
    });

    test("skips a configured preset directory that does not exist, and lists the next one", () => {
      // The name differs in case and separator from the file, so only the directory listing finds it.
      const runtime = new MockPlatformRuntime();
      runtime.setEnv("AGENT_STATUSBAR_PRESETS_DIR", "/missing-presets");
      runtime.setEnv("XDG_CONFIG_HOME", "/xdg");
      runtime.writeFileSync(
        "/xdg/agent-statusbar/presets/My_Neon.toml",
        `separator = " ~ "\n[layout]\nlines = [ ["model", "git"] ]`,
      );

      const preset = resolved(findPreset("my-neon", runtime));
      expect(preset.source).toBe("/xdg/agent-statusbar/presets/My_Neon.toml");
    });

    describe("lists exactly the custom presets a name can select", () => {
      const presetsDir = "/presets";
      const content = `separator = " SHOUT "\n[layout]\nlines = [["model"], ["git"]]`;

      function runtimeWith(...files: Array<string>): MockPlatformRuntime {
        const runtime = new MockPlatformRuntime();
        runtime.setEnv("AGENT_STATUSBAR_PRESETS_DIR", presetsDir);
        for (const file of files) {
          runtime.writeFileSync(`${presetsDir}/${file}`, content);
        }
        return runtime;
      }

      test("a file whose extension is not lower-case .toml is neither listed nor selectable", () => {
        const runtime = runtimeWith("Shout.TOML");

        expect(listPresets(runtime)).toEqual([
          "default",
          "minimal",
          "powerline",
          "dense",
          "cyberpunk",
        ]);
        expect(findPreset("shout", runtime)).toMatchObject({
          status: "failed",
          diagnostics: [{ code: "preset.not_found", source: "shout" }],
        });
      });

      test.each([
        { filesystem: "a case-sensitive filesystem", make: () => new MockPlatformRuntime() },
        { filesystem: "a case-insensitive filesystem", make: () => new CaseInsensitiveRuntime() },
      ])(
        "on $filesystem, a stem that is blank or padded with whitespace is neither listed nor selected by any name",
        ({ make }) => {
          const runtime = make();
          runtime.setEnv("AGENT_STATUSBAR_PRESETS_DIR", presetsDir);
          for (const file of [" a.toml", "b .toml", " .toml", ".toml"]) {
            runtime.writeFileSync(`${presetsDir}/${file}`, content);
          }

          expect(listPresets(runtime)).toEqual(Object.keys(BUILTIN_PRESETS));
          for (const name of ["a", " a", "A", "b", "b ", "-", "_", "__"]) {
            expect([name, findPreset(name, runtime)]).toMatchObject([
              name,
              { status: "failed", diagnostics: [{ code: "preset.not_found" }] },
            ]);
          }
        },
      );

      /** What a world hands back, on whichever filesystem it sets up. */
      interface PresetWorld {
        readonly runtime: MockPlatformRuntime | TempRootRuntime;
        readonly cleanUp: () => void;
      }
      const worlds = [
        { filesystem: "a case-sensitive filesystem", make: () => new MockPlatformRuntime() },
        { filesystem: "a case-insensitive filesystem", make: () => new CaseInsensitiveRuntime() },
      ]
        .map(({ filesystem, make }) => ({
          filesystem,
          setUp: (...files: Array<string>): PresetWorld => {
            const runtime = make();
            runtime.setEnv("AGENT_STATUSBAR_PRESETS_DIR", presetsDir);
            runtime.setEnv("XDG_CONFIG_HOME", "/xdg");
            for (const file of files) {
              runtime.writeFileSync(`/${underRoot(file)}`, content);
            }
            return { runtime, cleanUp: () => {} };
          },
        }))
        .concat({
          filesystem: "the real filesystem",
          setUp: (...files: Array<string>) => {
            const runtime = new TempRootRuntime({
              AGENT_STATUSBAR_PRESETS_DIR: "presets",
              XDG_CONFIG_HOME: "xdg",
            });
            for (const file of files) {
              runtime.put(underRoot(file), content);
            }
            return { runtime, cleanUp: () => runtime.remove() };
          },
        });

      test.each(worlds)(
        "on $filesystem, no name selects a file whose stem ends in .toml in any case, an alias included, and no listing offers one",
        ({ setUp }) => {
          const { runtime, cleanUp } = setUp("a.toml.toml", "b.TOML.toml");
          try {
            // Lookup first, so a selected alias fails here rather than on the listing below.
            for (const name of [
              "a.toml-",
              "a.to_ml",
              "A.TOML_",
              "b.TOML_",
              "b.toml-",
              "a.toml",
              "b.TOML",
            ]) {
              expect([name, findPreset(name, runtime)]).toMatchObject([
                name,
                { status: "failed", diagnostics: [{ code: "preset.not_found" }] },
              ]);
            }
            expect(listPresets(runtime)).toEqual(Object.keys(BUILTIN_PRESETS));
          } finally {
            cleanUp();
          }
        },
      );

      test.each(worlds)(
        "on $filesystem, every offered custom name selects the file it was offered for",
        ({ setUp }) => {
          const { runtime, cleanUp } = setUp(
            "Neon.toml",
            "neon_two.toml",
            // A stem is offered as stored, and selects its own file even when another directory
            // stores the same name in the other Unicode form.
            "caf\u00e9.toml",
            "xdg/agent-statusbar/presets/cafe\u0301.toml",
            "a.toml.toml",
            "b.TOML.toml",
            " a.toml",
            "b .toml",
          );
          try {
            const builtins = new Set(Object.keys(BUILTIN_PRESETS));
            const offered = listPresets(runtime).filter((name) => !builtins.has(name));
            expect(offered.toSorted()).toEqual(
              ["Neon", "neon_two", "caf\u00e9", "cafe\u0301"].toSorted(),
            );
            for (const name of offered) {
              expect(path.basename(resolved(findPreset(name, runtime)).source, ".toml")).toBe(name);
            }
          } finally {
            cleanUp();
          }
        },
      );

      // `café` with its `é` precomposed (NFC) and decomposed (NFD), as macOS tools often store it.
      const cafeNfc = "caf\u00e9";
      const cafeNfd = "cafe\u0301";

      test.each(worlds)(
        "on $filesystem, a file named in NFD is selected by its name in NFC and in NFD, and one named in NFC by both too",
        ({ setUp }) => {
          const { runtime, cleanUp } = setUp(`${cafeNfd}.toml`, "na\u00efve.toml");
          try {
            for (const name of [cafeNfc, cafeNfd, "CAF\u00c9"]) {
              expect([name, path.basename(resolved(findPreset(name, runtime)).source)]).toEqual([
                name,
                `${cafeNfd}.toml`,
              ]);
            }
            for (const name of ["na\u00efve", "nai\u0308ve"]) {
              expect([name, path.basename(resolved(findPreset(name, runtime)).source)]).toEqual([
                name,
                "na\u00efve.toml",
              ]);
            }
          } finally {
            cleanUp();
          }
        },
      );

      test.each(worlds)(
        "on $filesystem, a file named in NFD is the exact match for its NFC name, and wins over an alias listed before it",
        ({ setUp }) => {
          // `ca_fé` sorts before `café` and normalizes to the same alias, so only the exact pass
          // chooses the NFD file.
          const { runtime, cleanUp } = setUp("ca_f\u00e9.toml", `${cafeNfd}.toml`);
          try {
            expect(path.basename(resolved(findPreset(cafeNfc, runtime)).source)).toBe(
              `${cafeNfd}.toml`,
            );
            expect(path.basename(resolved(findPreset("Ca-F\u00e9", runtime)).source)).toBe(
              "ca_f\u00e9.toml",
            );
          } finally {
            cleanUp();
          }
        },
      );

      /** What an entry world hands back, on whichever filesystem it sets up. */
      interface EntryWorld {
        readonly runtime: MockPlatformRuntime | TempRootRuntime;
        readonly file: (at: string) => void;
        readonly directory: (at: string) => void;
        readonly link: (target: string, at: string) => void;
        readonly cleanUp: () => void;
      }
      /**
       * The worlds above, able to hold a directory and a link as well as a file. Every path is
       * written from the root, as `/presets/...` and `/xdg/...`, in the mocks and under the
       * temporary root.
       */
      const entryWorlds = [
        { filesystem: "a case-sensitive filesystem", make: () => new MockPlatformRuntime() },
        { filesystem: "a case-insensitive filesystem", make: () => new CaseInsensitiveRuntime() },
      ]
        .map(({ filesystem, make }) => ({
          filesystem,
          setUp: (): EntryWorld => {
            const runtime = make();
            runtime.setEnv("AGENT_STATUSBAR_PRESETS_DIR", presetsDir);
            runtime.setEnv("XDG_CONFIG_HOME", "/xdg");
            return {
              runtime,
              file: (at: string) => runtime.writeFileSync(at, content),
              directory: (at: string) => runtime.mkdirSync(at, { recursive: true }),
              link: (target: string, at: string) => runtime.symlinkSync(target, at),
              cleanUp: () => {},
            };
          },
        }))
        .concat({
          filesystem: "the real filesystem",
          setUp: () => {
            const runtime = new TempRootRuntime({
              AGENT_STATUSBAR_PRESETS_DIR: "presets",
              XDG_CONFIG_HOME: "xdg",
            });
            const under = (at: string) => path.join(runtime.root, at);
            return {
              runtime,
              file: (at: string) => runtime.put(at, content),
              directory: (at: string) => fs.mkdirSync(under(at), { recursive: true }),
              link: (target: string, at: string) => {
                fs.mkdirSync(path.dirname(under(at)), { recursive: true });
                fs.symlinkSync(under(target), under(at));
              },
              cleanUp: () => runtime.remove(),
            };
          },
        });

      test.each(entryWorlds)(
        "on $filesystem, a directory named <name>.toml, or a link to one, hands the lookup on and is not listed",
        ({ setUp }) => {
          const { runtime, file, directory, link, cleanUp } = setUp();
          try {
            // Exact pass: the directory comes first, the file in a later search directory.
            directory("/presets/foo.toml");
            file("/xdg/agent-statusbar/presets/foo.toml");
            // Alias pass: the directory sorts before the file it shares an alias with, in the same
            // search directory, and an earlier one holds a directory under the alias too.
            directory("/presets/b_ar.toml");
            file("/presets/Bar.toml");
            // A link to a directory is skipped by both passes; a link to a file still counts.
            directory("/elsewhere/dir.toml");
            file("/elsewhere/real.toml");
            link("/elsewhere/dir.toml", "/presets/linked.toml");
            file("/xdg/agent-statusbar/presets/linked.toml");
            link("/elsewhere/dir.toml", "/presets/Lone_Link.toml");
            link("/elsewhere/real.toml", "/presets/kept.toml");
            // Only a directory, so no name selects anything.
            directory("/presets/only.toml");
            directory("/xdg/agent-statusbar/presets/O-nly.toml");

            expect(presetAt("foo", runtime)).toBe("/xdg/agent-statusbar/presets/foo.toml");
            expect(presetAt("bar", runtime)).toBe("/presets/Bar.toml");
            expect(presetAt("linked", runtime)).toBe("/xdg/agent-statusbar/presets/linked.toml");
            expect(presetAt("kept", runtime)).toBe("/presets/kept.toml");
            for (const name of ["only", "o-nly", "lone_link", "Lone_Link", "b_ar"]) {
              expect([name, presetAt(name, runtime)]).toEqual([
                name,
                name === "b_ar" ? "/presets/Bar.toml" : "preset.not_found",
              ]);
            }

            const builtins = new Set(Object.keys(BUILTIN_PRESETS));
            const offered = listPresets(runtime).filter((name) => !builtins.has(name));
            expect(offered.toSorted()).toEqual(["Bar", "foo", "kept", "linked"].toSorted());
            for (const name of offered) {
              expect(path.basename(presetAt(name, runtime), ".toml")).toBe(name);
            }
          } finally {
            cleanUp();
          }
        },
      );

      test.each(entryWorlds)(
        "on $filesystem, a name holding a path separator selects no file in a search directory",
        ({ setUp }) => {
          const { runtime, file, cleanUp } = setUp();
          const dir = runtime.env("AGENT_STATUSBAR_PRESETS_DIR") ?? "";
          const toRoot = (at: string) => ("root" in runtime ? path.join(runtime.root, at) : at);
          try {
            file("/presets/sub/foo.toml");
            file("/presets/foo.toml");

            const names = ["sub/foo", "../presets/foo", "foo"];
            expect(names.map((name) => [name, selectNamedFile(name, [dir], runtime)])).toEqual([
              ["sub/foo", null],
              ["../presets/foo", null],
              ["foo", toRoot("/presets/foo.toml")],
            ]);
            // `findPreset` reads a value holding a separator as a direct path from the working
            // directory before any search, so it never asks `selectNamedFile` about one.
            expect(presetAt("sub/foo", runtime)).toBe("preset.not_found");
            expect(presetAt("foo", runtime)).toBe("/presets/foo.toml");
          } finally {
            cleanUp();
          }
        },
      );

      function caseInsensitiveRuntimeWith(...files: Array<string>): CaseInsensitiveRuntime {
        const runtime = new CaseInsensitiveRuntime();
        runtime.setEnv("AGENT_STATUSBAR_PRESETS_DIR", presetsDir);
        for (const file of files) {
          runtime.writeFileSync(`${presetsDir}/${file}`, content);
        }
        return runtime;
      }

      describe("on a filesystem that ignores case", () => {
        test("a name does not select a file whose on-disk extension is not lower-case .toml", () => {
          const runtime = caseInsensitiveRuntimeWith("Shout.TOML");
          // The runtime does ignore case: the exact-name path finds the file.
          expect(runtime.statSync(`${presetsDir}/shout.toml`)).not.toBeNull();

          expect(findPreset("shout", runtime)).toMatchObject({
            status: "failed",
            diagnostics: [{ code: "preset.not_found", source: "shout" }],
          });
        });

        test("a name does not select a wrongly-cased link, even one to a file named exactly <name>.toml", () => {
          const runtime = caseInsensitiveRuntimeWith();
          runtime.writeFileSync("/elsewhere/shout.toml", content);
          runtime.symlinkSync("/elsewhere/shout.toml", `${presetsDir}/Shout.TOML`);

          expect(listPresets(runtime)).not.toContain("shout");
          expect(findPreset("shout", runtime)).toMatchObject({
            status: "failed",
            diagnostics: [{ code: "preset.not_found", source: "shout" }],
          });
        });

        test("a name still selects its exact-case file, and a name differing in case finds it by the scan", () => {
          const runtime = caseInsensitiveRuntimeWith("shout.toml");

          expect(resolved(findPreset("shout", runtime)).source).toBe(`${presetsDir}/shout.toml`);
          expect(resolved(findPreset("SHOUT", runtime)).source).toBe(`${presetsDir}/shout.toml`);
        });

        test("a name in another Unicode form selects a link stored in neither NFC nor NFD over an alias listed before it", () => {
          // `résumé` with its first `é` decomposed and its second precomposed: the filesystem finds
          // it by any form, but no spelling the lookup tries is the name it is listed under.
          const stored = "re\u0301sum\u00e9";
          const runtime = caseInsensitiveRuntimeWith("r_\u00e9sum\u00e9.toml");
          runtime.writeFileSync("/elsewhere/resume.toml", content);
          runtime.symlinkSync("/elsewhere/resume.toml", `${presetsDir}/${stored}.toml`);

          for (const name of ["r\u00e9sum\u00e9", "re\u0301sume\u0301", stored]) {
            expect([name, resolved(findPreset(name, runtime)).source]).toEqual([
              name,
              `${presetsDir}/${stored}.toml`,
            ]);
          }
        });
      });

      test("an exact-case file is selected through a symlinked preset directory", () => {
        // A real directory, because the mock's stat and read follow no link in the middle of a path.
        // The preset directory is reached through a link, as macOS reaches /tmp through /private/tmp.
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-presets-"));
        const linked = path.join(root, "linked");
        fs.mkdirSync(path.join(root, "real"));
        fs.writeFileSync(path.join(root, "real", "shout.toml"), content);
        fs.symlinkSync(path.join(root, "real"), linked);
        class PresetsDirRuntime extends BunRuntimeAdapter {
          override env(name: string): string | undefined {
            if (name === "AGENT_STATUSBAR_PRESETS_DIR") {
              return linked;
            }
            if (name === "XDG_CONFIG_HOME") {
              return undefined;
            }
            return super.env(name);
          }
          override homedir(): string {
            return path.join(root, "home");
          }
        }
        try {
          const preset = resolved(findPreset("shout", new PresetsDirRuntime()));
          expect(preset.source).toBe(path.join(linked, "shout.toml"));
          expect(preset.fragment.separator).toBe(" SHOUT ");
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      });

      test("a preset file that is a symlink to a differently named file is selected by its own name", () => {
        const runtime = runtimeWith();
        runtime.writeFileSync("/elsewhere/other.toml", content);
        runtime.symlinkSync("/elsewhere/other.toml", `${presetsDir}/shout.toml`);

        expect(resolved(findPreset("shout", runtime)).fragment.separator).toBe(" SHOUT ");
        expect(listPresets(runtime)).toContain("shout");
      });

      test("a name in either Unicode form selects the link stored in that form, when a filesystem that minds the form holds both", () => {
        const runtime = runtimeWith();
        runtime.writeFileSync("/elsewhere/precomposed.toml", content);
        runtime.writeFileSync("/elsewhere/decomposed.toml", content);
        runtime.symlinkSync("/elsewhere/precomposed.toml", `${presetsDir}/caf\u00e9.toml`);
        runtime.symlinkSync("/elsewhere/decomposed.toml", `${presetsDir}/cafe\u0301.toml`);

        expect(resolved(findPreset("caf\u00e9", runtime)).source).toBe(
          `${presetsDir}/caf\u00e9.toml`,
        );
        expect(resolved(findPreset("cafe\u0301", runtime)).source).toBe(
          `${presetsDir}/cafe\u0301.toml`,
        );
      });

      test("a file whose stem normalizes to a built-in is not listed, and its name selects the built-in", () => {
        const runtime = runtimeWith("Power_Line.toml");

        expect(listPresets(runtime)).toEqual([
          "default",
          "minimal",
          "powerline",
          "dense",
          "cyberpunk",
        ]);
        expect(resolved(findPreset("Power_Line", runtime)).source).toBe("<builtin:powerline>");
      });

      test("a text file, an editor backup and a subdirectory beside a preset are neither listed nor selectable", () => {
        const runtime = runtimeWith("neon.toml", "notes.txt", "neon.toml~");
        runtime.mkdirSync(`${presetsDir}/archive`);

        expect(listPresets(runtime)).toEqual([
          "default",
          "minimal",
          "powerline",
          "dense",
          "cyberpunk",
          "neon",
        ]);
        expect(resolved(findPreset("neon", runtime)).source).toBe(`${presetsDir}/neon.toml`);
        for (const name of ["notes", "neon.toml~", "archive"]) {
          expect(findPreset(name, runtime), name).toMatchObject({
            status: "failed",
            diagnostics: [{ code: "preset.not_found", source: name }],
          });
        }
      });
    });

    test("a relative preset path is relative to runtime.cwd(), never the host's directory", () => {
      // The mock filesystem holds a different preset at the host's directory, so only a lookup
      // that resolves against the injected runtime's cwd reads the one asserted on.
      const runtime = new MockPlatformRuntime({ cwd: "/workspace" });
      expect(runtime.cwd()).not.toBe(process.cwd());
      runtime.writeFileSync(
        "/workspace/presets/mine.toml",
        `separator = " ~ "\n[layout]\nlines = [["model"]]`,
      );
      runtime.writeFileSync(
        path.join(process.cwd(), "presets/mine.toml"),
        `separator = " ! "\n[layout]\nlines = [["model"]]`,
      );

      const preset = resolved(findPreset("presets/mine.toml", runtime));
      expect(preset.fragment.separator).toBe(" ~ ");
      expect(preset.source).toBe("/workspace/presets/mine.toml");
    });

    test("surfaces a broken preset's failure through name resolution", () => {
      const runtime = new MockPlatformRuntime();
      const presetsDir = "/presets";
      runtime.setEnv("AGENT_STATUSBAR_PRESETS_DIR", presetsDir);
      runtime.writeFileSync(path.join(presetsDir, "broken.toml"), "[layout]\nlines = [42]");

      const result = findPreset("broken", runtime);
      expect(result.status).toBe("failed");
      expect(result.source).toBe(path.join(presetsDir, "broken.toml"));
      expect(result.diagnostics[0]?.code).toBe("presentation.lines.row.type");
    });

    test("a directory with no match hands the lookup on to the next one, where the preset is", () => {
      const runtime = new MockPlatformRuntime({
        env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets", XDG_CONFIG_HOME: "/xdg" },
      });
      runtime.writeFileSync(
        "/presets/other.toml",
        `separator = " OTHER "\n[layout]\nlines = [["model"]]`,
      );
      runtime.writeFileSync(
        "/xdg/agent-statusbar/presets/Mine.toml",
        `separator = " MINE "\n[layout]\nlines = [["model"]]`,
      );

      const preset = resolved(findPreset("mine", runtime));
      expect(preset.source).toBe("/xdg/agent-statusbar/presets/Mine.toml");
      expect(preset.fragment.separator).toBe(" MINE ");
    });

    test("an exact <name>.toml in a later directory wins over a normalized match in an earlier one", () => {
      const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets" } });
      const homePresets = path.join(runtime.homedir(), ".config", "agent-statusbar", "presets");
      runtime.writeFileSync(
        "/presets/a-b.toml",
        `separator = " ENV "\n[layout]\nlines = [["model"]]`,
      );
      runtime.writeFileSync(
        path.join(homePresets, "a_b.toml"),
        `separator = " HOME "\n[layout]\nlines = [["model"], ["git"]]`,
      );

      const underscore = resolved(findPreset("a_b", runtime));
      expect(underscore.source).toBe(path.join(homePresets, "a_b.toml"));
      expect(underscore.fragment.separator).toBe(" HOME ");
      expect(underscore.fragment.layout?.lines).toHaveLength(2);

      const hyphen = resolved(findPreset("a-b", runtime));
      expect(hyphen.source).toBe("/presets/a-b.toml");
      expect(hyphen.fragment.separator).toBe(" ENV ");
      expect(hyphen.fragment.layout?.lines).toHaveLength(1);
    });

    test("an exact <name>.toml that is a link in a later directory wins over a normalized match in an earlier one", () => {
      const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets" } });
      const homePresets = path.join(runtime.homedir(), ".config", "agent-statusbar", "presets");
      runtime.writeFileSync(
        "/presets/a-b.toml",
        `separator = " ENV "\n[layout]\nlines = [["model"]]`,
      );
      // The target's name differs from the link's, so only the link's own name can make it exact.
      runtime.writeFileSync(
        "/elsewhere/shared.toml",
        `separator = " HOME "\n[layout]\nlines = [["model"], ["git"]]`,
      );
      runtime.symlinkSync("/elsewhere/shared.toml", path.join(homePresets, "a_b.toml"));

      expect(listPresets(runtime)).toContain("a_b");
      const underscore = resolved(findPreset("a_b", runtime));
      expect(underscore.source).toBe(path.join(homePresets, "a_b.toml"));
      expect(underscore.fragment.separator).toBe(" HOME ");

      const hyphen = resolved(findPreset("a-b", runtime));
      expect(hyphen.source).toBe("/presets/a-b.toml");
    });

    test("with no exact file anywhere, the earlier directory's normalized match wins", () => {
      const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets" } });
      const homePresets = path.join(runtime.homedir(), ".config", "agent-statusbar", "presets");
      runtime.writeFileSync(
        "/presets/my-neon.toml",
        `separator = " ENV "\n[layout]\nlines = [["model"]]`,
      );
      runtime.writeFileSync(
        path.join(homePresets, "my_neon.toml"),
        `separator = " HOME "\n[layout]\nlines = [["model"]]`,
      );

      const preset = resolved(findPreset("myneon", runtime));
      expect(preset.source).toBe("/presets/my-neon.toml");
      expect(preset.fragment.separator).toBe(" ENV ");
    });

    test("an exact <name>.toml wins over other files whose names normalize to the same name", () => {
      const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets" } });
      for (const stem of ["MY_NEON", "MyNeon", "myneon", "my-neon"]) {
        runtime.writeFileSync(
          `/presets/${stem}.toml`,
          `separator = " ${stem} "\n[layout]\nlines = [["model"]]`,
        );
      }

      const preset = resolved(findPreset("my-neon", runtime));
      expect(preset.source).toBe("/presets/my-neon.toml");
      expect(preset.fragment.separator).toBe(" my-neon ");
    });

    test.skipIf(process.getuid?.() === 0)(
      "an exact <name>.toml resolves in a directory that cannot be listed",
      () => {
        // Mode 0o311 lets the exact path be stat'ed and read but not the directory be listed, so
        // only the exact-file probe can find it. A real directory, because the mock has no modes.
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-presets-"));
        const file = path.join(dir, "locked.toml");
        fs.writeFileSync(file, `separator = " LOCKED "\n[layout]\nlines = [["model"]]`);
        class PresetsDirRuntime extends BunRuntimeAdapter {
          override env(name: string): string | undefined {
            if (name === "AGENT_STATUSBAR_PRESETS_DIR") {
              return dir;
            }
            if (name === "XDG_CONFIG_HOME") {
              return undefined;
            }
            return super.env(name);
          }
          override homedir(): string {
            return path.join(dir, "home");
          }
        }
        const runtime = new PresetsDirRuntime();
        fs.chmodSync(dir, 0o311);
        try {
          expect(runtime.readdirSync(dir)).toEqual([]);
          const preset = resolved(findPreset("locked", runtime));
          expect(preset.source).toBe(file);
          expect(preset.fragment.separator).toBe(" LOCKED ");
        } finally {
          fs.chmodSync(dir, 0o700);
          fs.rmSync(dir, { recursive: true, force: true });
        }
      },
    );

    test("with no exact file, the chosen match does not depend on the order the directory lists", () => {
      class ReversedListingRuntime extends MockPlatformRuntime {
        override readdirSync(dirPath: string): Array<string> {
          return super.readdirSync(dirPath).toReversed();
        }
      }
      const listed = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets" } });
      const reversed = new ReversedListingRuntime({
        env: { AGENT_STATUSBAR_PRESETS_DIR: "/presets" },
      });
      const stems = ["myneon", "MY_NEON", "MyNeon", "my-neon"];
      for (const runtime of [listed, reversed]) {
        for (const stem of stems) {
          runtime.writeFileSync(
            `/presets/${stem}.toml`,
            `separator = " ${stem} "\n[layout]\nlines = [["model"]]`,
          );
        }
      }
      expect(reversed.readdirSync("/presets")).toEqual(listed.readdirSync("/presets").toReversed());

      const chosen = resolved(findPreset("My_Neon", listed));
      expect(stems.map((stem) => `/presets/${stem}.toml`)).toContain(chosen.source);
      expect(resolved(findPreset("My_Neon", reversed))).toEqual(chosen);
    });

    test("keeps nonfatal colour and command warnings usable", () => {
      const result = parsePresetContent(
        toToml({
          layout: { lines: [[{ type: "model", fg: "not-a-colour" }, { type: "command" }]] },
        }),
        "/warning.toml",
      );

      expect(result.status).toBe("resolved");
      expect(result.diagnostics).toHaveLength(2);
      expect(result.diagnostics.every((entry) => entry.severity === "warning")).toBe(true);
    });
  });

  describe("Strict validation diagnostics", () => {
    test("a finding in a preset file is the finding the same mistake gets in config.toml", async () => {
      // One document grammar: the same content draws the same code at the same path, whether it
      // is written in `config.toml` or in a preset file. Only the source differs.
      const raw = {
        theme: { icons: "wingdings" },
        layout: { lines: [[{ type: "model", flex: "yes", bg: "missing-colour" }]] },
        widgets: { cwd: { depth: "two" } },
        agents: { claude: { layout: { lines: [["modle"]] } } },
      };
      const config = await new ConfigEngine(new MockPlatformRuntime()).validate(
        tomlSource(raw, "/config.toml"),
      );
      const preset = parsePresetContent(toToml(raw), "/preset.toml");

      expect(config.diagnostics.length).toBeGreaterThan(0);
      expect(preset.diagnostics.map(({ source: _source, ...entry }) => entry)).toEqual(
        config.diagnostics.map(({ source: _source, scope: _scope, ...entry }) => entry),
      );
    });

    test.each([
      [
        "non-row entry",
        { layout: { lines: [42] } },
        "presentation.lines.row.type",
        "$.layout.lines[0]",
      ],
      ["zero rows", { layout: { lines: [] } }, "presentation.lines.empty", "$.layout.lines"],
      [
        "empty row",
        { layout: { lines: [[]] } },
        "presentation.lines.row.empty",
        "$.layout.lines[0]",
      ],
      [
        "primitive widget",
        { layout: { lines: [[42]] } },
        "presentation.widget.type",
        "$.layout.lines[0][0]",
      ],
      [
        "missing widget type",
        { layout: { lines: [[{}]] } },
        "presentation.widget.type",
        "$.layout.lines[0][0].type",
      ],
      [
        "non-string widget type",
        { layout: { lines: [[{ type: 42 }]] } },
        "presentation.widget.value.type",
        "$.layout.lines[0][0].type",
      ],
      [
        "unknown widget",
        { layout: { lines: [[{ type: "not_a_widget" }]] } },
        "presentation.widget.unknown",
        "$.layout.lines[0][0].type",
      ],
      [
        "unknown agent-scope widget option",
        { agents: { claude: { widgets: { cwd: { depth: "two" } } } } },
        "presentation.widget.value.type",
        "$.agents.claude.widgets.cwd.depth",
      ],
      [
        "unknown root key",
        { mystery: true, layout: { lines: [["model"]] } },
        "config.key.unknown",
        "$.mystery",
      ],
      // Root-level rows and a `name` get exactly the codes config.toml gives them.
      ["root-level lines", { lines: [["model"]] }, "config.key.unknown", "$.lines"],
      [
        "root-level breakpoints",
        { breakpoints: [{ min_width: 80, lines: [["model"]] }] },
        "config.key.unknown",
        "$.breakpoints",
      ],
      ["a name", { name: "mine", separator: " " }, "config.key.unknown", "$.name"],
      [
        "breakpoint without base lines",
        { layout: { breakpoints: [{ min_width: 140, lines: [["model"]] }] } },
        "presentation.breakpoints.base_required",
        "$.layout.breakpoints",
      ],
      ["wrong separator type", { separator: 42 }, "presentation.value.type", "$.separator"],
      ["wrong theme type", { theme: [] }, "presentation.value.type", "$.theme"],
      ["wrong powerline type", { powerline: true }, "presentation.value.type", "$.powerline"],
      ["wrong layout type", { layout: [] }, "config.layout.type", "$.layout"],
      [
        "malformed descriptor",
        { layout: { lines: [[{ type: "model", flex: "yes" }]] } },
        "presentation.widget.value.type",
        "$.layout.lines[0][0].flex",
      ],
    ] as const)("rejects %s", (_label, raw, code, diagnosticPath) => {
      const result = parsePresetContent(toToml(raw), "/broken.toml");
      expect(result.status).toBe("failed");
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          code,
          severity: "error",
          source: "/broken.toml",
          path: diagnosticPath,
        }),
      );
    });

    test("rejects a root-level task row with the scope finding alone", () => {
      const result = parsePresetContent(
        toToml({ agent_panel: { line: ["status"] } }),
        "/broken.toml",
      );
      expect(result.status).toBe("failed");
      expect(result.diagnostics).toEqual([
        {
          code: "config.subagent.scope",
          severity: "error",
          source: "/broken.toml",
          path: "$.agent_panel",
          message: "'agent_panel' is supported only under agents.claude.",
        },
      ]);
    });

    // A powerline key's own guards, each the document's one finding. Without the
    // unknown-key guard an unknown key would reach `spec.kind` on `undefined` and throw; a type or
    // enum check made a no-op would leave the document clean.
    test.each([
      [
        "an unknown powerline key",
        { colour: true },
        "presentation.powerline.key.unknown",
        "$.powerline.colour",
        "Unknown powerline key 'colour'.",
      ],
      [
        "a powerline boolean of the wrong type",
        { enabled: "yes" },
        "presentation.value.type",
        "$.powerline.enabled",
        "'powerline.enabled' must be a boolean.",
      ],
      [
        "a powerline enum outside its members",
        { style: "wedge" },
        "presentation.value.enum",
        "$.powerline.style",
        "'powerline.style' must be 'slant', 'round', or 'rect'.",
      ],
    ] as const)("rejects %s as its one finding", (_label, powerline, code, path, message) => {
      const result = parsePresetContent(toToml({ powerline }), "/broken.toml");
      expect(result.status).toBe("failed");
      expect(result.diagnostics).toEqual([
        { code, severity: "error", source: "/broken.toml", path, message },
      ]);
    });

    test("the [[lines]] widgets row form is an unknown key, as it is in config.toml", () => {
      const result = parsePresetContent('[[lines]]\nwidgets = ["model", "cwd"]\n', "/rows.toml");
      expect(result.status).toBe("failed");
      expect(result.diagnostics).toEqual([
        expect.objectContaining({ code: "config.key.unknown", path: "$.lines" }),
      ]);
    });

    test.each([
      ["global", { layout: { preset: "minimal" } }, "$.layout.preset"],
      [
        "agent",
        { agents: { claude: { layout: { preset: "minimal" } } } },
        "$.agents.claude.layout.preset",
      ],
    ] as const)("a preset cannot select a preset at %s scope", (_scope, raw, diagnosticPath) => {
      const result = parsePresetContent(toToml(raw), "/nested.toml");
      expect(result.status).toBe("failed");
      expect(result.diagnostics).toEqual([
        {
          code: "config.preset.nested",
          severity: "error",
          source: "/nested.toml",
          path: diagnosticPath,
          message:
            "A preset cannot select another preset: 'layout.preset' is not allowed in a preset file.",
        },
      ]);
    });

    test("a preset that is not TOML is an error naming its path and the parser's reason", () => {
      const result = parsePresetContent("{ broken", "/broken.toml");
      expect(result.status).toBe("failed");
      expect(result.source).toBe("/broken.toml");
      expect(result.diagnostics).toEqual([
        {
          code: "preset.parse",
          severity: "error",
          source: "/broken.toml",
          path: "$",
          message: `Unable to parse preset at /broken.toml as TOML: ${tomlParseError("{ broken")}`,
        },
      ]);
    });

    test.each([
      ["empty", ""],
      ["whitespace-only", " \n\t\n"],
    ])("%s preset content is an error at the preset's path", (_label, content) => {
      const result = parsePresetContent(content, "/empty.toml");
      expect(result.status).toBe("failed");
      expect(result.source).toBe("/empty.toml");
      expect(result.diagnostics).toEqual([
        {
          code: "preset.parse",
          severity: "error",
          source: "/empty.toml",
          path: "$",
          message: "Preset content must not be empty.",
        },
      ]);
    });

    test("keeps parse and root-type failures distinct", () => {
      const parseFailure = parsePresetContent("{ broken", "/broken.toml");
      expect(parseFailure.status).toBe("failed");
      expect(parseFailure.diagnostics[0]?.code).toBe("preset.parse");

      // Bun.TOML.parse can never itself hand validatePreset a non-object root (a TOML document
      // is always a table), so the root-type guard is exercised directly, as a defence for any
      // other caller of the public `validatePreset` API. It is the document grammar's own finding.
      const rootFailure = validatePreset([1, 2, 3], "/array.toml");
      expect(rootFailure.status).toBe("failed");
      expect(rootFailure.diagnostics[0]?.code).toBe("config.scope.type");
    });

    test("an unreadable preset is an error at the file's path carrying the read error", () => {
      class UnreadableRuntime extends MockPlatformRuntime {
        override readFileSync(filePath: string): string {
          if (filePath === "/unreadable.toml") {
            throw new Error("EACCES");
          }
          return super.readFileSync(filePath);
        }
      }
      const result = loadPresetFromFile("/unreadable.toml", new UnreadableRuntime());
      expect(result.status).toBe("failed");
      expect(result.source).toBe("/unreadable.toml");
      expect(result.diagnostics).toEqual([
        {
          code: "preset.read",
          severity: "error",
          source: "/unreadable.toml",
          path: "$",
          message: expect.stringContaining("EACCES"),
        },
      ]);
      expect(result.diagnostics[0]?.message).toStartWith("Unable to read preset: ");
    });
  });
});

const cwdDepths = (config: Config): Array<unknown> =>
  [
    ...config.lines.flat(),
    ...(config.layout?.breakpoints ?? []).flatMap((entry) => entry.lines.flat()),
  ]
    .values()
    .filter((descriptor) => descriptor.type === "cwd")
    .map((descriptor) => descriptor.depth)
    .toArray();

/**
 * A preset file is a fragment of the config document, applied at the bottom of the scope
 * that names it: beneath that scope's hand-written keys, above every outer scope.
 */
describe("a preset is a fragment of the config document", () => {
  const PRESETS_DIR = "/presets";

  async function resolveWith(
    presets: Record<string, string>,
    config: string,
    agent = "claude",
  ): Promise<Config> {
    const runtime = new MockPlatformRuntime();
    runtime.setEnv("AGENT_STATUSBAR_PRESETS_DIR", PRESETS_DIR);
    for (const [name, content] of Object.entries(presets)) {
      runtime.writeFileSync(path.join(PRESETS_DIR, `${name}.toml`), content);
    }
    const resolution = await new ConfigEngine(runtime, {
      claude: "default",
      antigravity: "default",
    }).resolve(agent, tomlSource(config, "/config.toml"));
    expect(resolution.diagnostics, config).toEqual([]);
    expect(resolution.usedFallback).toBe(false);
    return resolution.config;
  }

  /** A grid whose `cwd` writes a depth no table below names, so every table that lands shows. */
  const CWD_PRESET = ["[layout]", 'lines = [["model", { type = "cwd", depth = 3 }]]', ""].join(
    "\n",
  );

  test("a [layout] copied verbatim from a valid config.toml is a preset, and resolves to the same grid", async () => {
    const layout = [
      "[layout]",
      'lines = [["model", { type = "cwd", depth = 2 }], [{ type = "context", style = "bar" }, "usage"]]',
      "",
      "[[layout.breakpoints]]",
      "min_width = 120",
      'lines = [["model", "cwd", "git"], ["context", "usage", "counters"]]',
      "",
    ].join("\n");
    const report = await new ConfigEngine(new MockPlatformRuntime()).validate(
      tomlSource(layout, "/config.toml"),
    );
    expect(report.diagnostics).toEqual([]);

    // Selected by its file name stem: the file says nothing about what it is called.
    const viaPreset = await resolveWith({ copied: layout }, 'layout = { preset = "copied" }\n');
    const inline = await resolveWith({}, layout);
    expect(viaPreset.lines).toEqual(inline.lines);
    expect(viaPreset.layout).toEqual(inline.layout);
    expect(viaPreset.lines.map((row) => row.map((widget) => widget.type))).toEqual([
      ["model", "cwd"],
      ["context", "usage"],
    ]);
  });

  test("a preset's [widgets.<type>] applies when it is selected", async () => {
    const config = await resolveWith(
      { tuned: `${CWD_PRESET}[widgets.cwd]\ndepth = 1\n` },
      'layout = { preset = "tuned" }\n',
    );
    // Its rows are inherited, not hand-written, so its own table redirects them.
    expect(cwdDepths(config)).toEqual([1]);
  });

  test("a [widgets.<type>] in the scope that selects the preset wins over the preset's", async () => {
    const config = await resolveWith(
      { tuned: `${CWD_PRESET}[widgets.cwd]\ndepth = 1\n` },
      'layout = { preset = "tuned" }\n\n[widgets.cwd]\ndepth = 2\n',
    );
    expect(cwdDepths(config)).toEqual([2]);
  });

  test("a preset selected at agent scope beats a global hand-written layout and a global [widgets.<type>]", async () => {
    const config = await resolveWith(
      { tuned: `${CWD_PRESET}[widgets.cwd]\ndepth = 1\n` },
      [
        "[layout]",
        'lines = [["git", { type = "cwd", depth = 4 }]]',
        "",
        "[widgets.cwd]",
        "depth = 2",
        "",
        "[agents.claude.layout]",
        'preset = "tuned"',
        "",
      ].join("\n"),
    );
    expect(config.lines.map((row) => row.map((widget) => widget.type))).toEqual([["model", "cwd"]]);
    expect(cwdDepths(config)).toEqual([1]);
  });

  test("a key the author sets beats the selected preset's, in the selecting scope and inside it", async () => {
    const preset = { styled: `separator = " ~ "\n\n[theme]\nname = "nord"\n\n${CWD_PRESET}` };

    const unset = await resolveWith(preset, 'layout = { preset = "styled" }\n');
    expect(unset.separator).toBe(" ~ ");
    expect(unset.authoredTheme.name).toBe("nord");

    const sameScope = await resolveWith(
      preset,
      'separator = " | "\n\n[theme]\nname = "dracula"\n\n[layout]\npreset = "styled"\n',
    );
    expect(sameScope.separator).toBe(" | ");
    expect(sameScope.authoredTheme.name).toBe("dracula");

    const innerScope = await resolveWith(
      preset,
      'layout = { preset = "styled" }\n\n[agents.claude]\nseparator = " ! "\n\n[agents.claude.theme]\nname = "gruvbox"\n',
    );
    expect(innerScope.separator).toBe(" ! ");
    expect(innerScope.authoredTheme.name).toBe("gruvbox");

    // And a preset selected inside a scope beats what the outer scope wrote.
    const outerScope = await resolveWith(
      preset,
      'separator = " | "\n\n[agents.claude.layout]\npreset = "styled"\n',
    );
    expect(outerScope.separator).toBe(" ~ ");
  });

  test("a preset's agents.claude task row reaches the agent panel", async () => {
    const preset = {
      panel: '[agents.claude.agent_panel]\nline = ["status", "model"]\n',
    };
    const config = await resolveWith(preset, 'layout = { preset = "panel" }\n');
    expect(config.agentPanel?.line.map((widget) => widget.type)).toEqual(["status", "model"]);

    // The selecting scope's own task row replaces it wholesale, as rows replace.
    const replaced = await resolveWith(
      preset,
      'layout = { preset = "panel" }\n\n[agents.claude.agent_panel]\nline = ["identity"]\n',
    );
    expect(replaced.agentPanel?.line.map((widget) => widget.type)).toEqual(["identity"]);
  });

  test("a preset's other agents' scopes say nothing about this render", async () => {
    const preset = {
      split: `${CWD_PRESET}[agents.antigravity.widgets.cwd]\ndepth = 1\n\n[agents.claude.widgets.cwd]\ndepth = 2\n`,
    };
    const claude = await resolveWith(preset, 'layout = { preset = "split" }\n', "claude");
    const antigravity = await resolveWith(preset, 'layout = { preset = "split" }\n', "antigravity");
    expect(cwdDepths(claude)).toEqual([2]);
    expect(cwdDepths(antigravity)).toEqual([1]);
  });
});
