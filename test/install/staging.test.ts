import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  INSTALL_ADAPTERS,
  antigravityInstall,
  claudeInstall,
  diagnoseInstallation,
} from "../../src/install/installer";
import { stageRunningBinary } from "../../src/install/staging";
import { withRuntime } from "../../src/platform/platformRuntime";
import type { PlatformRuntime } from "../../src/platform/platformRuntime";
import { SetupCommand } from "../../src/commands/setup";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import {
  MOCK_BUILD_PATH,
  compiled,
  compiledMockRuntime,
  hostRuntime,
  mockBuild,
} from "../helpers/installFixtures";

async function setup(
  runtime: PlatformRuntime,
  args: Array<string>,
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await new SetupCommand().execute({
    args,
    runtime,
    stdout: (chunk) => (out += chunk),
    stderr: (chunk) => (err += chunk),
  });
  return { code, out, err };
}

/** Every byte of `filePath`, read the way staging reads it. */
function bytesOf(runtime: PlatformRuntime, filePath: string): Buffer {
  return Buffer.from(runtime.readFileRangeBytes(filePath, 0, runtime.statSync(filePath)!.size));
}

/**
 * Every path in the in-memory filesystem with its kind, mode, mtime and bytes, so two snapshots
 * are equal only when nothing at all was written. A symbolic link is recorded as the path it
 * resolves to, or as dangling, and its target, if any, as a path of its own.
 */
function snapshot(runtime: MockPlatformRuntime) {
  const entries: Record<string, string> = {};
  const walk = (directory: string): void => {
    for (const name of runtime.readdirSync(directory)) {
      const entry = path.join(directory, name);
      const stat = runtime.lstatSync(entry);
      if (stat === null || stat.isDirectory()) {
        entries[entry] = `directory ${stat?.mode ?? ""}`;
        walk(entry);
        continue;
      }
      if (stat.isSymbolicLink()) {
        entries[entry] = `symlink ${runtime.realpathSync(entry) ?? "dangling"}`;
        continue;
      }
      entries[entry] =
        `file ${stat.mode} ${stat.mtimeMs} ${bytesOf(runtime, entry).toString("hex")}`;
    }
  };
  walk("/");
  return entries;
}

/**
 * `setup`, run from the compiled binary, stages that binary at the one staged path
 * both providers run, and Antigravity's setup stages the embedded plugin files.
 */
