import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { runCli } from "../../src/commands";
import {
  INSTALL_ADAPTERS,
  antigravityInstall,
  claudeInstall,
  diagnoseInstallation,
  repairInstallation,
  uninstallInstallation,
} from "../../src/install/installer";
import type { DiagnosticCheck } from "../../src/install/types";
import { withRuntime } from "../../src/platform/platformRuntime";
import type { PlatformRuntime } from "../../src/platform/platformRuntime";
import { DoctorCommand } from "../../src/commands/doctor";
import { SetupCommand } from "../../src/commands/setup";
import type { CliCommand } from "../../src/commands/types";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { pluginFiles } from "../../src/install/pluginFiles";
import {
  compiled,
  compiledMockRuntime,
  hooksCheckOf,
  hostRuntime,
  mockBuild,
  settingsCheckOf,
  uninstallOf,
} from "../helpers/installFixtures";

/** The name of the check the diagnosis carries only when some provider runs agent-statusbar's own. */
const STAGED_BINARY_CHECK = "Staged agent-statusbar Binary";

/** Write `text` to `file`, creating its parent directories. */
function writeSettings(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

describe("install adapter setup", () => {
  let tmpDir: string;
  /** Antigravity's own settings file under `tmpDir`. */
  let settingsPath: string;
  /** Claude's own settings file under `tmpDir`. */
  let claudeSettingsPath: string;
  /** The real adapter, with `tmpDir` as its home directory. */
  let runtime: PlatformRuntime;
  let stagedBinary: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-installer-test-"));
    runtime = withRuntime(hostRuntime(), { homedir: () => tmpDir });
    settingsPath = antigravityInstall.settingsPath(runtime)!;
    claudeSettingsPath = claudeInstall.settingsPath(runtime)!;
    stagedBinary = path.join(
      tmpDir,
      ".local",
      "share",
      "agent-statusbar",
      "bin",
      "agent-statusbar",
    );
    // Claude setup reads the agent-statusbar config to derive the native Vim indicator; keep the CLI
    // tests off the developer's real one.
    process.env.AGENT_STATUSBAR_CONFIG = path.join(tmpDir, "config.toml");
  });

  afterEach(() => {
    delete process.env.AGENT_STATUSBAR_CONFIG;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // A temporary directory that cannot be removed is left behind.
    }
  });

  /** {@link runtime} as a compiled agent-statusbar running a fake build written under `tmpDir`. */
  function compiledRuntime(): PlatformRuntime {
    const build = path.join(tmpDir, "build", "agent-statusbar");
    fs.mkdirSync(path.dirname(build), { recursive: true });
    fs.writeFileSync(build, "#!/bin/sh\necho build\n", { mode: 0o755 });
    return withRuntime(runtime, { compiledExecutablePath: () => build });
  }

  test("CLI setup subcommand stages the binary and configures settings.json", async () => {
    let stdoutData = "";
    const code = await runCli(["setup"], {
      runtime: compiledRuntime(),
      stdout: (chunk: string) => {
        stdoutData += chunk;
      },
    });
    expect(code).toBe(0);
    expect(stdoutData).toContain("Successfully configured statusLine");
    expect(stdoutData).toContain(`Binary: ${stagedBinary} (staged)\n`);

    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    expect(parsed.statusLine.command).toBe(`'${stagedBinary}' statusline antigravity`);
    expect(fs.readFileSync(stagedBinary, "utf8")).toBe("#!/bin/sh\necho build\n");
  });

  test("CLI setup --agent=claude configures the status line and stages the mod, both running the staged binary", async () => {
    let stdoutData = "";
    const code = await runCli(["setup", "--agent", "claude"], {
      runtime: compiledRuntime(),
      stdout: (chunk: string) => {
        stdoutData += chunk;
      },
    });
    expect(code).toBe(0);
    expect(stdoutData).toContain("Successfully configured statusLine");

    const parsed = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
    expect(parsed.statusLine).toEqual({
      type: "command",
      command: `'${stagedBinary}' statusline claude`,
      refreshInterval: 10,
      // The default preset draws `vim` at every width, so the native indicator is hidden.
      hideVimModeIndicator: true,
    });
    // The agent-panel row is the mod's, so setup writes no `subagentStatusLine`.
    expect(parsed).not.toHaveProperty("subagentStatusLine");
    const mod = path.join(tmpDir, ".claude", "skills", "agent-statusbar");
    expect(stdoutData).toContain(`Mod: ${mod} (staged)\n`);
    expect(fs.readFileSync(path.join(mod, "hooks", "staged-binary.ts"), "utf8")).toContain(
      `export const STAGED_BINARY = ${JSON.stringify(stagedBinary)};`,
    );
  });

  test("Claude setup refuses a custom main command unless replacement is explicit, and never takes another tool's subagentStatusLine", async () => {
    writeSettings(
      claudeSettingsPath,
      JSON.stringify({
        statusLine: { type: "command", command: "custom-main", refreshInterval: 12 },
        subagentStatusLine: { type: "command", command: "custom-agents" },
      }),
    );

    const before = fs.readFileSync(claudeSettingsPath, "utf8");
    const refused = await claudeInstall.setup({}, compiledRuntime());
    expect(refused.success).toBe(false);
    expect(refused.preserved).toEqual([{ key: "statusLine", command: "custom-main" }]);
    expect(refused.changed).toBe(false);
    expect(fs.readFileSync(claudeSettingsPath, "utf8")).toBe(before);
    expect(fs.existsSync(`${claudeSettingsPath}.bak`)).toBe(false);

    const replaced = await claudeInstall.setup({ replaceExisting: true }, compiledRuntime());
    const parsed = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
    expect(replaced.changed).toBe(true);
    expect(parsed.statusLine.command).toBe(`'${stagedBinary}' statusline claude`);
    expect(parsed.statusLine.refreshInterval).toBe(12);
    expect(parsed.subagentStatusLine).toEqual({ type: "command", command: "custom-agents" });
  });

  const run = async (args: Array<string>) => {
    let out = "";
    const code = await runCli(["setup", "claude", ...args], {
      runtime: compiledRuntime(),
      stdout: (chunk) => (out += chunk),
      stderr: (chunk) => (out += chunk),
    });
    return { code, out };
  };

  test("--no-agent-panel removes a staged mod, leaving what else its directory holds, and setup stages it again", async () => {
    const mod = path.join(tmpDir, ".claude", "skills", "agent-statusbar");
    expect((await run([])).out).toContain(`Mod: ${mod} (staged)\n`);
    const removed = await run(["--no-agent-panel"]);
    expect(removed).toEqual({ code: 0, out: expect.stringContaining(`Mod: ${mod} (removed)\n`) });
    expect(fs.existsSync(mod)).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".claude", "skills"))).toBe(true);
    // Nothing left to remove: no line.
    expect((await run(["--no-agent-panel"])).out).not.toContain("Mod:");

    expect((await run([])).out).toContain(`Mod: ${mod} (staged)\n`);
    fs.writeFileSync(path.join(mod, "SKILL.md"), "the user's own\n");
    expect((await run(["--no-agent-panel"])).out).toContain(`Mod: ${mod} (removed)\n`);
    expect(fs.readdirSync(mod)).toEqual(["SKILL.md"]);
  });

  test("CLI rejects unknown flags and invalid numeric options", async () => {
    let stderr = "";
    expect(
      await runCli(["setup", "claude", "--refresh-interval", "0"], {
        stderr: (s) => (stderr += s),
      }),
    ).toBe(1);
    expect(stderr).toContain("at least 1");
    stderr = "";
    expect(await runCli(["setup", "claude", "--mystery"], { stderr: (s) => (stderr += s) })).toBe(
      1,
    );
    expect(stderr).toContain("unknown setup argument");
  });

  test("replaces the settings file with a new inode on a real filesystem, never rewriting it in place", async () => {
    // An in-place write keeps the inode and can truncate the file mid-write; a rename of a
    // sibling temporary file swaps in a new inode whole.
    writeSettings(settingsPath, JSON.stringify({ model: "keep me" }));
    fs.chmodSync(settingsPath, 0o644);
    const before = fs.statSync(settingsPath).ino;

    const result = await antigravityInstall.setup({}, compiledRuntime());

    expect(result.success).toBe(true);
    expect(result.changed).toBe(true);
    expect(fs.statSync(settingsPath).ino).not.toBe(before);
    expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(settingsPath, "utf8")).model).toBe("keep me");
    expect(
      fs
        .readdirSync(path.dirname(settingsPath))
        .filter((name) => name.startsWith(".agent-statusbar.stage-")),
    ).toEqual([]);
  });

  test("executes a shell-sensitive staged binary path as one command argument", async () => {
    const home = path.join(tmpDir, "agent'statusbar; printf injected");
    // The build setup runs from, and so stages: a script that prints its first argument.
    const build = path.join(tmpDir, "build", "agent-statusbar");
    fs.mkdirSync(path.dirname(build), { recursive: true });
    fs.writeFileSync(build, '#!/bin/sh\nprintf "argument=%s\\n" "$1"\n', { mode: 0o755 });

    const result = await antigravityInstall.setup(
      {},
      withRuntime(runtime, { homedir: () => home, compiledExecutablePath: () => build }),
    );
    const execution = spawnSync("/bin/sh", ["-c", result.command], { encoding: "utf8" });

    expect(result.success).toBe(true);
    expect(execution.status).toBe(0);
    expect(execution.stdout).toBe("argument=statusline\n");
  });

  test("rejects a staged binary path with a line break without changing settings", async () => {
    for (const adapter of INSTALL_ADAPTERS) {
      const mockRuntime = new MockPlatformRuntime();
      mockRuntime.homedir = () => "/tmp/agent-statusbar\nprintf injected";
      const settings = adapter.settingsPath(mockRuntime)!;

      const result = await adapter.setup({}, compiled(mockRuntime));

      expect({ agent: adapter.agent, success: result.success }).toEqual({
        agent: adapter.agent,
        success: false,
      });
      expect(result.error).toContain("must not contain line breaks");
      expect(mockRuntime.statSync(settings)).toBeNull();
      expect(mockRuntime.statSync("/tmp/agent-statusbar\nprintf injected")).toBeNull();
    }
  });

  test("stacking is off by default and --no-stack-with-default clears an existing opt-in", async () => {
    await antigravityInstall.setup({ stackWithDefault: true }, compiledRuntime());

    // Omitting the option leaves whatever is on disk alone rather than silently flipping it.
    await antigravityInstall.setup({ padding: 1 }, compiledRuntime());
    expect(JSON.parse(fs.readFileSync(settingsPath, "utf8")).statusLine.stack_with_default).toBe(
      true,
    );

    await antigravityInstall.setup({ stackWithDefault: false }, compiledRuntime());
    const cleared = JSON.parse(fs.readFileSync(settingsPath, "utf8")).statusLine;
    expect(cleared.stack_with_default).toBeUndefined();
    // Unmanaged keys set by an earlier run survive.
    expect(cleared.padding).toBe(1);
  });
});

