import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { strip } from "../../src/text/ansi";
import { createDefaultDispatcher, runCli } from "../../src/commands";
import {
  BunRuntimeAdapter,
  getDefaultPlatformRuntime,
  withRuntime,
} from "../../src/platform/platformRuntime";
import { BUILTIN_PRESETS } from "../../src/presets/data";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { ConfigCommand } from "../../src/commands/config";
import { defaultConfig } from "../../src/config/cascade";
import { toToml } from "../helpers/config";

async function validate(): Promise<{ code: number; output: string; error: string }> {
  let output = "";
  let error = "";
  const code = await runCli(["config", "validate"], {
    stdout: (chunk) => (output += chunk),
    stderr: (chunk) => (error += chunk),
  });
  return { code, output, error };
}

const run = async (args: Array<string>) => {
  let output = "";
  let error = "";
  const code = await runCli(args, {
    stdout: (chunk) => (output += chunk),
    stderr: (chunk) => (error += chunk),
  });
  return { code, output, error };
};

describe("config CLI", () => {
  let directory = "";
  let configPath = "";

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-config-"));
    configPath = path.join(directory, "config.toml");
    process.env.AGENT_STATUSBAR_CONFIG = configPath;
  });

  afterEach(() => {
    delete process.env.AGENT_STATUSBAR_CONFIG;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("init writes a well-commented starter that parses as TOML", async () => {
    let output = "";
    const code = await runCli(["config", "init"], { stdout: (chunk) => (output += chunk) });
    expect(code).toBe(0);
    expect(output).toContain("Initialized 'default' configuration");
    const content = fs.readFileSync(configPath, "utf8");
    expect(content).toContain("#");
    expect(Bun.TOML.parse(content)).toEqual({ layout: { preset: "default" } });
  });

  test("init --preset <name> and init --preset=<name> both write the chosen preset", async () => {
    for (const args of [
      ["config", "init", "--preset", "minimal"],
      ["config", "init", "--preset=minimal"],
    ]) {
      fs.rmSync(configPath, { force: true });
      let output = "";
      const code = await runCli(args, { stdout: (chunk) => (output += chunk) });
      expect({ args, code, output }).toEqual({
        args,
        code: 0,
        output: `Initialized 'minimal' configuration at ${configPath}\n`,
      });
      const content = fs.readFileSync(configPath, "utf8");
      expect(Bun.TOML.parse(content)).toEqual({ layout: { preset: "minimal" } });
    }
  });

  test("init rejects an unrecognised argument without writing", async () => {
    let output = "";
    let error = "";
    const code = await runCli(["config", "init", "--preset", "minimal", "--frce"], {
      stdout: (chunk) => (output += chunk),
      stderr: (chunk) => (error += chunk),
    });
    expect(code).toBe(1);
    expect(output).toBe("");
    expect(error.split("\n")[0]).toBe("error: unknown config init argument '--frce'");
    expect(error).toContain("usage: agent-statusbar config [show");
    expect(fs.existsSync(configPath)).toBe(false);
  });

  test("get rejects a second key", async () => {
    fs.writeFileSync(configPath, 'separator = " | "\n');
    let output = "";
    let error = "";
    const code = await runCli(["config", "get", "separator", "extra"], {
      stdout: (chunk) => (output += chunk),
      stderr: (chunk) => (error += chunk),
    });
    expect(code).toBe(1);
    expect(output).toBe("");
    expect(error).toContain("error: unknown config get argument 'extra'\n");
  });

  test("init rejects an unknown preset without writing", async () => {
    let error = "";
    const code = await runCli(["config", "init", "--preset=missing"], {
      stderr: (chunk) => (error += chunk),
    });
    expect(code).toBe(1);
    expect(error).toContain("Unknown preset 'missing'.");
    expect(fs.existsSync(configPath)).toBe(false);
  });

  test("init refuses to overwrite an existing file without --force", async () => {
    expect(await runCli(["config", "init"])).toBe(0);
    const original = fs.readFileSync(configPath, "utf8");

    let error = "";
    const code = await runCli(["config", "init"], { stderr: (chunk) => (error += chunk) });

    expect(code).toBe(1);
    expect(error).toContain("already exists");
    expect(fs.readFileSync(configPath, "utf8")).toBe(original);
  });

  describe.skipIf(process.platform === "win32")("the parent directory", () => {
    test("init creates a missing parent directory chain, private at every level", async () => {
      // A fresh home has no ~/.config yet: neither `a` nor `a/b` exists.
      configPath = path.join(directory, "a", "b", "config.toml");
      process.env.AGENT_STATUSBAR_CONFIG = configPath;

      let output = "";
      let error = "";
      const code = await runCli(["config", "init"], {
        stdout: (chunk) => (output += chunk),
        stderr: (chunk) => (error += chunk),
      });

      expect({ code, output, error }).toEqual({
        code: 0,
        output: `Initialized 'default' configuration at ${configPath}\n`,
        error: "",
      });
      expect(Bun.TOML.parse(fs.readFileSync(configPath, "utf8"))).toEqual({
        layout: { preset: "default" },
      });
      expect(fs.statSync(path.join(directory, "a")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(directory, "a", "b")).mode & 0o777).toBe(0o700);
    });

    test("init leaves an existing parent directory's mode alone", async () => {
      const parent = path.join(directory, "shared");
      fs.mkdirSync(parent);
      fs.chmodSync(parent, 0o755);
      configPath = path.join(parent, "config.toml");
      process.env.AGENT_STATUSBAR_CONFIG = configPath;

      let error = "";
      const code = await runCli(["config", "init"], {
        stdout: () => {},
        stderr: (chunk) => (error += chunk),
      });

      expect({ code, error }).toEqual({ code: 0, error: "" });
      expect(fs.readFileSync(configPath, "utf8")).toContain('preset = "default"');
      expect(fs.statSync(parent).mode & 0o777).toBe(0o755);
    });
  });

  test("with no account home, init refuses without writing and the other subcommands still answer", async () => {
    // No AGENT_STATUSBAR_CONFIG or XDG_CONFIG_HOME in the runtime's env, and no home to fall back on.
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "";
    const written: Array<string> = [];
    runtime.writeFileSync = (filePath: string) => void written.push(filePath);
    runtime.mkdirSync = (dirPath: string) => void written.push(dirPath);

    async function run(
      args: Array<string>,
    ): Promise<{ code: number; output: string; error: string }> {
      let output = "";
      let error = "";
      const code = await runCli(args, {
        runtime,
        stdout: (chunk) => (output += chunk),
        stderr: (chunk) => (error += chunk),
      });
      return { code, output, error };
    }

    expect(await run(["config", "init"])).toEqual({
      code: 1,
      output: "",
      error:
        "Failed to initialize configuration: No account home is available for configuration.\n",
    });
    expect(written).toEqual([]);

    expect(await run(["config", "get", "layout.preset"])).toEqual({
      code: 1,
      output: "",
      error:
        "error: config key 'layout.preset' is not set in the configuration file; 'agent-statusbar config show' prints the resolved values\n",
    });
    expect(await run(["config", "show", "--raw"])).toEqual({ code: 0, output: "{}\n", error: "" });
    const shown = await run(["config", "show"]);
    expect(shown.code).toBe(0);
    expect(shown.error).toBe("");
    expect(Bun.TOML.parse(shown.output)).toHaveProperty("layout.lines");
  });

  test("init --force overwrites an existing regular file", async () => {
    fs.writeFileSync(configPath, "# stale\n");
    const code = await runCli(["config", "init", "--force"]);
    expect(code).toBe(0);
    expect(fs.readFileSync(configPath, "utf8")).toContain('preset = "default"');
  });

  describe.skipIf(process.platform === "win32")("symlink targets", () => {
    test("init refuses a symlink target even with --force", async () => {
      const target = path.join(directory, "elsewhere.toml");
      fs.writeFileSync(target, "# untouched\n");
      fs.symlinkSync(target, configPath);

      let error = "";
      const code = await runCli(["config", "init", "--force"], {
        stderr: (chunk) => (error += chunk),
      });

      expect(code).toBe(1);
      expect(error).toContain("symbolic link");
      expect(fs.readFileSync(target, "utf8")).toBe("# untouched\n");
      expect(fs.lstatSync(configPath).isSymbolicLink()).toBe(true);
    });

    test("init refuses a dangling symlink even with --force", async () => {
      fs.symlinkSync(path.join(directory, "nowhere.toml"), configPath);

      const code = await runCli(["config", "init", "--force"]);

      expect(code).toBe(1);
      expect(fs.lstatSync(configPath).isSymbolicLink()).toBe(true);
    });
  });

  test("get reads an authored dotted path", async () => {
    fs.writeFileSync(configPath, "[agents.claude]\ncolor = false\n");

    let output = "";
    const code = await runCli(["config", "get", "agents.claude.color"], {
      stdout: (chunk) => (output += chunk),
    });
    expect(code).toBe(0);
    expect(output.trim()).toBe("false");
  });

  test("get reports a key with an empty segment as an unknown key", async () => {
    // The document does hold a value under an empty-named key, so only the segment check refuses.
    fs.writeFileSync(configPath, '[a]\n"" = { b = 7 }\n');

    let output = "";
    let error = "";
    const code = await runCli(["config", "get", "a..b"], {
      stdout: (chunk) => (output += chunk),
      stderr: (chunk) => (error += chunk),
    });

    expect({ code, output, error }).toEqual({
      code: 1,
      output: "",
      error: "error: unknown config key 'a..b'\n",
    });
  });

  test("get reports a key under a top-level key with an empty segment as an unknown key", async () => {
    // The first segment is a top-level key the file sets, so only the segment check refuses.
    fs.writeFileSync(configPath, '[layout]\npreset = "default"\n');

    expect(await run(["config", "get", "layout..b"])).toEqual({
      code: 1,
      output: "",
      error: "error: unknown config key 'layout..b'\n",
    });
  });

  test("get says a top-level key the file does not set is not set, with no file or with one", async () => {
    const notSet = {
      code: 1,
      output: "",
      error:
        "error: config key 'separator' is not set in the configuration file; 'agent-statusbar config show' prints the resolved values\n",
    };
    expect(await run(["config", "get", "separator"])).toEqual(notSet);

    fs.writeFileSync(configPath, "color = false\n");
    expect(await run(["config", "get", "separator"])).toEqual(notSet);
  });

  test("get checks only the first segment, so a key under a top-level key the file does not set is not set", async () => {
    fs.writeFileSync(configPath, '[layout]\npreset = "default"\n');

    expect(await run(["config", "get", "layout.bogus"])).toEqual({
      code: 1,
      output: "",
      error:
        "error: config key 'layout.bogus' is not set in the configuration file; 'agent-statusbar config show' prints the resolved values\n",
    });
  });

  test("get calls a key whose first segment is no top-level key unknown", async () => {
    fs.writeFileSync(configPath, "color = false\n");

    expect(await run(["config", "get", "nosuchkey"])).toEqual({
      code: 1,
      output: "",
      error: "error: unknown config key 'nosuchkey'\n",
    });
  });

  test("get prints a value the file sets", async () => {
    fs.writeFileSync(configPath, 'separator = " | "\n');

    expect(await run(["config", "get", "separator"])).toEqual({
      code: 0,
      output: " | \n",
      error: "",
    });
  });

  test("get prints an authored non-finite number as JavaScript spells it, not as JSON's null", async () => {
    // Validation refuses a non-finite number for every key it knows, so only an unknown key can
    // hold one; `get` reads the document as written and prints it anyway.
    fs.writeFileSync(configPath, "x = inf\ny = nan\nz = -inf\n");

    const printed: Record<string, { code: number; output: string; error: string }> = {};
    for (const key of ["x", "y", "z"]) {
      let output = "";
      let error = "";
      const code = await runCli(["config", "get", key], {
        stdout: (chunk) => (output += chunk),
        stderr: (chunk) => (error += chunk),
      });
      printed[key] = { code, output, error };
    }

    expect(printed).toEqual({
      x: { code: 0, output: "Infinity\n", error: "" },
      y: { code: 0, output: "NaN\n", error: "" },
      z: { code: 0, output: "-Infinity\n", error: "" },
    });
  });

  test("show --raw prints the authored document rather than an expanded snapshot", async () => {
    fs.writeFileSync(configPath, '[layout]\npreset = "dense"\n');
    let output = "";
    expect(
      await runCli(["config", "show", "--raw"], { stdout: (chunk) => (output += chunk) }),
    ).toBe(0);
    expect(JSON.parse(output)).toEqual({ layout: { preset: "dense" } });
  });

  test("show expands the authored document into the configuration it resolves to", async () => {
    fs.writeFileSync(configPath, '[layout]\npreset = "dense"\n');
    let output = "";
    expect(await runCli(["config", "show"], { stdout: (chunk) => (output += chunk) })).toBe(0);

    // The preset places `time`, which the authored document never names. That is not visible in
    // `--raw`. The theme is printed as authored, and neither layer authored one, so there is no
    // `[theme]` rather than a dump of synthesized slots.
    const shown = Bun.TOML.parse(output) as {
      theme?: unknown;
      layout: { preset?: unknown; lines: Array<Array<{ type: string }>> };
    };
    expect(shown.layout.lines.flat().map((widget: { type: string }) => widget.type)).toContain(
      "time",
    );
    expect(shown.theme).toBeUndefined();
    expect(shown.layout.preset).toBeUndefined();
  });
  test("validate calls a machine with no document valid, because the defaults are", async () => {
    let output = "";
    const code = await runCli(["config", "validate"], { stdout: (chunk) => (output += chunk) });
    expect(code).toBe(0);
    expect(output).toContain("No configuration document found");
  });

  test("validate calls an empty or whitespace-only file no document, as doctor does", async () => {
    fs.writeFileSync(configPath, " \n\t\n");

    expect(await validate()).toEqual({
      code: 0,
      output: "No configuration document found. The built-in defaults are valid.\n",
      error: "",
    });
  });

  test("validate reports a document's errors on stderr and fails", async () => {
    fs.writeFileSync(configPath, '[layout]\nlines = [[{ type = "nope" }]]\n');

    let output = "";
    let error = "";
    const code = await runCli(["config", "validate"], {
      stdout: (chunk) => (output += chunk),
      stderr: (chunk) => (error += chunk),
    });

    expect(code).toBe(1);
    expect(output).toBe("");
    expect(error).toContain("Configuration validation errors");
    expect(error).toContain("[presentation.widget.unknown]");
    expect(error).toContain("$.layout.lines[0][0].type");
  });

  test("validate prints a valid document's warnings on stdout, with its verdict, and nothing on stderr", async () => {
    fs.writeFileSync(configPath, '[theme]\nname = "nord"\naccent = "palette.text"\n');

    let output = "";
    let error = "";
    const code = await runCli(["config", "validate"], {
      stdout: (chunk) => (output += chunk),
      stderr: (chunk) => (error += chunk),
    });

    expect(code).toBe(0);
    expect(output).toBe(
      `✓ Configuration at ${configPath} is valid.\n` +
        "  - [presentation.color.unknown] $.theme.accent: Unrecognized color 'palette.text' in " +
        "'theme.accent'; it will render unstyled.\n",
    );
    expect(error).toBe("");
  });

  describe("validate names the file a finding comes from when it is not config.toml", () => {
    const EMPTY_SEPARATOR =
      "'separator' is empty and powerline is off, so adjacent widgets will render with nothing " +
      "between them.";
    let presetPath = "";

    beforeEach(() => {
      const presetsDirectory = path.join(directory, "presets");
      fs.mkdirSync(presetsDirectory);
      presetPath = path.join(presetsDirectory, "mine.toml");
      process.env.AGENT_STATUSBAR_PRESETS_DIR = presetsDirectory;
    });

    afterEach(() => {
      delete process.env.AGENT_STATUSBAR_PRESETS_DIR;
    });

    test("an error in a custom preset file names the preset file", async () => {
      fs.writeFileSync(presetPath, '[layout]\nlines = [["model"]]\n\n[theme]\nname = "nrod"\n');
      fs.writeFileSync(configPath, '[layout]\npreset = "mine"\n');

      const { code, output, error } = await validate();

      expect(code).toBe(1);
      expect(output).toBe("");
      expect(error).toBe(
        `✗ Configuration validation errors in ${configPath}:\n` +
          `  - [config.theme.unknown] ${presetPath} $.theme.name: Unknown theme 'nrod'. Did you mean 'nord'?\n`,
      );
    });

    test("a warning in a preset file names it, and config.toml's own warning prints as before", async () => {
      // The same mistake in both files: only the preset's line says which file it is in.
      // config.toml's is Claude's alone, so antigravity still renders the preset's.
      fs.writeFileSync(presetPath, 'separator = ""\n');
      fs.writeFileSync(
        configPath,
        '[layout]\npreset = "mine"\n\n[agents.claude]\nseparator = ""\n',
      );

      const { code, output, error } = await validate();

      expect(code).toBe(0);
      expect(error).toBe("");
      const lines = output.split("\n");
      expect(lines[0]).toBe(`✓ Configuration at ${configPath} is valid.`);
      expect(lines.slice(1).toSorted()).toEqual(
        [
          "",
          `  - [presentation.separator.empty] $.agents.claude.separator: ${EMPTY_SEPARATOR}`,
          `  - [presentation.separator.empty] ${presetPath} $.separator: ${EMPTY_SEPARATOR}`,
        ].toSorted(),
      );
    });

    test("prints a preset's finding once when global and an agent both select it", async () => {
      fs.writeFileSync(presetPath, "bogus = 1\n");
      fs.writeFileSync(
        configPath,
        '[layout]\npreset = "mine"\n\n[agents.claude.layout]\npreset = "mine"\n',
      );

      const { code, output, error } = await validate();

      expect(code).toBe(1);
      expect(output).toBe("");
      expect(error).toBe(
        `✗ Configuration validation errors in ${configPath}:\n` +
          `  - [config.key.unknown] ${presetPath} $.bogus: Unknown configuration key 'bogus'.\n`,
      );
    });

    test("prints no control character a value or key in either file holds, only its escape", async () => {
      // TOML decodes each `\uXXXX`, so both files hold raw ESC, BEL and U+202E characters.
      fs.writeFileSync(
        presetPath,
        [
          "[layout]",
          "lines = [[",
          '  { type = "model", fg = "\\u001b]0;pwned\\u0007" },',
          '  { type = "mo\\u001b]0;pwned\\u0007del" },',
          '  { type = "cwd", bg = "red\\u202eevil" },',
          "]]",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        configPath,
        '[layout]\npreset = "mine"\n\n[theme]\nname = "x\\u001b[31my"\n"k\\u001b[5mey" = 1\n',
      );

      const { code, output, error } = await validate();

      expect(code).toBe(1);
      for (const written of [output, error]) {
        expect(written).not.toMatch(/[\u001b\u0007\u202e]/u);
      }
      expect(error).toBe(
        `✗ Configuration validation errors in ${configPath}:\n` +
          "  - [presentation.theme.key.unknown] $.theme.k\\u001b[5mey: Unknown theme key 'k\\u001b[5mey'.\n" +
          `  - [presentation.widget.unknown] ${presetPath} $.layout.lines[0][1].type: Unknown widget 'mo\\u001b]0;pwned\\u0007del'.\n` +
          "  - [config.theme.unknown] $.theme.name: Unknown theme 'x\\u001b[31my'.\n",
      );
      expect(output).toBe(
        `  - [presentation.color.unknown] ${presetPath} $.layout.lines[0][0].fg: Unrecognized color '\\u001b]0;pwned\\u0007' in 'fg'; it will render unstyled.\n` +
          `  - [presentation.color.unknown] ${presetPath} $.layout.lines[0][2].bg: Unrecognized color 'red\\u202eevil' in 'bg'; it will render unstyled.\n`,
      );
    });
  });

  test("show --raw refuses a document it cannot parse", async () => {
    fs.writeFileSync(configPath, "this is = = not toml [[[\n");

    let error = "";
    const code = await runCli(["config", "show", "--raw"], { stderr: (chunk) => (error += chunk) });

    expect(code).toBe(1);
    expect(error).toContain("Unable to read configuration");
  });

  test("get refuses a document it cannot parse", async () => {
    fs.writeFileSync(configPath, "this is = = not toml [[[\n");

    let error = "";
    const code = await runCli(["config", "get", "layout.preset"], {
      stderr: (chunk) => (error += chunk),
    });

    expect(code).toBe(1);
    expect(error).toContain("Unable to read configuration");
  });

  test("presets lists a preset with layout lines by its name alone, and marks the others", async () => {
    // A name `--preset=` would accept has to appear, whether or not its file resolves.
    const presetsDirectory = path.join(directory, "presets");
    fs.mkdirSync(presetsDirectory);
    fs.writeFileSync(path.join(presetsDirectory, "broken.toml"), "not [ valid = toml\n");
    fs.writeFileSync(path.join(presetsDirectory, "single.toml"), '[layout]\nlines = [["model"]]\n');
    // A root-level `lines` is an unknown key, as in config.toml, so the file does not resolve.
    fs.writeFileSync(path.join(presetsDirectory, "root-lines.toml"), 'lines = [["model"]]\n');
    fs.writeFileSync(path.join(presetsDirectory, "nord-only.toml"), '[theme]\nname = "nord"\n');
    fs.writeFileSync(
      path.join(presetsDirectory, "sep-theme.toml"),
      'separator = " | "\n\n[theme]\nname = "nord"\n',
    );
    fs.writeFileSync(
      path.join(presetsDirectory, "bp-only.toml"),
      '[[layout.breakpoints]]\nmin_width = 100\nlines = [["model"]]\n',
    );
    fs.writeFileSync(
      path.join(presetsDirectory, "widgets-theme.toml"),
      '[widgets.cwd]\ndepth = 2\n\n[theme]\nname = "nord"\n',
    );
    fs.writeFileSync(path.join(presetsDirectory, "empty.toml"), "# sets nothing yet\n");
    // A `[layout]` that sets options but no rows, or nothing at all, is a layout-only preset.
    fs.writeFileSync(
      path.join(presetsDirectory, "layout-options.toml"),
      '[layout]\ndrop_marker_only_rows = "never"\n',
    );
    fs.writeFileSync(path.join(presetsDirectory, "empty-layout.toml"), "[layout]\n");
    process.env.AGENT_STATUSBAR_PRESETS_DIR = presetsDirectory;

    let output = "";
    let code = 1;
    try {
      code = await runCli(["config", "presets"], { stdout: (chunk) => (output += chunk) });
    } finally {
      delete process.env.AGENT_STATUSBAR_PRESETS_DIR;
    }

    expect(code).toBe(0);
    const listed = strip(output)
      .split("\n")
      .filter((line) => line.startsWith("  - "));
    // A preset with `layout.lines` is its name and nothing after it, built-in or custom.
    expect(listed).toContain("  - default");
    expect(listed).toContain("  - single");
    expect(listed).toContain("  - broken (unreadable)");
    expect(listed).toContain("  - root-lines (unreadable)");
    // A preset with no `layout.lines` is valid, not unreadable: it names the top-level keys it
    // sets, in the order it wrote them, or that it sets none.
    expect(listed).toContain("  - nord-only (no layout; sets theme)");
    expect(listed).toContain("  - sep-theme (no layout; sets separator, theme)");
    expect(listed).toContain("  - widgets-theme (no layout; sets widgets, theme)");
    expect(listed).toContain("  - empty (no layout)");
    // A `[layout]` table with no `lines` is listed by the key it sets.
    expect(listed).toContain("  - layout-options (no layout; sets layout)");
    expect(listed).toContain("  - empty-layout (no layout; sets layout)");
    // Breakpoints need base lines, so a breakpoints-only file fails to resolve: unreadable.
    expect(listed).toContain("  - bp-only (unreadable)");
  });

  test("presets lists exactly the custom presets a name can select", async () => {
    const presetsDirectory = path.join(directory, "presets");
    fs.mkdirSync(presetsDirectory);
    fs.mkdirSync(path.join(presetsDirectory, "archive"));
    const content = 'separator = " SHOUT "\n[layout]\nlines = [["model"], ["git"]]\n';
    for (const file of ["neon.toml", "Shout.TOML", "Power_Line.toml", "notes.txt", "neon.toml~"]) {
      fs.writeFileSync(path.join(presetsDirectory, file), content);
    }
    // The only preset directory searched is this one: an empty home and no XDG_CONFIG_HOME.
    const home = path.join(directory, "home");
    fs.mkdirSync(home);
    const base = new BunRuntimeAdapter();
    const runtime = withRuntime(base, {
      homedir: () => home,
      env: (name) => {
        if (name === "AGENT_STATUSBAR_PRESETS_DIR") {
          return presetsDirectory;
        }
        if (name === "XDG_CONFIG_HOME") {
          return undefined;
        }
        return base.env(name);
      },
    });

    let output = "";
    const code = await runCli(["config", "presets"], {
      runtime,
      stdout: (chunk) => (output += chunk),
    });
    // `init` resolves the name through the same lookup as `layout.preset`, and writes nothing
    // for a name it cannot find.
    const errors: Record<string, string> = {};
    for (const name of ["shout", "notes", "neon.toml~", "archive"]) {
      errors[name] = "";
      await runCli(["config", "init", `--preset=${name}`], {
        runtime,
        stderr: (chunk) => (errors[name] += chunk),
      });
    }

    expect(code).toBe(0);
    const listed = strip(output)
      .split("\n")
      .flatMap((line) => line.match(/^ {2}- (\S+)(?: \(.*\))?$/)?.slice(1) ?? []);
    expect(listed).toEqual([...Object.keys(BUILTIN_PRESETS), "neon"]);
    for (const [name, error] of Object.entries(errors)) {
      expect(error, name).toContain(`Unknown preset '${name}'.`);
    }
    expect(fs.existsSync(configPath)).toBe(false);
  });

  test("init --preset= with only blanks initializes the default preset", async () => {
    let output = "";
    let error = "";
    const code = await runCli(["config", "init", "--preset= "], {
      stdout: (chunk) => (output += chunk),
      stderr: (chunk) => (error += chunk),
    });
    expect({ code, output, error }).toEqual({
      code: 0,
      output: `Initialized 'default' configuration at ${configPath}\n`,
      error: "",
    });
    expect(Bun.TOML.parse(fs.readFileSync(configPath, "utf8"))).toEqual({
      layout: { preset: "default" },
    });
  });

  test("init --preset= trims the name it prints and writes", async () => {
    let output = "";
    let error = "";
    const code = await runCli(["config", "init", "--preset= minimal "], {
      stdout: (chunk) => (output += chunk),
      stderr: (chunk) => (error += chunk),
    });
    expect({ code, output, error }).toEqual({
      code: 0,
      output: `Initialized 'minimal' configuration at ${configPath}\n`,
      error: "",
    });
    expect(Bun.TOML.parse(fs.readFileSync(configPath, "utf8"))).toEqual({
      layout: { preset: "minimal" },
    });
  });

  /** A runtime whose only preset directory is an empty one in the temp dir: no host presets. */
  function emptyPresetSearchRuntime() {
    const presetsDirectory = path.join(directory, "empty-presets");
    const home = path.join(directory, "empty-home");
    fs.mkdirSync(presetsDirectory);
    fs.mkdirSync(home);
    const base = new BunRuntimeAdapter();
    return withRuntime(base, {
      homedir: () => home,
      env: (name) => {
        if (name === "AGENT_STATUSBAR_PRESETS_DIR") {
          return presetsDirectory;
        }
        if (name === "XDG_CONFIG_HOME") {
          return undefined;
        }
        return base.env(name);
      },
    });
  }

  test("init --preset with a control character in the name reports that unknown preset, shown escaped, and writes nothing", async () => {
    const cases = { "a\nb": "a\\u000ab", "a\x01b": "a\\u0001b" };
    const runtime = emptyPresetSearchRuntime();
    for (const [name, shown] of Object.entries(cases)) {
      let output = "";
      let error = "";
      const code = await runCli(["config", "init", `--preset=${name}`], {
        runtime,
        stdout: (chunk) => (output += chunk),
        stderr: (chunk) => (error += chunk),
      });
      expect({ name, code, output, error }).toEqual({
        name,
        code: 1,
        output: "",
        error: `Failed to initialize configuration: Unknown preset '${shown}'.\n`,
      });
      expect(fs.existsSync(configPath)).toBe(false);
    }
  });

  test("an unknown subcommand prints its error, then the usage line, and exits 1", async () => {
    expect(await run(["config", "bogus"])).toEqual({
      code: 1,
      output: "",
      error:
        "error: unknown config command 'bogus'\n" +
        `usage: agent-statusbar ${new ConfigCommand().usage}\n`,
    });
  });

  test("an unknown subcommand, key or agent prints its control code points as visible escapes", async () => {
    fs.writeFileSync(configPath, 'separator = " | "\n');

    expect(await run(["config", "zz\x1b]0;PWNED\x07"])).toEqual({
      code: 1,
      output: "",
      error:
        "error: unknown config command 'zz\\u001b]0;PWNED\\u0007'\n" +
        `usage: agent-statusbar ${new ConfigCommand().usage}\n`,
    });
    expect(await run(["config", "get", "k\x1b]0;PWNED\x07"])).toEqual({
      code: 1,
      output: "",
      error: "error: unknown config key 'k\\u001b]0;PWNED\\u0007'\n",
    });
    expect(await run(["config", "show", "--agent=x\x1b]0;PWNED\x07"])).toEqual({
      code: 1,
      output: "",
      error: "error: unknown agent 'x\\u001b]0;PWNED\\u0007'; expected 'antigravity' or 'claude'\n",
    });
  });

  test("init --preset with a quote or a backslash in the name reports exactly that unknown preset and writes nothing", async () => {
    const runtime = emptyPresetSearchRuntime();
    for (const name of ['a"b', "a\\b"]) {
      let output = "";
      let error = "";
      const code = await runCli(["config", "init", `--preset=${name}`], {
        runtime,
        stdout: (chunk) => (output += chunk),
        stderr: (chunk) => (error += chunk),
      });
      expect({ name, code, output, error }).toEqual({
        name,
        code: 1,
        output: "",
        error: `Failed to initialize configuration: Unknown preset '${name}'.\n`,
      });
      expect(fs.existsSync(configPath)).toBe(false);
    }
  });

  test("init --preset=<path with a backslash> writes that exact path", async () => {
    const presetPath = path.join(directory, "x\\y.toml");
    fs.writeFileSync(presetPath, '[layout]\nlines = [["model"]]\n');
    let output = "";
    let error = "";
    const code = await runCli(["config", "init", `--preset=${presetPath}`], {
      stdout: (chunk) => (output += chunk),
      stderr: (chunk) => (error += chunk),
    });
    expect({ code, output, error }).toEqual({
      code: 0,
      output: `Initialized '${presetPath}' configuration at ${configPath}\n`,
      error: "",
    });
    expect(Bun.TOML.parse(fs.readFileSync(configPath, "utf8"))).toEqual({
      layout: { preset: presetPath },
    });
  });
});

async function runIn(
  args: Array<string>,
  runtime: MockPlatformRuntime,
): Promise<{ code: number; output: string; error: string }> {
  let output = "";
  let error = "";
  const code = await runCli(args, {
    runtime,
    stdout: (chunk) => (output += chunk),
    stderr: (chunk) => (error += chunk),
  });
  return { code, output, error };
}

/**
 * Every configuration path and preset name `config` prints goes through the command report
 * writer, so a control sequence in it reads as `\u001b` text.
 */
describe("config prints control code points in paths and names as visible escapes", () => {
  const SEQUENCE = "\x1b]0;PWNED\x07";
  const SHOWN = "\\u001b]0;PWNED\\u0007";
  const XDG = `/xdg${SEQUENCE}`;
  const CONFIG = `${XDG}/agent-statusbar/config.toml`;
  const CONFIG_SHOWN = `/xdg${SHOWN}/agent-statusbar/config.toml`;

  /** A runtime whose configuration lives under an `XDG_CONFIG_HOME` holding the sequence. */
  function sequenceRuntime(runtime = new MockPlatformRuntime()): MockPlatformRuntime {
    runtime.setEnv("XDG_CONFIG_HOME", XDG);
    runtime.setEnv("NO_COLOR", "1");
    runtime.homedir = () => "/home";
    return runtime;
  }

  test("presets lists a custom preset file named with a sequence", async () => {
    const runtime = sequenceRuntime();
    runtime.writeFileSync(
      `${XDG}/agent-statusbar/presets/evil${SEQUENCE}.toml`,
      '[layout]\nlines = [["model"]]\n',
    );

    const { code, output, error } = await runIn(["config", "presets"], runtime);

    expect({ code, error }).toEqual({ code: 0, error: "" });
    expect(output).toContain(`\n  - evil${SHOWN}\n`);
    expect(output).not.toMatch(/[\u001b\u0007]/u);
  });

  test("validate's header and init's refusal name the configuration path", async () => {
    const runtime = sequenceRuntime();
    runtime.writeFileSync(CONFIG, 'separator = " | "\n');

    expect(await runIn(["config", "validate"], runtime)).toEqual({
      code: 0,
      output: `✓ Configuration at ${CONFIG_SHOWN} is valid.\n`,
      error: "",
    });
    expect(await runIn(["config", "init"], runtime)).toEqual({
      code: 1,
      output: "",
      error: `Failed to initialize configuration: Configuration already exists at ${CONFIG_SHOWN}. Use --force to overwrite.\n`,
    });
  });

  test("validate's error header names the configuration path", async () => {
    const runtime = sequenceRuntime();
    runtime.writeFileSync(CONFIG, "separator = 1\n");

    const { code, error } = await runIn(["config", "validate"], runtime);

    expect(code).toBe(1);
    expect(error).toStartWith(`✗ Configuration validation errors in ${CONFIG_SHOWN}:\n`);
    expect(error).not.toMatch(/[\u001b\u0007]/u);
  });

  test("an unreadable configuration names its path", async () => {
    class Unreadable extends MockPlatformRuntime {
      override readFileSync(filePath: string): string {
        if (filePath === CONFIG) {
          throw Object.assign(new Error(`EACCES: permission denied, open '${filePath}'`), {
            code: "EACCES",
          });
        }
        return super.readFileSync(filePath);
      }
    }
    const runtime = sequenceRuntime(new Unreadable());
    runtime.writeFileSync(CONFIG, 'separator = " | "\n');
    const unreadable = {
      code: 1,
      output: "",
      error: `Unable to read configuration: Error: EACCES: permission denied, open '${CONFIG_SHOWN}'\n`,
    };

    expect(await runIn(["config", "get", "separator"], runtime)).toEqual(unreadable);
    expect(await runIn(["config", "show", "--raw"], runtime)).toEqual(unreadable);
  });
});

describe("config validate surfaces warnings", () => {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- shadows the file-level run so the moved tests keep their bodies
  async function run(config: Record<string, unknown>): Promise<{ out: string; code: number }> {
    const runtime = new MockPlatformRuntime();
    const path = "/home/user/.config/agent-statusbar/config.toml";
    runtime.writeFileSync(path, toToml(config));
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", path);

    let out = "";
    const code = await new ConfigCommand().execute({
      args: ["validate"],
      config: defaultConfig(),
      runtime,
      stdout: (text: string) => {
        out += text;
      },
      stderr: (text: string) => {
        out += text;
      },
    } as never);

    return { out, code };
  }

  test("prints warnings on a config that is otherwise valid, without failing it", async () => {
    // A warning describes a config that loads and renders, just not the way it reads on the page,
    // so `config validate` reports it on a config that is otherwise valid.
    const { out, code } = await run({
      layout: { lines: [[{ type: "model", bg: "surfacey" }]] },
    });

    expect(code).toBe(0);
    expect(out).toContain("is valid");
    expect(out).toContain("presentation.color.unknown");
    expect(out).toContain("$.layout.lines[0][0].bg");
    expect(out).toContain("surfacey");
  });

  test("says nothing extra for a clean config", async () => {
    const { out, code } = await run({
      layout: { lines: [[{ type: "model", bg: "palette.surface" }]] },
    });

    expect(code).toBe(0);
    expect(out).not.toContain("warning");
  });
});

describe("config presets lists what findPreset can actually resolve", () => {
  let tempRoot = "";
  const saved: Record<string, string | undefined> = {};

  function setEnv(key: string, value: string): void {
    if (!(key in saved)) {
      saved[key] = process.env[key];
    }
    process.env[key] = value;
  }

  beforeAll(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-config-presets-"));
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test("a custom preset under AGENT_STATUSBAR_PRESETS_DIR is listed beside the built-ins", async () => {
    const presetsDir = path.join(tempRoot, "presets");
    fs.mkdirSync(presetsDir, { recursive: true });
    fs.writeFileSync(
      path.join(presetsDir, "desk-lamp.toml"),
      '[layout]\nlines = [["model", "cwd"], ["context"]]\n',
    );
    setEnv("AGENT_STATUSBAR_PRESETS_DIR", presetsDir);

    let output = "";
    const code = await createDefaultDispatcher().dispatch(["config", "presets"], {
      runtime: getDefaultPlatformRuntime(),
      stdout: (chunk) => {
        output += chunk;
      },
      stderr: () => {},
    });

    expect(code).toBe(0);
    // A custom preset `--preset=` accepts is listed beside the built-ins.
    expect(strip(output)).toContain("\n  - desk-lamp\n");
    expect(strip(output)).toContain("\n  - default\n");
  });
});