describe("setup stages the running compiled binary", () => {
  const HOME = "/test-home";
  const STAGED = "/test-home/.local/share/agent-statusbar/bin/agent-statusbar";
  const CLAUDE_SETTINGS = "/test-home/.claude/settings.json";
  const AGY_SETTINGS = "/test-home/.gemini/antigravity-cli/settings.json";
  const REPOSITORY = path.join(import.meta.dir, "../..");

  /** The staging temporary files left in `directory`. */
  function temporaries(runtime: PlatformRuntime, directory = path.dirname(STAGED)): Array<string> {
    return runtime
      .readdirSync(directory)
      .filter((name) => name.startsWith(".agent-statusbar.stage-"));
  }

  test("a first setup stages the running executable's exact bytes, mode 0o755", async () => {
    const runtime = compiledMockRuntime(HOME, mockBuild("A"));

    const { code, out, err } = await setup(runtime, ["claude"]);

    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(out).toContain(`Command: '${STAGED}' statusline claude\nBinary: ${STAGED} (staged)\n`);
    expect(bytesOf(runtime, STAGED).equals(mockBuild("A"))).toBe(true);
    expect(runtime.statSync(STAGED)).toMatchObject({
      size: mockBuild("A").byteLength,
      mode: 0o755,
    });
    expect(temporaries(runtime)).toEqual([]);
    // Claude has no plugin files.
    expect(out).not.toContain("Plugin files:");
  });

  test("staging leaves the modes of directories that already exist alone", async () => {
    // `~/.local/share` is shared with other tools, and `mkdirSync` given a mode would chmod an
    // existing directory, so staging creates its directories without one.
    const runtime = compiledMockRuntime(HOME, mockBuild("A"));
    const directories = ["/test-home/.local/share", path.dirname(STAGED)];
    for (const directory of directories) {
      runtime.mkdirSync(directory, { mode: 0o755 });
    }

    expect((await setup(runtime, ["claude"])).code).toBe(0);

    expect(bytesOf(runtime, STAGED).equals(mockBuild("A"))).toBe(true);
    expect(directories.map((directory) => runtime.statSync(directory)?.mode)).toEqual([
      0o755, 0o755,
    ]);
  });

  test("a rerun with identical bytes writes nothing, and new bytes are staged over the old", async () => {
    const runtime = compiledMockRuntime(HOME, mockBuild("A"));
    runtime.setNow(new Date("2026-10-16T10:00:00.000Z"));
    expect((await setup(runtime, ["claude"])).code).toBe(0);
    const stagedAt = runtime.statSync(STAGED)!.mtimeMs;

    runtime.setNow(new Date("2026-10-16T11:00:00.000Z"));
    const rerun = await setup(runtime, ["claude"]);
    expect(rerun.code).toBe(0);
    expect(rerun.out).toContain(`Binary: ${STAGED} (already current)\n`);
    expect(runtime.statSync(STAGED)!.mtimeMs).toBe(stagedAt);

    runtime.writeFileBytesSync(MOCK_BUILD_PATH, mockBuild("B"), { mode: 0o755 });
    const rebuilt = await setup(runtime, ["claude"]);
    expect(rebuilt.out).toContain(`Binary: ${STAGED} (staged)\n`);
    expect(bytesOf(runtime, STAGED).equals(mockBuild("B"))).toBe(true);
    expect(runtime.statSync(STAGED)!.mtimeMs).toBeGreaterThan(stagedAt);
    expect(temporaries(runtime)).toEqual([]);
  });

  test("a staged binary that does not match after the rename is an error, and no settings are written", async () => {
    class CorruptingRename extends MockPlatformRuntime {
      override renameSync(oldPath: string, newPath: string): void {
        super.renameSync(oldPath, newPath);
        if (newPath === STAGED) {
          super.writeFileBytesSync(newPath, mockBuild("corrupted"));
        }
      }
    }
    const runtime = compiled(new CorruptingRename());
    runtime.homedir = () => HOME;

    const { code, out, err } = await setup(runtime, ["claude"]);

    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe(
      `Failed to stage the agent-statusbar binary: ${STAGED} does not hold the bytes just staged\n`,
    );
    expect(runtime.statSync(CLAUDE_SETTINGS)).toBeNull();
    expect(temporaries(runtime)).toEqual([]);
  });

  for (const failing of ["write", "rename"] as const) {
    test(`an injected ${failing} failure leaves no temporary file and writes no settings`, async () => {
      class Failing extends MockPlatformRuntime {
        override writeFileBytesSync(
          filePath: string,
          data: Uint8Array,
          options?: { mode?: number; flag?: "wx" },
        ): void {
          if (
            failing !== "write" ||
            !path.basename(filePath).startsWith(".agent-statusbar.stage-")
          ) {
            super.writeFileBytesSync(filePath, data, options);
            return;
          }
          // A partial write: the temporary file exists, then the disk fills.
          super.writeFileBytesSync(filePath, data.subarray(0, 3), options);
          throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
            code: "ENOSPC",
          });
        }

        override renameSync(oldPath: string, newPath: string): void {
          if (failing === "rename" && newPath === STAGED) {
            throw Object.assign(new Error(`EACCES: permission denied, rename '${oldPath}'`), {
              code: "EACCES",
            });
          }
          super.renameSync(oldPath, newPath);
        }
      }
      const runtime = compiled(new Failing());
      runtime.homedir = () => HOME;

      const { code, err } = await setup(runtime, ["claude"]);

      expect(code).toBe(1);
      expect(err).toStartWith("Failed to stage the agent-statusbar binary: ");
      expect(temporaries(runtime)).toEqual([]);
      expect(runtime.statSync(STAGED)).toBeNull();
      expect(runtime.statSync(CLAUDE_SETTINGS)).toBeNull();
    });
  }

  test("a temporary name another writer already holds fails the staging and is left in place", async () => {
    const foreign = Buffer.from("another writer's file");
    class Collision extends MockPlatformRuntime {
      override writeFileBytesSync(
        filePath: string,
        data: Uint8Array,
        options?: { mode?: number; flag?: "wx" },
      ): void {
        if (
          path.basename(filePath).startsWith(".agent-statusbar.stage-") &&
          options?.flag === "wx"
        ) {
          // Another writer creates the same name first, so the exclusive create below finds it.
          super.writeFileBytesSync(filePath, foreign);
        }
        super.writeFileBytesSync(filePath, data, options);
      }
    }
    const runtime = compiled(new Collision());
    runtime.homedir = () => HOME;

    const { code, err } = await setup(runtime, ["claude"]);

    expect(code).toBe(1);
    expect(err).toStartWith("Failed to stage the agent-statusbar binary: EEXIST: ");
    const left = temporaries(runtime);
    expect(left).toHaveLength(1);
    expect(bytesOf(runtime, path.join(path.dirname(STAGED), left[0]!))).toEqual(foreign);
    expect(runtime.statSync(STAGED)).toBeNull();
    expect(runtime.statSync(CLAUDE_SETTINGS)).toBeNull();
  });

  test("a settings refusal stages nothing", async () => {
    const runtime = compiledMockRuntime(HOME);
    runtime.writeFileSync(CLAUDE_SETTINGS, "{");

    const { code, err } = await setup(runtime, ["claude"]);

    expect(code).toBe(1);
    expect(err).toStartWith("Failed to configure statusLine: Refusing to overwrite");
    expect(runtime.statSync(STAGED)).toBeNull();
  });

  // Keeping an entry setup was asked to configure would leave the provider running no
  // agent-statusbar, so setup refuses.
  for (const { agent, settingsPath, settings, err } of [
    {
      agent: "claude",
      settingsPath: CLAUDE_SETTINGS,
      settings: {
        statusLine: { type: "command", command: "agent-statusbar statusline claude" },
        subagentStatusLine: {
          type: "command",
          command: "agent-statusbar subagent-statusline claude",
        },
      },
      err:
        "Failed to configure statusLine: Refusing to replace a foreign status line: " +
        "statusLine runs agent-statusbar statusline claude, " +
        "a command agent-statusbar's setup does not write. " +
        "Run 'agent-statusbar setup claude --replace-existing' " +
        "(this replaces that status-line command and keeps settings.json.bak)\n",
    },
    {
      agent: "antigravity",
      settingsPath: AGY_SETTINGS,
      settings: { statusLine: { type: "command", command: "ccstatusline" } },
      err:
        "Failed to configure statusLine: Refusing to replace a foreign status line: " +
        "statusLine runs ccstatusline, a command agent-statusbar's setup does not write. " +
        "Run 'agent-statusbar setup antigravity --replace-existing' " +
        "(this replaces that status-line command and keeps settings.json.bak)\n",
    },
  ]) {
    test(`setup ${agent} refuses to keep another tool's entry, writing and staging nothing`, async () => {
      const runtime = compiledMockRuntime(HOME);
      runtime.writeFileSync(settingsPath, JSON.stringify(settings));
      const before = snapshot(runtime);

      const result = await setup(runtime, [agent]);

      expect(result).toEqual({ code: 1, out: "", err });
      expect(snapshot(runtime)).toEqual(before);
    });
  }

  // A settings file setup would change but may not replace is refused before the binary or any
  // mod or plugin file is staged, so the refusal leaves the filesystem as it was.
  const DOTFILES = "/test-home/dotfiles";
  for (const { agent, settingsPath } of [
    { agent: "claude", settingsPath: CLAUDE_SETTINGS },
    { agent: "antigravity", settingsPath: AGY_SETTINGS },
  ]) {
    for (const linked of [false, true]) {
      test(`setup ${agent} refuses ${linked ? "a link to a" : "a"} read-only settings file, writing and staging nothing`, async () => {
        const runtime = compiledMockRuntime(HOME);
        const destination = linked ? `${DOTFILES}/${agent}-settings.json` : settingsPath;
        runtime.writeFileSync(destination, "{}", { mode: 0o400 });
        if (linked) {
          runtime.symlinkSync(destination, settingsPath);
        }
        // Not vacuous: the mock reports the mode the check reads.
        expect(runtime.statSync(settingsPath)?.mode).toBe(0o400);
        const before = snapshot(runtime);

        const result = await setup(runtime, [agent]);

        expect(result).toEqual({
          code: 1,
          out: "",
          err: `Failed to configure statusLine: ${settingsPath} is read-only; agent-statusbar will not replace it\n`,
        });
        expect(snapshot(runtime)).toEqual(before);
      });
    }

    test(`setup ${agent} refuses a settings link that does not resolve, writing and staging nothing`, async () => {
      const runtime = compiledMockRuntime(HOME);
      runtime.symlinkSync(`${DOTFILES}/missing.json`, settingsPath);
      const before = snapshot(runtime);

      const result = await setup(runtime, [agent]);

      expect(result).toEqual({
        code: 1,
        out: "",
        err: `Failed to configure statusLine: ${settingsPath} is a symbolic link that does not resolve\n`,
      });
      expect(snapshot(runtime)).toEqual(before);
    });

    test(`setup ${agent} leaves a read-only settings file that already holds its entries, and succeeds`, async () => {
      const runtime = compiledMockRuntime(HOME);
      expect((await setup(runtime, [agent])).code).toBe(0);
      runtime.writeFileSync(settingsPath, runtime.readFileSync(settingsPath), { mode: 0o400 });
      expect(runtime.statSync(settingsPath)?.mode).toBe(0o400);
      const before = snapshot(runtime);

      const result = await INSTALL_ADAPTERS.find((adapter) => adapter.agent === agent)!.setup(
        {},
        runtime,
      );

      expect(result).toMatchObject({ success: true, changed: false });
      expect(snapshot(runtime)).toEqual(before);
    });
  }

  for (const flags of [[], ["--no-agent-panel"]]) {
    test(`another tool's subagentStatusLine survives setup claude ${flags.join(" ")}, unreported`, async () => {
      const runtime = compiledMockRuntime(HOME);
      const foreign = { type: "command", command: "other-agents" };
      runtime.writeFileSync(CLAUDE_SETTINGS, JSON.stringify({ subagentStatusLine: foreign }));

      const { code, out, err } = await setup(runtime, ["claude", ...flags]);

      expect({ code, err }).toEqual({ code: 0, err: "" });
      expect(out).not.toContain("Preserved");
      const settings = JSON.parse(runtime.readFileSync(CLAUDE_SETTINGS));
      expect(settings.statusLine.command).toBe(`'${STAGED}' statusline claude`);
      expect(settings.subagentStatusLine).toEqual(foreign);
    });
  }

  /** agent-statusbar's own main entry as a flagless `setup claude` on an empty home writes it. */
  const OWN_MAIN = {
    type: "command",
    command: `'${STAGED}' statusline claude`,
    refreshInterval: 10,
    hideVimModeIndicator: true,
  };

  test("--no-agent-panel on an empty home configures only the main entry and preserves nothing", async () => {
    const runtime = compiledMockRuntime(HOME);

    const result = await setup(runtime, ["claude", "--no-agent-panel"]);

    expect(result).toEqual({
      code: 0,
      out:
        `Successfully configured statusLine in ${CLAUDE_SETTINGS}\n` +
        `Command: '${STAGED}' statusline claude\n` +
        `Binary: ${STAGED} (staged)\n` +
        `Not on PATH: call '${STAGED}' directly, or add ${path.dirname(STAGED)} to PATH to run it as agent-statusbar.\n`,
      err: "",
    });
    expect(JSON.parse(runtime.readFileSync(CLAUDE_SETTINGS))).toEqual({ statusLine: OWN_MAIN });
  });

  test("setup antigravity stages plugin.json as the repository's, and the skill with each command span running the staged binary", async () => {
    // A space in the home, so the staged path stays one shell word only when quoted.
    const home = "/test home";
    const staged = `${home}/.local/share/agent-statusbar/bin/agent-statusbar`;
    const pluginDir = `${home}/.gemini/config/plugins/agent-statusbar`;
    const skill = path.join("skills", "agent-statusbar", "SKILL.md");
    const bundled = path.join(REPOSITORY, "plugins", "antigravity");
    const runtime = compiledMockRuntime(home);

    const first = await setup(runtime, ["antigravity"]);

    expect(first.code).toBe(0);
    expect(first.out).toContain(
      `Command: '${staged}' statusline antigravity\nBinary: ${staged} (staged)\nPlugin files: ${pluginDir} (staged)\n`,
    );
    expect(runtime.readFileSync(path.join(pluginDir, "plugin.json"))).toBe(
      fs.readFileSync(path.join(bundled, "plugin.json"), "utf8"),
    );
    const bareSkill = fs.readFileSync(path.join(bundled, skill), "utf8");
    expect(bareSkill).toContain("`agent-statusbar doctor`");
    expect(runtime.readFileSync(path.join(pluginDir, skill))).toBe(
      bareSkill.replaceAll("`agent-statusbar ", `\`'${staged}' `),
    );
    for (const file of ["plugin.json", skill]) {
      const target = path.join(pluginDir, file);
      expect(runtime.statSync(target)?.mode).toBe(0o644);
      expect(temporaries(runtime, path.dirname(target))).toEqual([]);
    }
    expect(
      JSON.parse(runtime.readFileSync(`${home}/.gemini/antigravity-cli/settings.json`)).statusLine
        .command,
    ).toBe(`'${staged}' statusline antigravity`);

    const rerun = await setup(runtime, ["antigravity"]);
    expect(rerun.out).toContain(
      `Binary: ${staged} (already current)\nPlugin files: ${pluginDir} (already current)\n`,
    );
  });

  test("setup claude stages the mod byte-identical to the repository's, but for the file naming the staged binary", async () => {
    const runtime = compiledMockRuntime(HOME);
    const MOD_DIR = `${HOME}/.claude/skills/agent-statusbar`;

    const first = await setup(runtime, ["claude"]);

    expect(first.code).toBe(0);
    expect(first.out).toContain(`Binary: ${STAGED} (staged)\nMod: ${MOD_DIR} (staged)\n`);
    for (const file of [
      path.join(".claude-plugin", "plugin.json"),
      path.join("hooks", "hooks.json"),
      path.join("hooks", "register.ts"),
    ]) {
      const staged = path.join(MOD_DIR, file);
      expect({
        file,
        same: bytesOf(runtime, staged).equals(
          fs.readFileSync(path.join(REPOSITORY, "plugins", "claude", file)),
        ),
      }).toEqual({ file, same: true });
      expect(runtime.statSync(staged)?.mode).toBe(0o644);
      expect(temporaries(runtime, path.dirname(staged))).toEqual([]);
    }
    // The repository's copy names a test double; the staged one, the binary setup staged.
    expect(runtime.readFileSync(path.join(MOD_DIR, "hooks", "staged-binary.ts"))).toContain(
      `export const STAGED_BINARY = ${JSON.stringify(STAGED)};`,
    );
    expect(runtime.statSync(path.join(MOD_DIR, "tests", "agentRow.test.ts"))).toBeNull();

    const rerun = await setup(runtime, ["claude"]);
    expect(rerun.out).toContain(
      `Binary: ${STAGED} (already current)\nMod: ${MOD_DIR} (already current)\n`,
    );
  });

  test("from source, setup and setup claude refuse with the build step, and change no file", async () => {
    const runtime = new MockPlatformRuntime({
      env: { AGENT_STATUSBAR_CONFIG: "/test-home/config.toml" },
    });
    runtime.homedir = () => HOME;
    runtime.writeFileSync(CLAUDE_SETTINGS, '{"theme":"dark"}');
    runtime.writeFileSync(AGY_SETTINGS, "{}");
    runtime.writeFileSync("/test-home/config.toml", '[layout]\nlines = [["model"]]\n');
    const before = snapshot(runtime);
    expect(Object.keys(before).length).toBeGreaterThan(3);

    for (const [args, agent] of [
      [[], "antigravity"],
      [["claude"], "claude"],
    ] as const) {
      const { code, out, err } = await setup(runtime, [...args]);
      expect({ args, code, out, err }).toEqual({
        args,
        code: 1,
        out: "",
        err:
          "error: setup stages the compiled agent-statusbar binary, and this is running from source; " +
          `build it first: 'bun run build' then 'dist/agent-statusbar setup ${agent}'\n`,
      });
      expect(snapshot(runtime)).toEqual(before);
    }

    // The refusal is the command's alone. Called directly, the adapter still cannot stage Bun
    // itself: staging the running binary fails from source, before any settings are written.
    for (const adapter of INSTALL_ADAPTERS) {
      const result = await adapter.setup({}, runtime);
      expect({
        agent: adapter.agent,
        success: result.success,
        stageFailure: result.stageFailure,
        error: result.error,
      }).toEqual({
        agent: adapter.agent,
        success: false,
        stageFailure: "the agent-statusbar binary",
        error: "setup stages the compiled agent-statusbar binary, and this is running from source",
      });
    }
    expect(snapshot(runtime)).toEqual(before);
  });

  test("a real executable running from the staged path is replaced by new bytes, leaving no temporary file", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-stage-home-"));
    const builds = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-stage-builds-"));
    let running: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const sleep = fs.readFileSync("/bin/sleep");
      const first = path.join(builds, "first");
      const second = path.join(builds, "second");
      const secondBytes = Buffer.concat([sleep, Buffer.from("agent-statusbar build B")]);
      fs.writeFileSync(first, sleep, { mode: 0o755 });
      fs.writeFileSync(second, secondBytes, { mode: 0o755 });
      const base = hostRuntime();
      const runningFrom = (executable: string): PlatformRuntime =>
        withRuntime(base, {
          homedir: () => home,
          compiledExecutablePath: () => executable,
          env: (name) =>
            name === "AGENT_STATUSBAR_CONFIG" ? path.join(home, "config.toml") : base.env(name),
        });
      const staged = path.join(
        home,
        ".local",
        "share",
        "agent-statusbar",
        "bin",
        "agent-statusbar",
      );

      const mod = path.join(home, ".claude", "skills", "agent-statusbar");
      const firstSetup = await claudeInstall.setup({}, runningFrom(first));
      expect(firstSetup.staged).toEqual([
        { label: "Binary", path: staged, outcome: "staged" },
        { label: "Mod", path: mod, outcome: "staged" },
      ]);
      expect(fs.statSync(staged).mode & 0o777).toBe(0o755);

      running = Bun.spawn([staged, "30"], { stdio: ["ignore", "ignore", "ignore"] });
      expect(running.exitCode).toBeNull();
      const executing = fs.statSync(staged).ino;

      const secondSetup = await claudeInstall.setup({}, runningFrom(second));
      expect(secondSetup.success).toBe(true);
      // The mod names the staged path, not the bytes there, so a new build leaves it as it is.
      expect(secondSetup.staged).toEqual([
        { label: "Binary", path: staged, outcome: "staged" },
        { label: "Mod", path: mod, outcome: "already current" },
      ]);
      expect(fs.readFileSync(staged).equals(secondBytes)).toBe(true);
      expect(fs.readdirSync(path.dirname(staged))).toEqual(["agent-statusbar"]);
      // The old copy is still running: the rename replaced the name, not the file it executes,
      // so the name now points at a new file. Writing over the target in place would keep it.
      expect(fs.statSync(staged).ino).not.toBe(executing);
      expect(running.exitCode).toBeNull();
      expect(stageRunningBinary(runningFrom(second)).outcome).toBe("already current");
    } finally {
      running?.kill();
      await running?.exited;
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(builds, { recursive: true, force: true });
    }
  });

  test("real filesystem: symlinked legacy Antigravity plugin dir and leaf symlinks fail non-fixably without traversing", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-legacy-sym-home-"));
    const builds = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-legacy-sym-builds-"));
    try {
      const exe = path.join(builds, "agent-statusbar");
      fs.writeFileSync(exe, mockBuild("A"), { mode: 0o755 });
      const base = hostRuntime();
      const runtime = withRuntime(base, {
        homedir: () => home,
        compiledExecutablePath: () => exe,
        env: (name) =>
          name === "AGENT_STATUSBAR_CONFIG" ? path.join(home, "config.toml") : base.env(name),
      });

      const first = await antigravityInstall.setup({}, runtime);
      expect(first.success).toBe(true);

      const currentDir = path.join(home, ".gemini", "config", "plugins", "agent-statusbar");
      const legacyDir = path.join(home, ".gemini", "antigravity-cli", "plugins", "agent-statusbar");
      fs.mkdirSync(path.dirname(legacyDir), { recursive: true });
      fs.symlinkSync(currentDir, legacyDir);

      // Intermediate symlink at legacyDir is caught with lstatSync before descending into it.
      const rootDiag = await diagnoseInstallation(runtime);
      const rootCheck = rootDiag.checks.find(({ name }) => name === "Antigravity Plugin Files");
      expect(rootCheck?.status).toBe("fail");
      expect(rootCheck?.fixable).toBeUndefined();
      expect(rootCheck?.details).toContain(`${legacyDir} is a symbolic link`);

      // Re-running setup never traverses the symlinked legacy dir into currentDir.
      const second = await antigravityInstall.setup({}, runtime);
      expect(second.success).toBe(true);
      expect(fs.existsSync(path.join(currentDir, "plugin.json"))).toBe(true);
      expect(fs.lstatSync(legacyDir).isSymbolicLink()).toBe(true);

      // Replace legacy root symlink with a real dir holding a symlinked skills/ subdir.
      fs.unlinkSync(legacyDir);
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.symlinkSync(path.join(currentDir, "skills"), path.join(legacyDir, "skills"));

      const subDiag = await diagnoseInstallation(runtime);
      const subCheck = subDiag.checks.find(({ name }) => name === "Antigravity Plugin Files");
      expect(subCheck?.status).toBe("fail");
      expect(subCheck?.fixable).toBeUndefined();
      expect(subCheck?.details).toContain(`${path.join(legacyDir, "skills")} is a symbolic link`);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(builds, { recursive: true, force: true });
    }
  });
});