function homedRuntime(home: string): MockPlatformRuntime {
  return compiledMockRuntime(home);
}

describe("settings inspectors", () => {
  const AGY_SETTINGS = "/test-home/.gemini/antigravity-cli/settings.json";
  const CLAUDE_SETTINGS = "/test-home/.claude/settings.json";
  const REPLACE_EXISTING =
    "Run 'agent-statusbar setup claude --replace-existing' (this replaces that status-line command and keeps settings.json.bak)";

  class ExistsRecordingRuntime extends MockPlatformRuntime {
    readonly probed: Array<string> = [];

    override statSync(filePath: string): ReturnType<MockPlatformRuntime["statSync"]> {
      this.probed.push(filePath);
      return super.statSync(filePath);
    }
  }

  const HOME_REMEDY = "Set HOME to your home directory, then rerun 'agent-statusbar doctor'";
  // Even a settings file under CLAUDE_CONFIG_DIR cannot get past it: the staged binary every command
  // runs is under HOME too.
  const NO_HOME = "Home directory is unavailable; set HOME";

  test("empty home never probes an empty path and only offers viable recovery", async () => {
    const runtime = new ExistsRecordingRuntime();
    runtime.homedir = () => "";

    const claudeCheck = await settingsCheckOf(claudeInstall, runtime);
    const antigravityCheck = await settingsCheckOf(antigravityInstall, runtime);
    // The whole-install diagnosis also runs Claude's hooks check, which reads the project layers
    // under the absolute working directory. Under an empty home every path would be relative.
    const diagnosed = runtime.probed.splice(0);
    expect(diagnosed.filter((probed) => !path.isAbsolute(probed))).toEqual([]);
    const antigravitySetup = await antigravityInstall.setup({}, compiled(runtime));
    const claudeSetup = await claudeInstall.setup({}, compiled(runtime));
    // Claude's settings file is under CLAUDE_CONFIG_DIR, not the missing home.
    const configured = new ExistsRecordingRuntime({ env: { CLAUDE_CONFIG_DIR: "/alt/claude" } });
    configured.homedir = () => "";
    const configuredSetup = await claudeInstall.setup({}, compiled(configured));

    // Doctor's checks carry setup's own refusal, with the remedy only the user can apply.
    expect(claudeCheck).toEqual({
      name: "Claude Code Status Lines",
      status: "fail",
      details: NO_HOME,
      remedy: HOME_REMEDY,
    });
    expect(antigravityCheck).toEqual({
      name: "Antigravity CLI Settings",
      status: "fail",
      details: NO_HOME,
      remedy: HOME_REMEDY,
    });
    expect(antigravitySetup).toEqual({
      success: false,
      settingsPath: "",
      backupPath: "",
      command: "",
      changed: false,
      error: NO_HOME,
    });
    expect(claudeSetup).toEqual(antigravitySetup);
    // The settings file resolves without the home, so this refusal is about the staged binary
    // alone and still reports the file it would have written.
    expect(configuredSetup).toEqual({
      success: false,
      settingsPath: "/alt/claude/settings.json",
      backupPath: "/alt/claude/settings.json.bak",
      command: "",
      changed: false,
      error: NO_HOME,
    });
    // Every refusal comes before any file is probed, so no relative path is ever touched.
    expect(runtime.probed).toEqual([]);
    expect(configured.probed).toEqual([]);

    const messages = [
      claudeCheck.details,
      claudeCheck.remedy,
      antigravityCheck.details,
      antigravityCheck.remedy,
      antigravitySetup.error,
      claudeSetup.error,
      configuredSetup.error,
    ].filter((message): message is string => message !== undefined);
    expect(messages).not.toContain("Not found at ");
    for (const message of messages) {
      expect(message).not.toMatch(/\b(?:at|Repair)\s*(?:$|before\b)/);
    }
  });

  const STAGED = "/test-home/.local/share/agent-statusbar/bin/agent-statusbar";
  const OWN_AGY_COMMAND = `'${STAGED}' statusline antigravity`;
  const FOREIGN_AGY_REMEDY =
    "Run 'agent-statusbar setup antigravity --replace-existing' (this replaces that status-line command and keeps settings.json.bak)";
  const AGY_DRIFT_REMEDY =
    "Run 'agent-statusbar setup antigravity' or 'agent-statusbar doctor --fix'";
  for (const [label, extra, before] of [
    ["absent", {}, "absent"],
    ["a non-boolean", { enabled: "false" }, '"false"'],
  ] as const) {
    test(`agent-statusbar's own Antigravity status line with ${label} enabled warns, and is fixable`, async () => {
      const runtime = homedRuntime("/test-home");
      runtime.writeFileSync(
        AGY_SETTINGS,
        JSON.stringify({ statusLine: { type: "command", command: OWN_AGY_COMMAND, ...extra } }),
      );

      expect(await settingsCheckOf(antigravityInstall, runtime)).toEqual({
        name: "Antigravity CLI Settings",
        status: "warn",
        details: `setup would write statusLine.enabled (${before} → true) in ${AGY_SETTINGS}`,
        remedy: AGY_DRIFT_REMEDY,
        fixable: true,
      });
    });
  }

  for (const [label, statusLine] of [
    ["another command", { type: "command", command: "ccstatusline", enabled: false }],
    ["agent-statusbar at a non-default path", { command: "'/opt/agent-statusbar' statusline" }],
  ] as const) {
    test(`a foreign Antigravity status line (${label}) warns, naming it, and is not fixable`, async () => {
      const runtime = homedRuntime("/test-home");
      runtime.writeFileSync(AGY_SETTINGS, JSON.stringify({ statusLine }));

      expect(await settingsCheckOf(antigravityInstall, runtime)).toEqual({
        name: "Antigravity CLI Settings",
        status: "warn",
        details: `statusLine runs ${statusLine.command}, a command agent-statusbar's setup does not write`,
        remedy: FOREIGN_AGY_REMEDY,
      });
    });
  }

  describe("Antigravity setup refuses a foreign status line", () => {
    const FOREIGN = '{"statusLine":{"type":"command","command":"ccstatusline"}}';

    test("refuses a foreign Antigravity line whatever its type", async () => {
      for (const statusLine of [
        { command: "ccstatusline" },
        { type: "other", command: "ccstatusline" },
        { command: 42 },
      ]) {
        const body = JSON.stringify({ statusLine });
        const runtime = homedRuntime("/test-home");
        runtime.writeFileSync(AGY_SETTINGS, body);

        const result = await antigravityInstall.setup({}, runtime);

        expect({ body, success: result.success, changed: result.changed }).toEqual({
          body,
          success: false,
          changed: false,
        });
        expect(result.preserved).toEqual([
          { key: "statusLine", command: String(statusLine.command) },
        ]);
        expect(runtime.readFileSync(AGY_SETTINGS)).toBe(body);
        expect(runtime.statSync(`${AGY_SETTINGS}.bak`)).toBeNull();
      }
    });

    test("--replace-existing takes a foreign line over and keeps the original bytes", async () => {
      const direct = homedRuntime("/test-home");
      direct.writeFileSync(AGY_SETTINGS, FOREIGN);
      const result = await antigravityInstall.setup({ replaceExisting: true }, direct);
      expect(result.success).toBe(true);
      expect(result.changed).toBe(true);
      expect(JSON.parse(direct.readFileSync(AGY_SETTINGS)).statusLine).toEqual({
        type: "command",
        command: OWN_AGY_COMMAND,
        enabled: true,
      });
      expect(direct.readFileSync(`${AGY_SETTINGS}.bak`)).toBe(FOREIGN);

      const cli = homedRuntime("/test-home");
      cli.writeFileSync(AGY_SETTINGS, FOREIGN);
      const code = await new SetupCommand().execute({
        args: ["antigravity", "--replace-existing"],
        runtime: cli,
        stdout: () => {},
        stderr: () => {},
      });
      expect(code).toBe(0);
      expect(JSON.parse(cli.readFileSync(AGY_SETTINGS)).statusLine.command).toBe(OWN_AGY_COMMAND);
      expect(cli.readFileSync(`${AGY_SETTINGS}.bak`)).toBe(FOREIGN);
    });

    test("still writes agent-statusbar's own line, a missing one, and an empty command", async () => {
      for (const body of [
        undefined,
        "{}",
        JSON.stringify({
          statusLine: { type: "command", command: OWN_AGY_COMMAND, enabled: false },
        }),
        JSON.stringify({ statusLine: { type: "command", command: "" } }),
        JSON.stringify({ statusLine: "x" }),
      ]) {
        const runtime = homedRuntime("/test-home");
        if (body !== undefined) {
          runtime.writeFileSync(AGY_SETTINGS, body);
        }

        const result = await antigravityInstall.setup({}, runtime);

        expect({ body, success: result.success }).toEqual({ body, success: true });
        expect(JSON.parse(runtime.readFileSync(AGY_SETTINGS)).statusLine).toEqual({
          type: "command",
          command: OWN_AGY_COMMAND,
          enabled: true,
        });
        // An existing file is backed up even when what it held was not an entry; one that already
        // held agent-statusbar's own entry is not, so no backup appears.
        if (body === undefined || body.includes(OWN_AGY_COMMAND)) {
          expect(runtime.statSync(`${AGY_SETTINGS}.bak`)).toBeNull();
        } else {
          expect(runtime.readFileSync(`${AGY_SETTINGS}.bak`)).toBe(body);
        }
      }
    });
  });

  /** `{}` behind a UTF-8 BOM, as an editor that writes one saves an empty settings file. */
  const BOM_EMPTY_OBJECT = new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]);

  for (const [adapter, relativeFile] of [
    [antigravityInstall, ".gemini/antigravity-cli/settings.json"],
    [claudeInstall, ".claude/settings.json"],
  ] as const) {
    test(`${adapter.agent} settings behind a UTF-8 BOM are repaired, without the BOM, and backed up byte for byte, in the mock`, async () => {
      const home = "/test-home";
      const runtime = homedRuntime(home);
      const file = path.join(home, relativeFile);
      runtime.mkdirSync(path.dirname(file), { recursive: true });
      runtime.writeFileBytesSync(file, BOM_EMPTY_OBJECT);
      const bytesOf = (filePath: string) => [
        ...runtime.readFileRangeBytes(filePath, 0, runtime.statSync(filePath)?.size ?? 0),
      ];

      const diagnosis = await diagnoseInstallation(runtime);
      const check = await settingsCheckOf(adapter, runtime);
      const outcome = (await repairInstallation(diagnosis, adapter.agent)).find(
        (candidate) => "agent" in candidate && candidate.agent === adapter.agent,
      );

      // agent-statusbar is not set up for the agent, so the check is not fixable; named, it is repaired.
      expect({ status: check.status, fixable: check.fixable }).toEqual({
        status: "warn",
        fixable: undefined,
      });
      // Claude's repair of a file with no main entry also stages the mod, as setup would.
      expect(outcome).toMatchObject({
        kind: "configured",
        agent: adapter.agent,
        settingsPath: file,
      });
      const rewritten = bytesOf(file);
      expect(rewritten[0]).not.toBe(0xef);
      expect(JSON.parse(Buffer.from(rewritten).toString("utf8"))).toBeObject();
      expect(bytesOf(`${file}.bak`)).toEqual([...BOM_EMPTY_OBJECT]);
    });
  }

  test("settings whose bytes come back short are not backed up and not overwritten", async () => {
    // `readFileRangeBytes` fails open with an empty view; a backup of that would be no backup.
    class ShortRead extends MockPlatformRuntime {
      override readFileRangeBytes(filePath: string, start: number, length: number): Uint8Array {
        if (filePath === CLAUDE_SETTINGS) {
          return new Uint8Array();
        }
        return super.readFileRangeBytes(filePath, start, length);
      }
    }
    const runtime = compiled(new ShortRead());
    runtime.homedir = () => "/test-home";
    runtime.writeFileSync(CLAUDE_SETTINGS, "{}");

    const outcome = await claudeInstall.setup({}, runtime);

    expect(outcome.success).toBe(false);
    expect(outcome.error).toBe(`Could not read ${CLAUDE_SETTINGS} to back it up: got 0 of 2 bytes`);
    expect(runtime.readFileSync(CLAUDE_SETTINGS)).toBe("{}");
    expect(runtime.statSync(`${CLAUDE_SETTINGS}.bak`)).toBeNull();
  });

  describe("an old bare agent-statusbar command is foreign", () => {
    const OLD = {
      statusLine: { type: "command", command: "agent-statusbar statusline claude" },
      subagentStatusLine: {
        type: "command",
        command: "agent-statusbar subagent-statusline claude",
      },
    };

    test("doctor reports it as foreign and not as agent-statusbar's, so no staged-binary check follows", async () => {
      const runtime = homedRuntime("/test-home");
      runtime.writeFileSync(CLAUDE_SETTINGS, JSON.stringify(OLD));

      const diagnosis = await diagnoseInstallation(runtime);

      expect(await settingsCheckOf(claudeInstall, runtime)).toEqual({
        name: "Claude Code Status Lines",
        status: "warn",
        details:
          "main=custom (agent-statusbar statusline claude), refresh=event-only, native-vim=shown",
        remedy: REPLACE_EXISTING,
      });
      expect(diagnosis.checks.map(({ name }) => name)).not.toContain(STAGED_BINARY_CHECK);
    });
  });
});

describe("install adapters", () => {
  test("each adapter owns its settings path, and has none without a home directory", () => {
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "/test-home";
    expect(antigravityInstall.settingsPath(runtime)).toBe(
      "/test-home/.gemini/antigravity-cli/settings.json",
    );
    expect(claudeInstall.settingsPath(runtime)).toBe("/test-home/.claude/settings.json");

    runtime.homedir = () => "";
    for (const adapter of INSTALL_ADAPTERS) {
      expect(adapter.settingsPath(runtime)).toBeNull();
    }
  });
});

async function run(
  command: CliCommand,
  args: Array<string>,
  runtime: PlatformRuntime,
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await command.execute({
    args,
    runtime,
    stdout: (chunk) => (out += chunk),
    stderr: (chunk) => (err += chunk),
  });
  return { code, out, err };
}

/**
 * Claude Code reads its user settings from `$CLAUDE_CONFIG_DIR/settings.json` when that is set, so
 * setup, doctor and uninstall target that file; unset or blank, they keep `~/.claude/settings.json`.
 */
describe("Claude's settings follow CLAUDE_CONFIG_DIR", () => {
  const HOME = "/test-home";
  const WORK = "/work";
  const ALT = "/alt/claude";
  const ALT_SETTINGS = "/alt/claude/settings.json";
  const HOME_SETTINGS = "/test-home/.claude/settings.json";
  const STAGED = "/test-home/.local/share/agent-statusbar/bin/agent-statusbar";
  const OWN_MAIN = `'${STAGED}' statusline claude`;

  /**
   * A compiled agent-statusbar in {@link WORK} whose environment sets `CLAUDE_CONFIG_DIR` to `value`, or
   * leaves it unset for `null`.
   */
  function configured(value: string | null = ALT, home = HOME): MockPlatformRuntime {
    return compiledMockRuntime(home, mockBuild("A"), {
      env: {
        CLAUDE_CONFIG_DIR: value ?? undefined,
        AGENT_STATUSBAR_CONFIG: "/test-home/config.toml",
      },
      cwd: WORK,
    });
  }

  test("the settings file is settings.json inside the directory, resolved against the cwd with no ~ expansion", () => {
    const cases = {
      [ALT]: ALT_SETTINGS,
      "  /alt/claude  ": ALT_SETTINGS,
      cfg: "/work/cfg/settings.json",
      "../up": "/up/settings.json",
      "~/alt": "/work/~/alt/settings.json",
      "~": "/work/~/settings.json",
    };
    for (const [value, expected] of Object.entries(cases)) {
      expect({ value, path: claudeInstall.settingsPath(configured(value)) }).toEqual({
        value,
        path: expected,
      });
    }
  });

  test("Antigravity's settings path ignores CLAUDE_CONFIG_DIR", () => {
    expect(antigravityInstall.settingsPath(configured())).toBe(
      "/test-home/.gemini/antigravity-cli/settings.json",
    );
  });

  test("doctor reports the status line from $CLAUDE_CONFIG_DIR/settings.json, and not the home's", async () => {
    const homeInstalled = configured(null);
    expect((await run(new SetupCommand(), ["claude"], homeInstalled)).code).toBe(0);
    expect(JSON.parse(homeInstalled.readFileSync(HOME_SETTINGS)).statusLine.command).toBe(OWN_MAIN);
    homeInstalled.setEnv("CLAUDE_CONFIG_DIR", ALT);

    const missing = await settingsCheckOf(claudeInstall, homeInstalled);
    expect(missing.status).toBe("warn");
    expect(missing.details).toBe(
      `main=missing, refresh=event-only, native-vim=shown; Not found at ${ALT_SETTINGS}; setup would create it with statusLine`,
    );
    const doctor = await run(new DoctorCommand(), [], homeInstalled);
    expect(doctor.out).toContain(ALT_SETTINGS);
    expect(doctor.out).not.toContain(HOME_SETTINGS);

    const altInstalled = configured();
    expect((await run(new SetupCommand(), ["claude"], altInstalled)).code).toBe(0);
    expect(await settingsCheckOf(claudeInstall, altInstalled)).toEqual({
      name: "Claude Code Status Lines",
      status: "ok",
      details: "main=agent-statusbar, refresh=10s, native-vim=hidden",
    });
  });

  test("on a real filesystem, a relative CLAUDE_CONFIG_DIR under the cwd is what setup, doctor and uninstall edit", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-claude-config-dir-"));
    try {
      const home = path.join(temporary, "home");
      const work = path.join(temporary, "work");
      const build = path.join(temporary, "build", "agent-statusbar");
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(work, { recursive: true });
      fs.mkdirSync(path.dirname(build), { recursive: true });
      fs.writeFileSync(build, "#!/bin/sh\necho build\n", { mode: 0o755 });
      // Every variable but these two is withheld, so no host cache or config is reached.
      /** The only variables the runtime has, by name. */
      interface Environment {
        readonly [name: string]: string;
      }
      const env: Environment = {
        CLAUDE_CONFIG_DIR: "cfg",
        AGENT_STATUSBAR_CONFIG: path.join(home, "config.toml"),
      };
      const runtime = withRuntime(hostRuntime(), {
        homedir: () => home,
        cwd: () => work,
        compiledExecutablePath: () => build,
        env: (name) => env[name],
      });
      const settings = path.join(work, "cfg", "settings.json");
      const staged = path.join(
        home,
        ".local",
        "share",
        "agent-statusbar",
        "bin",
        "agent-statusbar",
      );

      const setup = await run(new SetupCommand(), ["claude"], runtime);
      expect({ code: setup.code, err: setup.err }).toEqual({ code: 0, err: "" });
      expect(setup.out).toContain(settings);
      expect(JSON.parse(fs.readFileSync(settings, "utf8")).statusLine.command).toBe(
        `'${staged}' statusline claude`,
      );
      expect(fs.existsSync(path.join(home, ".claude"))).toBe(false);
      expect((await settingsCheckOf(claudeInstall, runtime)).status).toBe("ok");

      const installed = JSON.parse(fs.readFileSync(settings, "utf8"));
      fs.writeFileSync(settings, JSON.stringify({ ...installed, disableAllHooks: true }));
      expect((await hooksCheckOf(runtime))?.details).toContain(`user settings (${settings})`);

      const mod = path.join(work, "cfg", "skills", "agent-statusbar");
      expect(fs.existsSync(path.join(mod, "hooks", "register.ts"))).toBe(true);
      expect((await uninstallOf(claudeInstall, runtime)).removed).toEqual(["statusLine"]);
      expect(fs.existsSync(mod)).toBe(false);
      expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toEqual({ disableAllHooks: true });
      expect(fs.existsSync(path.join(home, ".claude"))).toBe(false);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });
});

/**
 * `setup`'s handled error states on a real temporary filesystem, each with its output and exit
 * status, and with nothing written that the failure should have stopped.
 */
describe("setup's error states on a real filesystem", () => {
  let temporary: string;
  let home: string;
  let build: string;
  let claudeSettings: string;
  let agySettings: string;
  let pluginDir: string;
  let staged: string;

  beforeEach(() => {
    temporary = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-setup-errors-")),
    );
    home = path.join(temporary, "home");
    build = path.join(temporary, "build", "agent-statusbar");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(path.dirname(build), { recursive: true });
    fs.writeFileSync(build, "#!/bin/sh\necho build\n", { mode: 0o755 });
    claudeSettings = path.join(home, ".claude", "settings.json");
    agySettings = path.join(home, ".gemini", "antigravity-cli", "settings.json");
    pluginDir = path.join(home, ".gemini", "config", "plugins", "agent-statusbar");
    staged = path.join(home, ".local", "share", "agent-statusbar", "bin", "agent-statusbar");
  });

  afterEach(() => {
    fs.rmSync(temporary, { recursive: true, force: true });
  });

  /**
   * `setup args` as the compiled build in {@link build}, with the real adapter isolated in
   * `temporary`.
   */
  async function setup(args: Array<string>): Promise<{ code: number; out: string; err: string }> {
    const base = hostRuntime();
    const runtime = withRuntime(base, {
      homedir: () => home,
      cwd: () => home,
      env: (name) =>
        name === "AGENT_STATUSBAR_CONFIG" ? path.join(temporary, "config.toml") : base.env(name),
      compiledExecutablePath: () => build,
    });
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

  test("setup claude refuses a settings path that is a directory, staging and writing nothing", async () => {
    fs.mkdirSync(claudeSettings, { recursive: true });

    const result = await setup(["claude"]);

    expect(result).toEqual({
      code: 1,
      out: "",
      err: expect.stringMatching(/^Failed to configure statusLine: .+\n$/),
    });
    expect(fs.readdirSync(claudeSettings)).toEqual([]);
    expect(fs.existsSync(staged)).toBe(false);
  });

  test("setup antigravity refuses a FIFO at settings.json without hanging", async () => {
    fs.mkdirSync(path.dirname(agySettings), { recursive: true });
    const mkfifo = spawnSync("mkfifo", [agySettings], { encoding: "utf8" });
    if (mkfifo.status !== 0) {
      return;
    }

    const result = await setup(["antigravity"]);

    expect(result.code).toBe(1);
    expect(result.err).toContain(`${agySettings} is not a regular file`);
    expect(fs.existsSync(staged)).toBe(false);
  });

  test("setup antigravity stops at a regular file where its plugin directory belongs, and writes no settings", async () => {
    fs.mkdirSync(path.dirname(pluginDir), { recursive: true });
    fs.writeFileSync(pluginDir, "not a directory");

    const result = await setup(["antigravity"]);

    expect(fs.existsSync(agySettings)).toBe(false);
    expect(fs.readFileSync(pluginDir, "utf8")).toBe("not a directory");
    expect(result).toEqual({
      code: 1,
      out: "",
      err: expect.stringMatching(/\n$/),
    });
    expect(result.err).toStartWith(`Failed to stage plugin files in ${pluginDir}: `);
  });
});

function write(runtime: MockPlatformRuntime, filePath: string, value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  runtime.writeFileSync(filePath, text, { mode: 0o600 });
  return text;
}

/**
 * Each adapter's `uninstall` reverses its plan. An entry agent-statusbar owns is removed,
 * another tool's is preserved, the file is rewritten without a backup only when something was
 * removed, and a file setup would refuse is not touched.
 */
describe("install adapter uninstall", () => {
  const HOME = "/test-home";
  const STAGED = "/test-home/.local/share/agent-statusbar/bin/agent-statusbar";
  const CLAUDE_SETTINGS = "/test-home/.claude/settings.json";
  const AGY_SETTINGS = "/test-home/.gemini/antigravity-cli/settings.json";
  const CONFIG = "/test-home/config/agent-statusbar/config.toml";
  const OWN_MAIN = `'${STAGED}' statusline claude`;

  function homeRuntime(): MockPlatformRuntime {
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => HOME;
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", CONFIG);
    return runtime;
  }

  test("a file left with no key at all is written as an empty object, never deleted", async () => {
    const runtime = homeRuntime();
    write(runtime, AGY_SETTINGS, {
      statusLine: { type: "command", command: `'${STAGED}' statusline`, enabled: true },
    });

    const result = await uninstallOf(antigravityInstall, runtime);

    expect(result.removed).toEqual(["statusLine"]);
    expect(runtime.readFileSync(AGY_SETTINGS)).toBe("{}\n");
    expect(runtime.statSync(`${AGY_SETTINGS}.bak`)).toBeNull();
  });

  test("Claude's uninstall plan never reads the authored config, where setup's does", async () => {
    const base = homeRuntime();
    write(base, CONFIG, 'preset = "minimal"\n');
    write(base, CLAUDE_SETTINGS, { statusLine: { type: "command", command: OWN_MAIN } });
    const touched: Array<string> = [];
    const probe = (filePath: string) => {
      if (filePath.startsWith("/test-home/config")) {
        touched.push(filePath);
      }
    };
    const runtime = withRuntime(base, {
      readFileSync: (filePath) => (probe(filePath), base.readFileSync(filePath)),
      statSync: (filePath) => (probe(filePath), base.statSync(filePath)),
      readFileRangeBytes: (filePath, start, length) => (
        probe(filePath),
        base.readFileRangeBytes(filePath, start, length)
      ),
    });

    expect((await uninstallOf(claudeInstall, runtime)).removed).toEqual(["statusLine"]);
    expect(touched).toEqual([]);

    // Not vacuous: setup's plan does read it, for the native Vim indicator default.
    compiled(base);
    await claudeInstall.setup({}, runtime);
    expect(touched).toContain(CONFIG);
  });
});

const names = (checks: ReadonlyArray<DiagnosticCheck>) => checks.map(({ name }) => name);

/**
 * The InstallationEngine's whole-install operations, asserted on what they return and
 * on the files of the mock filesystem. Diagnose returns ordered checks; repair takes that diagnosis
 * and returns ordered outcomes; uninstall returns each adapter's result and the staged binary's.
 */
describe("the installation engine", () => {
  const HOME = "/test-home";
  const STAGED = "/test-home/.local/share/agent-statusbar/bin/agent-statusbar";
  const AGY_SETTINGS = "/test-home/.gemini/antigravity-cli/settings.json";
  const CLAUDE_SETTINGS = "/test-home/.claude/settings.json";
  const OWN_AGY = { type: "command", command: `'${STAGED}' statusline antigravity`, enabled: true };
  const OWN_MAIN = { type: "command", command: `'${STAGED}' statusline claude` };
  const AGY = "Antigravity CLI Settings";
  const CLAUDE = "Claude Code Status Lines";
  const HOOKS = "Claude Code Hooks";
  const SHADOWED = "Claude Code Project Status Line";
  const PLUGIN = "Antigravity Plugin Files";
  const PLUGIN_DIR = "/test-home/.gemini/config/plugins/agent-statusbar";
  const MOD = "Claude Code Agent-Panel Mod";
  const MOD_DIR = "/test-home/.claude/skills/agent-statusbar";
  const TRUST_HINT =
    "Claude Code runs no status line until the folder, or a parent whose trust extends to it, " +
    "is trusted; 'claude --debug' logs 'Status line command skipped: workspace trust not accepted'";
  const MANAGED_HINT =
    "If your organisation manages Claude Code, its managed settings can restrict the status line " +
    "to managed settings with allowManagedHooksOnly; '/status' in Claude Code lists them under " +
    "'Setting sources'";
  const SAFE_MODE_HINT =
    "A session started with 'claude --safe-mode' or CLAUDE_CODE_SAFE_MODE runs no custom status line";

  /** Records the target of every rename, which is how every staged file and settings file lands. */
  class RenameRecording extends MockPlatformRuntime {
    readonly renamedOnto: Array<string> = [];

    override renameSync(oldPath: string, newPath: string): void {
      this.renamedOnto.push(newPath);
      super.renameSync(oldPath, newPath);
    }
  }

  /** A compiled agent-statusbar at {@link MOCK_BUILD_PATH} with `files` written under {@link HOME}. */
  function compiledHome<Runtime extends MockPlatformRuntime>(
    runtime: Runtime,
    files: Record<string, unknown> = {},
  ): Runtime {
    runtime.homedir = () => HOME;
    for (const [file, body] of Object.entries(files)) {
      runtime.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
    }
    compiled(runtime);
    return runtime;
  }

  /** `runtime` with Antigravity's plugin files staged as this build's `setup` stages them. */
  function withPluginFiles<Runtime extends MockPlatformRuntime>(runtime: Runtime): Runtime {
    for (const file of pluginFiles(STAGED)) {
      runtime.writeFileSync(`${PLUGIN_DIR}/${file.path}`, file.text);
    }
    return runtime;
  }

  test("checks come in the engine's order: settings checks, Claude's shadowed-status-line, mod and hooks checks, the staged binary", async () => {
    // Nothing installed: no provider runs agent-statusbar, so no staged-binary check.
    const fresh = await diagnoseInstallation(compiledHome(new MockPlatformRuntime()));
    expect(names(fresh.checks)).toEqual([AGY, CLAUDE, MOD]);
    // The status-line check is not ok, so the safe-mode hint stays out.
    expect(fresh.checks[1]?.hints).toEqual([TRUST_HINT, MANAGED_HINT]);
    expect(fresh.checks[0]?.hints).toBeUndefined();

    // Installed, with no hooks setting: Antigravity's plugin-files check follows its settings
    // check, and the staged-binary check follows every adapter's checks.
    const installed = compiledHome(new MockPlatformRuntime(), {
      [AGY_SETTINGS]: { statusLine: OWN_AGY },
      [CLAUDE_SETTINGS]: { statusLine: OWN_MAIN },
    });
    const ok = await diagnoseInstallation(installed);
    expect(names(ok.checks)).toEqual([AGY, PLUGIN, CLAUDE, MOD, STAGED_BINARY_CHECK]);
    expect(ok.checks[2]?.status).toBe("ok");
    expect(ok.checks[2]?.hints).toEqual([TRUST_HINT, MANAGED_HINT, SAFE_MODE_HINT]);

    // disableAllHooks: the hooks check sits between Claude's status-line check and the binary, and
    // already explains a missing status line, so the safe-mode hint stays out.
    const hooked = compiledHome(new MockPlatformRuntime(), {
      [AGY_SETTINGS]: { statusLine: OWN_AGY },
      [CLAUDE_SETTINGS]: { statusLine: OWN_MAIN, disableAllHooks: true },
    });
    const withHooks = await diagnoseInstallation(hooked);
    expect(names(withHooks.checks)).toEqual([AGY, PLUGIN, CLAUDE, MOD, HOOKS, STAGED_BINARY_CHECK]);
    expect(withHooks.checks[2]?.hints).toEqual([TRUST_HINT, MANAGED_HINT]);

    // Another tool's command: agent-statusbar has no status line for disableAllHooks to skip, so no
    // hooks check.
    const foreign = compiledHome(new MockPlatformRuntime(), {
      [CLAUDE_SETTINGS]: { statusLine: { command: "other-hud" }, disableAllHooks: true },
    });
    expect(names((await diagnoseInstallation(foreign)).checks)).toEqual([AGY, CLAUDE, MOD]);

    // A foreign project statusLine: the shadowed-status-line check follows Claude's status-line
    // check and explains why agent-statusbar's does not show, so the safe-mode hint stays out.
    const PROJECT = "/mock/cwd/.claude/settings.json";
    const shadowedFiles = {
      [AGY_SETTINGS]: { statusLine: OWN_AGY },
      [CLAUDE_SETTINGS]: { statusLine: OWN_MAIN },
      [PROJECT]: { statusLine: { command: "other-hud" } },
    };
    const withShadow = await diagnoseInstallation(
      compiledHome(new MockPlatformRuntime(), shadowedFiles),
    );
    expect(names(withShadow.checks)).toEqual([
      AGY,
      PLUGIN,
      CLAUDE,
      SHADOWED,
      MOD,
      STAGED_BINARY_CHECK,
    ]);
    expect(withShadow.checks[2]?.status).toBe("ok");
    expect(withShadow.checks[2]?.hints).toEqual([TRUST_HINT, MANAGED_HINT]);

    // With disableAllHooks too, the hooks check follows the shadowed-status-line and mod checks.
    const both = compiledHome(new MockPlatformRuntime(), {
      ...shadowedFiles,
      [PROJECT]: { statusLine: { command: "other-hud" }, disableAllHooks: true },
    });
    expect(names((await diagnoseInstallation(both)).checks)).toEqual([
      AGY,
      PLUGIN,
      CLAUDE,
      SHADOWED,
      MOD,
      HOOKS,
      STAGED_BINARY_CHECK,
    ]);

    // A staged mod runs the staged binary, so the binary is checked though no settings name it.
    const modOnly = compiledHome(new MockPlatformRuntime());
    expect((await claudeInstall.setup({}, modOnly)).success).toBe(true);
    modOnly.writeFileSync(CLAUDE_SETTINGS, "{}");
    expect(names((await diagnoseInstallation(modOnly)).checks)).toEqual([
      AGY,
      CLAUDE,
      MOD,
      STAGED_BINARY_CHECK,
    ]);
  });

  test("a bare repair touches only the adapters whose check is fixable; a named one attempts its adapter regardless", async () => {
    const foreignAgy = JSON.stringify({ statusLine: { type: "command", command: "ccstatusline" } });
    // agent-statusbar's own Claude entry, drifted: agent-statusbar is set up for Claude, and the drift is fixable.
    const driftedClaude = { model: "opus", statusLine: { ...OWN_MAIN, type: "static" } };
    const files = { [AGY_SETTINGS]: foreignAgy, [CLAUDE_SETTINGS]: driftedClaude };

    const bare = compiledHome(new MockPlatformRuntime(), files);
    const bareDiagnosis = await diagnoseInstallation(bare);
    // A caller changing a check it was given cannot change what repair attempts.
    const antigravityCheck = bareDiagnosis.checks[0]!;
    expect({ name: antigravityCheck.name, fixable: antigravityCheck.fixable }).toEqual({
      name: AGY,
      fixable: undefined,
    });
    antigravityCheck.fixable = true;
    const bareOutcomes = await repairInstallation(bareDiagnosis);

    // Claude is attempted, so the missing binary its settings will name is staged first.
    expect(bareOutcomes).toEqual([
      { kind: "staged", path: STAGED },
      { kind: "configured", agent: "claude", settingsPath: CLAUDE_SETTINGS },
    ]);
    expect(bare.readFileSync(AGY_SETTINGS)).toBe(foreignAgy);
    expect(JSON.parse(bare.readFileSync(CLAUDE_SETTINGS)).statusLine).toMatchObject(OWN_MAIN);

    // Named, the not-fixable Antigravity check is still attempted, and only it.
    const named = compiledHome(new MockPlatformRuntime(), files);
    const namedOutcomes = await repairInstallation(
      await diagnoseInstallation(named),
      "antigravity",
    );

    expect(namedOutcomes.map((outcome) => outcome.kind)).toEqual(["staged", "kept-foreign"]);
    expect(named.readFileSync(AGY_SETTINGS)).toBe(foreignAgy);
    expect(JSON.parse(named.readFileSync(CLAUDE_SETTINGS))).toEqual(driftedClaude);

    // Nothing fixable and nothing named: nothing is attempted, and nothing is staged.
    const healthy = withPluginFiles(
      compiledHome(new MockPlatformRuntime(), {
        [AGY_SETTINGS]: { statusLine: OWN_AGY },
        [CLAUDE_SETTINGS]: { statusLine: OWN_MAIN },
      }),
    );
    healthy.writeFileBytesSync(STAGED, mockBuild("A"), { mode: 0o755 });
    expect(await repairInstallation(await diagnoseInstallation(healthy))).toEqual([]);
  });

  test("a dangling symbolic link at a staged path counts as staged: agent-statusbar is set up for that agent", async () => {
    const runtime = compiledHome(new MockPlatformRuntime());
    runtime.symlinkSync("/nowhere/plugin.json", `${PLUGIN_DIR}/plugin.json`);
    expect(runtime.statSync(`${PLUGIN_DIR}/plugin.json`)).toBeNull();
    expect(runtime.lstatSync(AGY_SETTINGS)).toBeNull();

    const diagnosis = await diagnoseInstallation(runtime);
    expect(diagnosis.setUpFor).toEqual(["antigravity"]);
  });

  test("a staged binary alone makes agent-statusbar set up for neither agent: a bare repair writes nothing", async () => {
    const runtime = compiledHome(new MockPlatformRuntime());
    runtime.writeFileBytesSync(STAGED, mockBuild("A"), { mode: 0o755 });

    const diagnosis = await diagnoseInstallation(runtime);
    expect(diagnosis.setUpFor).toEqual([]);
    expect(
      diagnosis.checks
        .filter(({ name }) => name === AGY || name === CLAUDE || name === MOD)
        .map(({ name, remedy, fixable }) => ({ name, remedy, fixable })),
    ).toEqual([
      { name: AGY, remedy: "Run 'agent-statusbar setup antigravity'", fixable: undefined },
      { name: CLAUDE, remedy: "Run 'agent-statusbar setup claude'", fixable: undefined },
      { name: MOD, remedy: "Run 'agent-statusbar setup claude'", fixable: undefined },
    ]);

    expect(await repairInstallation(diagnosis)).toEqual([]);
    expect(runtime.lstatSync(AGY_SETTINGS)).toBeNull();
    expect(runtime.lstatSync(CLAUDE_SETTINGS)).toBeNull();
    expect(runtime.readdirSync(PLUGIN_DIR)).toEqual([]);
    expect(runtime.readdirSync(MOD_DIR)).toEqual([]);
  });

  test("the mod check: ok as setup staged it, a warning naming what differs, and ok when --no-agent-panel left it out", async () => {
    const runtime = compiledHome(new MockPlatformRuntime());
    const modCheck = async () =>
      (await diagnoseInstallation(runtime)).checks.find(({ name }) => name === MOD);

    // Nothing installed: setup would write Claude's main entry and stage the mod with it, and a
    // bare repair sets up no agent, so the check names setup alone.
    expect(await modCheck()).toEqual({
      name: MOD,
      status: "warn",
      details: `Not staged at ${MOD_DIR}`,
      remedy: "Run 'agent-statusbar setup claude'",
    });

    expect((await claudeInstall.setup({}, runtime)).success).toBe(true);
    expect(await modCheck()).toMatchObject({ status: "ok", details: `Staged at ${MOD_DIR}` });

    runtime.writeFileSync(`${MOD_DIR}/hooks/register.ts`, "export function register() {}\n");
    runtime.unlinkSync(`${MOD_DIR}/hooks/hooks.json`);
    expect(await modCheck()).toEqual({
      name: MOD,
      status: "warn",
      details: `${MOD_DIR} differs from this agent-statusbar's mod: hooks/hooks.json, hooks/register.ts`,
      remedy: "Run 'agent-statusbar setup claude'",
    });

    expect((await claudeInstall.setup({}, runtime)).success).toBe(true);
    expect((await modCheck())?.status).toBe("ok");

    const optedOut = compiledHome(new MockPlatformRuntime());
    expect((await claudeInstall.setup({ agentPanel: false }, optedOut)).success).toBe(true);
    expect((await diagnoseInstallation(optedOut)).checks.find(({ name }) => name === MOD)).toEqual({
      name: MOD,
      status: "ok",
      details: `Not staged at ${MOD_DIR}; 'agent-statusbar setup claude' stages it, and '--no-agent-panel' leaves it out`,
    });
  });

  test("the binary is staged before any settings file is written, and a configured adapter's plugin files after its settings", async () => {
    // One stale staged file per agent: agent-statusbar is set up for both, and neither has settings.
    const runtime = compiledHome(new RenameRecording(), {
      [`${PLUGIN_DIR}/plugin.json`]: "stale",
      [`${MOD_DIR}/hooks/register.ts`]: "stale",
    });

    const outcomes = await repairInstallation(await diagnoseInstallation(runtime));

    expect(outcomes).toEqual([
      { kind: "staged", path: STAGED },
      { kind: "configured", agent: "antigravity", settingsPath: AGY_SETTINGS },
      { kind: "plugin-files-staged", agent: "antigravity", path: PLUGIN_DIR },
      {
        kind: "configured",
        agent: "claude",
        settingsPath: CLAUDE_SETTINGS,
        staged: [{ label: "Mod", path: MOD_DIR, outcome: "staged" }],
      },
    ]);
    // The mod names the binary too, so it also lands after the binary and before the settings.
    expect(runtime.renamedOnto).toEqual([
      STAGED,
      AGY_SETTINGS,
      `${PLUGIN_DIR}/plugin.json`,
      `${PLUGIN_DIR}/skills/agent-statusbar/SKILL.md`,
      `${MOD_DIR}/.claude-plugin/plugin.json`,
      `${MOD_DIR}/hooks/hooks.json`,
      `${MOD_DIR}/hooks/register.ts`,
      `${MOD_DIR}/hooks/staged-binary.ts`,
      CLAUDE_SETTINGS,
    ]);
    const staged = runtime.readFileRangeBytes(STAGED, 0, runtime.statSync(STAGED)!.size);
    expect(Buffer.from(staged).equals(mockBuild("A"))).toBe(true);
  });

  test("a staging failure writes no settings file and returns a not-repaired outcome per adapter", async () => {
    class NoStaging extends RenameRecording {
      override renameSync(oldPath: string, newPath: string): void {
        if (newPath === STAGED) {
          throw Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" });
        }
        super.renameSync(oldPath, newPath);
      }
    }
    const agyBody = JSON.stringify({ statusLine: { type: "command", command: OWN_AGY.command } });
    // agent-statusbar's own Claude entry, drifted, so agent-statusbar is set up for Claude.
    const claudeBody = JSON.stringify({
      model: "opus",
      statusLine: { ...OWN_MAIN, type: "static" },
    });
    const runtime = withPluginFiles(
      compiledHome(new NoStaging(), {
        [AGY_SETTINGS]: agyBody,
        [CLAUDE_SETTINGS]: claudeBody,
      }),
    );
    const diagnosis = await diagnoseInstallation(runtime);
    // Both checks are fixable, so a bare repair would write both files.
    expect(diagnosis.checks.filter(({ fixable }) => fixable).map(({ name }) => name)).toEqual([
      AGY,
      CLAUDE,
      STAGED_BINARY_CHECK,
    ]);

    const outcomes = await repairInstallation(diagnosis);

    expect(outcomes).toEqual([
      { kind: "staging-failed", error: "EACCES: permission denied, rename" },
      { kind: "not-repaired", agent: "antigravity" },
      { kind: "not-repaired", agent: "claude" },
    ]);
    expect(runtime.readFileSync(AGY_SETTINGS)).toBe(agyBody);
    expect(runtime.readFileSync(CLAUDE_SETTINGS)).toBe(claudeBody);
    expect(runtime.statSync(`${AGY_SETTINGS}.bak`)).toBeNull();
    expect(runtime.statSync(`${CLAUDE_SETTINGS}.bak`)).toBeNull();
    expect(runtime.renamedOnto).toEqual([]);
    expect(runtime.lstatSync(STAGED)).toBeNull();
  });

  test("legacy Antigravity statusline command classifies as own, upgrades in place without clobbering .bak, and uninstall removes it", async () => {
    const legacyCommand = `'${STAGED}' statusline`;
    const runtime = withPluginFiles(
      compiledHome(new MockPlatformRuntime(), {
        [AGY_SETTINGS]: {
          statusLine: { type: "command", command: legacyCommand, enabled: true },
        },
        [`${AGY_SETTINGS}.bak`]: "original backup\n",
      }),
    );
    runtime.writeFileBytesSync(STAGED, mockBuild("A"), { mode: 0o755 });

    const diagnosis = await diagnoseInstallation(runtime);
    expect(diagnosis.setUpFor).toEqual(["antigravity"]);
    expect(diagnosis.checks.find(({ name }) => name === AGY)).toMatchObject({
      status: "warn",
      fixable: true,
    });

    const outcomes = await repairInstallation(diagnosis);
    expect(outcomes).toEqual([
      { kind: "configured", agent: "antigravity", settingsPath: AGY_SETTINGS },
    ]);
    expect(JSON.parse(runtime.readFileSync(AGY_SETTINGS)).statusLine.command).toBe(OWN_AGY.command);
    expect(runtime.readFileSync(`${AGY_SETTINGS}.bak`)).toBe("original backup\n");

    // Also verify uninstall removes a legacy command directly.
    runtime.writeFileSync(
      AGY_SETTINGS,
      JSON.stringify({ statusLine: { type: "command", command: legacyCommand, enabled: true } }),
    );
    const uninstalled = await uninstallOf(antigravityInstall, runtime);
    expect(uninstalled.removed).toEqual(["statusLine"]);
    expect(uninstalled.preserved).toEqual([]);
  });

  test("legacy ~/.gemini/antigravity-cli/plugins/agent-statusbar is flagged fixable and cleaned safely on setup/repair/uninstall", async () => {
    const LEGACY_DIR = "/test-home/.gemini/antigravity-cli/plugins/agent-statusbar";
    const runtime = compiledHome(new MockPlatformRuntime(), {
      [AGY_SETTINGS]: { statusLine: OWN_AGY },
      [`${LEGACY_DIR}/plugin.json`]: "old-plugin\n",
      [`${LEGACY_DIR}/skills/agent-statusbar/SKILL.md`]: "old-skill\n",
      [`${LEGACY_DIR}/user-notes.txt`]: "keep me\n",
    });
    runtime.mkdirSync(`${LEGACY_DIR}/skills/agent-statusbar`);
    runtime.mkdirSync(`${LEGACY_DIR}/skills`);
    runtime.mkdirSync(LEGACY_DIR);
    withPluginFiles(runtime);
    runtime.writeFileBytesSync(STAGED, mockBuild("A"), { mode: 0o755 });

    const diagnosis = await diagnoseInstallation(runtime);
    const pluginCheck = diagnosis.checks.find(({ name }) => name === PLUGIN);
    expect(pluginCheck).toMatchObject({
      status: "warn",
      fixable: true,
      details: expect.stringContaining(LEGACY_DIR),
    });

    const outcomes = await repairInstallation(diagnosis);
    expect(outcomes).toEqual([
      { kind: "plugin-files-staged", agent: "antigravity", path: PLUGIN_DIR },
    ]);
    expect(runtime.lstatSync(`${LEGACY_DIR}/plugin.json`)).toBeNull();
    expect(runtime.lstatSync(`${LEGACY_DIR}/skills/agent-statusbar/SKILL.md`)).toBeNull();
    // Unrelated user file in legacy dir is preserved.
    expect(runtime.readFileSync(`${LEGACY_DIR}/user-notes.txt`)).toBe("keep me\n");
  });

  test("legacy plugin symlink or directory obstacles fail non-fixably without trapping doctor --fix", async () => {
    const LEGACY_DIR = "/test-home/.gemini/antigravity-cli/plugins/agent-statusbar";

    // Case 1: legacy root symlinks to the current plugin dir.
    const symlinkedRoot = compiledHome(new MockPlatformRuntime(), {
      [AGY_SETTINGS]: { statusLine: OWN_AGY },
    });
    withPluginFiles(symlinkedRoot);
    symlinkedRoot.writeFileBytesSync(STAGED, mockBuild("A"), { mode: 0o755 });
    symlinkedRoot.symlinkSync(PLUGIN_DIR, LEGACY_DIR);

    const rootDiag = await diagnoseInstallation(symlinkedRoot);
    const rootCheck = rootDiag.checks.find(({ name }) => name === PLUGIN);
    expect(rootCheck).toMatchObject({
      status: "fail",
      details: expect.stringContaining(`${LEGACY_DIR} is a symbolic link`),
      remedy: expect.stringContaining(`Remove ${LEGACY_DIR} by hand`),
    });
    expect(rootCheck?.fixable).toBeUndefined();
    expect(await repairInstallation(rootDiag)).toEqual([]);
    // Primary plugin files were never touched through the symlink.
    expect(symlinkedRoot.readFileSync(`${PLUGIN_DIR}/plugin.json`)).toContain("agent-statusbar");

    // Case 2: leaf symlink and directory at known legacy paths are refused, never unlinked.
    const leafObstacles = compiledHome(new MockPlatformRuntime(), {
      [AGY_SETTINGS]: { statusLine: OWN_AGY },
      "/test-home/target.json": "keep me\n",
    });
    withPluginFiles(leafObstacles);
    leafObstacles.writeFileBytesSync(STAGED, mockBuild("A"), { mode: 0o755 });
    leafObstacles.mkdirSync(LEGACY_DIR);
    leafObstacles.mkdirSync(`${LEGACY_DIR}/skills`);
    leafObstacles.mkdirSync(`${LEGACY_DIR}/skills/agent-statusbar`);
    leafObstacles.symlinkSync("/test-home/target.json", `${LEGACY_DIR}/plugin.json`);
    leafObstacles.mkdirSync(`${LEGACY_DIR}/skills/agent-statusbar/SKILL.md`);

    const leafDiag = await diagnoseInstallation(leafObstacles);
    const leafCheck = leafDiag.checks.find(({ name }) => name === PLUGIN);
    expect(leafCheck?.status).toBe("fail");
    expect(leafCheck?.fixable).toBeUndefined();
    expect(leafCheck?.details).toContain(`${LEGACY_DIR}/plugin.json is a symbolic link`);
    expect(leafCheck?.details).toContain(
      `${LEGACY_DIR}/skills/agent-statusbar/SKILL.md is a directory`,
    );
    expect(await repairInstallation(leafDiag)).toEqual([]);
    // Uninstall also refuses to unlink the legacy leaf symlink or touch its target.
    await uninstallInstallation(leafObstacles);
    expect(leafObstacles.lstatSync(`${LEGACY_DIR}/plugin.json`)?.isSymbolicLink()).toBe(true);
    expect(leafObstacles.readFileSync("/test-home/target.json")).toBe("keep me\n");
  });

  test("read-only and dangling-symlink settings with drift fail in doctor without fixable: true", async () => {
    const readOnly = compiledHome(new MockPlatformRuntime());
    readOnly.writeFileSync(AGY_SETTINGS, "{}", { mode: 0o444 });
    withPluginFiles(readOnly);
    const roDiagnosis = await diagnoseInstallation(readOnly);
    const roCheck = roDiagnosis.checks.find(({ name }) => name === AGY);
    expect(roCheck).toMatchObject({
      status: "fail",
      details: `${AGY_SETTINGS} is read-only; agent-statusbar will not replace it`,
    });
    expect(roCheck?.fixable).toBeUndefined();

    const dangling = compiledHome(new MockPlatformRuntime());
    dangling.symlinkSync("/nowhere/settings.json", AGY_SETTINGS);
    const danglingDiagnosis = await diagnoseInstallation(dangling);
    const danglingCheck = danglingDiagnosis.checks.find(({ name }) => name === AGY);
    expect(danglingCheck).toMatchObject({
      status: "fail",
      details: `${AGY_SETTINGS} is a symbolic link that does not resolve`,
    });
    expect(danglingCheck?.fixable).toBeUndefined();
  });

  test("Antigravity doctor hints appear when running our own command and stay absent on a fresh home", async () => {
    const fresh = await diagnoseInstallation(compiledHome(new MockPlatformRuntime()));
    expect(fresh.checks.find(({ name }) => name === AGY)?.hints).toBeUndefined();

    const installed = await diagnoseInstallation(
      compiledHome(new MockPlatformRuntime(), { [AGY_SETTINGS]: { statusLine: OWN_AGY } }),
    );
    const hints = installed.checks.find(({ name }) => name === AGY)?.hints ?? [];
    expect(hints.some((h) => h.includes("agy plugin list"))).toBe(true);
    expect(hints.some((h) => h.includes("--hub"))).toBe(true);
    expect(hints.some((h) => h.includes("agy server"))).toBe(true);
  });

  test("repair takes only a diagnosis the engine returned", async () => {
    const refusal = await repairInstallation({ checks: [], setUpFor: [] }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toEqual(
      new Error("repairInstallation takes a diagnosis that diagnoseInstallation returned"),
    );
  });
});

function claudeHome(home = "/test-home", env: Record<string, string> = {}): MockPlatformRuntime {
  return compiledMockRuntime(home, mockBuild("A"), {
    env: { AGENT_STATUSBAR_CONFIG: "/agent-statusbar-config/config.toml", ...env },
  });
}

async function runClaudeSetup(
  runtime: PlatformRuntime,
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await new SetupCommand().execute({
    args: ["claude"],
    runtime,
    stdout: (chunk) => (out += chunk),
    stderr: (chunk) => (err += chunk),
  });
  return { code, out, err };
}

/**
 * Every path and settings text `setup` prints goes through the
 * command report writer, so a control sequence in it reads as `\u001b` text on the stream and with
 * the exit code it always had.
 */
describe("setup prints control code points in paths and settings text as visible escapes", () => {
  const SEQUENCE = "\x1b]0;PWNED\x07";
  const SHOWN = "\\u001b]0;PWNED\\u0007";
  const RAW_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f]/u;

  test("CLAUDE_CONFIG_DIR and the home directory each holding a sequence", async () => {
    const home = `/home${SEQUENCE}`;
    const staged = `/home${SHOWN}/.local/share/agent-statusbar/bin/agent-statusbar`;
    const result = await runClaudeSetup(claudeHome(home, { CLAUDE_CONFIG_DIR: `/alt${SEQUENCE}` }));

    expect(result).toEqual({
      code: 0,
      out:
        `Successfully configured statusLine in /alt${SHOWN}/settings.json\n` +
        `Command: '${staged}' statusline claude\n` +
        `Binary: ${staged} (staged)\n` +
        `Mod: /alt${SHOWN}/skills/agent-statusbar (staged)\n` +
        `Not on PATH: call '${staged}' directly, or add ${path.dirname(staged)} to PATH to run it as agent-statusbar.\n`,
      err: "",
    });
  });

  test("a foreign statusLine.command holding a sequence", async () => {
    const runtime = claudeHome();
    runtime.writeFileSync(
      "/test-home/.claude/settings.json",
      JSON.stringify({ statusLine: { type: "command", command: `evil${SEQUENCE}` } }),
    );

    const result = await runClaudeSetup(runtime);

    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toStartWith(
      `Failed to configure statusLine: Refusing to replace a foreign status line: statusLine runs evil${SHOWN}, `,
    );
    expect(result.err).not.toMatch(RAW_CONTROL);
  });
});
