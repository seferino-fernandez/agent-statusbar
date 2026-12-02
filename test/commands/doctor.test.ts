import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DoctorCommand } from "../../src/commands/doctor";
import { ConfigEngine } from "../../src/config/engine";
import { SetupCommand } from "../../src/commands/setup";
import type { CliCommand } from "../../src/commands/types";
import {
  antigravityInstall,
  claudeInstall,
  diagnoseInstallation,
} from "../../src/install/installer";
import type { DiagnosticCheck } from "../../src/install/types";
import { pluginFiles } from "../../src/install/pluginFiles";
import { createReadingStore } from "../../src/readings/store";
import { commandReading } from "../../src/widgets/commandRunner";
import { seedFencedReading } from "../helpers/readings";
import { BunRuntimeAdapter, withRuntime } from "../../src/platform/platformRuntime";
import type { PlatformRuntime } from "../../src/platform/platformRuntime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { MOCK_BUILD_PATH, compiledMockRuntime, mockBuild } from "../helpers/installFixtures";

/** Environment variables a test runtime answers for itself, by name; `undefined` reads as unset. */
interface EnvironmentOverrides {
  readonly [name: string]: string | undefined;
}

const CLAUDE_SETTINGS_PATH = "/test-home/.claude/settings.json";
const ANTIGRAVITY_SETTINGS_PATH = "/test-home/.gemini/antigravity-cli/settings.json";
const REPLACE_EXISTING_REMEDY =
  "Run 'agent-statusbar setup claude --replace-existing' (this replaces that status-line command and keeps settings.json.bak)";
/** The one binary both providers run, which `setup` stages. */
const STAGED_BINARY_PATH = "/test-home/.local/share/agent-statusbar/bin/agent-statusbar";
const OWN_AGY_COMMAND = `'${STAGED_BINARY_PATH}' statusline`;
const OWN_CLAUDE_MAIN = `'${STAGED_BINARY_PATH}' statusline claude`;
const CLAUDE_MOD_DIR = "/test-home/.claude/skills/agent-statusbar";

/**
 * `runtime`'s files as the compiled build `mockBuild("A")` at {@link MOCK_BUILD_PATH} sees them,
 * so `setup` through it stages that build and the provider's plugin files before writing the
 * settings. `runtime` itself still runs from source, so doctor's staged-binary check reports
 * existence and the execute bit only.
 */
function compiledView(runtime: MockPlatformRuntime): PlatformRuntime {
  runtime.writeFileBytesSync(MOCK_BUILD_PATH, mockBuild("A"), { mode: 0o755 });
  return withRuntime(runtime, { compiledExecutablePath: () => MOCK_BUILD_PATH });
}

/**
 * An executable at the staged path, as an earlier `just ship` leaves it, so a from-source
 * `doctor --fix` through `runtime` repairs instead of refusing.
 */
function stageBinary(runtime: MockPlatformRuntime): MockPlatformRuntime {
  runtime.writeFileBytesSync(STAGED_BINARY_PATH, mockBuild("A"), { mode: 0o755 });
  return runtime;
}

/**
 * A stale file where `setup` stages one of each agent's files under `home`, Antigravity's
 * `plugin.json` and the `hooks/register.ts` of Claude's mod under `claudeDir`: agent-statusbar is set
 * up for both agents by those files alone, and a repair that configures either restages its files.
 */
function setUpByStagedFiles<Runtime extends MockPlatformRuntime>(
  runtime: Runtime,
  home = "/test-home",
  claudeDir = `${home}/.claude`,
): Runtime {
  runtime.writeFileSync(
    `${home}/.gemini/antigravity-cli/plugins/agent-statusbar/plugin.json`,
    "stale\n",
  );
  runtime.writeFileSync(`${claudeDir}/skills/agent-statusbar/hooks/register.ts`, "stale\n");
  return runtime;
}

/** A check's line and the remedy printed under it, each present only when printed. */
interface CheckLines {
  line?: string;
  remedy?: string;
}

/** The line of the check called `name`, and the remedy printed under it, if any. */
function checkLines(out: string, name: string): CheckLines {
  const lines = out.split("\n");
  const at = lines.findIndex((line) => line.includes(` ${name}: `));
  if (at === -1) {
    return {};
  }
  return { line: lines[at], remedy: /^\s+💡 Remedy: (.*)$/.exec(lines[at + 1] ?? "")?.[1] };
}

async function themeLine(env: Record<string, string | undefined>): Promise<string> {
  const runtime = new MockPlatformRuntime({ env });
  let output = "";
  await new DoctorCommand().execute({
    args: [],
    runtime,
    stdout: (chunk) => {
      output += chunk;
    },
    stderr: () => {},
  });
  return output.split("\n").find((line) => line.includes(" Theme:")) ?? "";
}

/** Run doctor with both streams captured, over any runtime (an overlay included). */
async function runDoctorStreams(
  runtime: PlatformRuntime,
  args: Array<string>,
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await new DoctorCommand().execute({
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

/** Every path in the mock's tree, with each file's content, so a run that wrote anything shows. */
function snapshotTree(runtime: MockPlatformRuntime) {
  const tree: Record<string, string> = {};
  const walk = (directory: string): void => {
    for (const name of runtime.readdirSync(directory)) {
      const entry = path.posix.join(directory, name);
      const stat = runtime.lstatSync(entry);
      if (stat?.isDirectory()) {
        tree[entry] = "<dir>";
        walk(entry);
      } else {
        tree[entry] = stat?.isFile() ? runtime.readFileSync(entry) : "<other>";
      }
    }
  };
  walk("/");
  return tree;
}

const run = async (env: Record<string, string>): Promise<string> => {
  const runtime = new MockPlatformRuntime({ env });
  runtime.homedir = () => "/test-home";
  // Invalid Antigravity settings fail, missing Claude settings warn, and Theme is ok.
  runtime.writeFileSync(ANTIGRAVITY_SETTINGS_PATH, "{bad", { mode: 0o600 });
  return (await runDoctorStreams(runtime, [])).out;
};

const tagLines = (out: string): Array<string> =>
  out.split("\n").filter((line) => /^(\x1b\[\d+m)?\[(OK|WARN|FAIL)\]/.test(line));

// The column a check name starts in, counted on what the terminal shows.
const nameColumn = (line: string): number =>
  line.replaceAll(/\x1b\[\d+m/g, "").search(/(?<=^\[(OK|WARN|FAIL)\] +)\S/);

/** Both agents configured and their binaries staged, so every check comes back ok. */
async function healthyRuntime(): Promise<MockPlatformRuntime> {
  const runtime = new MockPlatformRuntime();
  runtime.homedir = () => "/test-home";
  await antigravityInstall.setup({}, compiledView(runtime));
  await claudeInstall.setup({}, compiledView(runtime));
  return runtime;
}

function disableClaudeHooks(runtime: MockPlatformRuntime, file: string): void {
  const settings = runtime.statSync(file) !== null ? JSON.parse(runtime.readFileSync(file)) : {};
  runtime.writeFileSync(file, JSON.stringify({ ...settings, disableAllHooks: true }));
}

async function runDoctor(
  runtime: MockPlatformRuntime,
  args: Array<string> = [],
): Promise<{ code: number; out: string }> {
  let out = "";
  const code = await new DoctorCommand().execute({
    args,
    runtime,
    stdout: (chunk) => {
      out += chunk;
    },
    stderr: () => {},
  });
  return { code, out };
}

function expectNoLiveControls(...streams: Array<string>): void {
  for (const stream of streams) {
    expect(stream).not.toMatch(/[\x1b\x07]/);
  }
}

/** A runtime whose rename into `target` fails with an error naming `target`. */
function failingRename(base: MockPlatformRuntime, target: string): PlatformRuntime {
  return withRuntime(base, {
    renameSync: (oldPath, newPath) => {
      if (newPath === target) {
        throw new Error(`EACCES: permission denied, rename to '${newPath}'`);
      }
      base.renameSync(oldPath, newPath);
    },
  });
}

describe("DoctorCommand", () => {
  test("reports the Classic auto selection when COLORTERM is unset", async () => {
    expect(await themeLine({})).toContain("Theme: auto → classic (COLORTERM unset)");
  });

  test("reports NO_COLOR beside the detected theme", async () => {
    expect(await themeLine({ NO_COLOR: "0" })).toContain(
      "Theme: auto → classic (COLORTERM unset); colour off (NO_COLOR is set)",
    );
  });

  test("--fix claude writes only the Claude settings file", async () => {
    const mockRuntime = new MockPlatformRuntime();
    mockRuntime.homedir = () => "/test-home";
    stageBinary(mockRuntime);

    let stdoutData = "";
    const code = await new DoctorCommand().execute({
      args: ["--fix", "claude"],
      runtime: mockRuntime,
      stdout: (chunk) => {
        stdoutData += chunk;
      },
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(stdoutData).toContain("Repaired: claude");
    expect(mockRuntime.statSync(CLAUDE_SETTINGS_PATH)).not.toBeNull();
    expect(mockRuntime.statSync(ANTIGRAVITY_SETTINGS_PATH)).toBeNull();
  });

  test("--fix claude hides the native Vim indicator when the layout shows the Vim mode at every width", async () => {
    const mockRuntime = new MockPlatformRuntime({
      env: { AGENT_STATUSBAR_CONFIG: "/test-home/config.toml" },
    });
    mockRuntime.homedir = () => "/test-home";
    stageBinary(mockRuntime);
    mockRuntime.writeFileSync(
      "/test-home/config.toml",
      `[layout]
lines = [["model", "vim"]]

[[layout.breakpoints]]
min_width = 120
lines = [["vim", "cwd"]]
`,
    );

    const code = await new DoctorCommand().execute({
      args: ["--fix", "claude"],
      runtime: mockRuntime,
      stdout: () => {},
      stderr: () => {},
    });

    expect(code).toBe(0);
    const settings = JSON.parse(mockRuntime.readFileSync(CLAUDE_SETTINGS_PATH));
    expect(settings.statusLine.hideVimModeIndicator).toBe(true);
  });

  test("--fix antigravity writes only the Antigravity settings file", async () => {
    const mockRuntime = new MockPlatformRuntime();
    mockRuntime.homedir = () => "/test-home";
    stageBinary(mockRuntime);

    let stdoutData = "";
    const code = await new DoctorCommand().execute({
      args: ["--fix", "antigravity"],
      runtime: mockRuntime,
      stdout: (chunk) => {
        stdoutData += chunk;
      },
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(stdoutData).toContain("Repaired: antigravity");
    expect(mockRuntime.statSync(ANTIGRAVITY_SETTINGS_PATH)).not.toBeNull();
    expect(mockRuntime.statSync(CLAUDE_SETTINGS_PATH)).toBeNull();
  });

  test("bare --fix repairs nothing when both agents are already OK", async () => {
    const mockRuntime = new MockPlatformRuntime();
    mockRuntime.homedir = () => "/test-home";

    await antigravityInstall.setup({}, compiledView(mockRuntime));
    await claudeInstall.setup({}, compiledView(mockRuntime));
    const antigravityBefore = mockRuntime.readFileSync(ANTIGRAVITY_SETTINGS_PATH);
    const claudeBefore = mockRuntime.readFileSync(CLAUDE_SETTINGS_PATH);

    let stdoutData = "";
    const code = await new DoctorCommand().execute({
      args: ["--fix"],
      runtime: mockRuntime,
      stdout: (chunk) => {
        stdoutData += chunk;
      },
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(stdoutData).toContain(
      "  ✓ Nothing to repair — no diagnosed agent has a fault --fix can clear.\n",
    );
    expect(mockRuntime.readFileSync(ANTIGRAVITY_SETTINGS_PATH)).toBe(antigravityBefore);
    expect(mockRuntime.readFileSync(CLAUDE_SETTINGS_PATH)).toBe(claudeBefore);
  });

  test("bare --fix attempts every fixable agent: a failed first repair still leaves the second done, and exits 1", async () => {
    // agent-statusbar is set up for both agents by their staged files and neither has settings, so both
    // checks are fixable and both are picked. Antigravity's write fails; with stop-at-first, Claude
    // would never be reached.
    const base = new MockPlatformRuntime();
    base.homedir = () => "/test-home";
    stageBinary(setUpByStagedFiles(base));
    const runtime = withRuntime(base, {
      renameSync: (oldPath, newPath) => {
        if (newPath === ANTIGRAVITY_SETTINGS_PATH) {
          throw new Error(`EACCES: permission denied, rename '${oldPath}' -> '${newPath}'`);
        }
        base.renameSync(oldPath, newPath);
      },
    });

    const { code, out, err } = await runDoctorStreams(runtime, ["--fix"]);

    expect(code).toBe(1);
    expect(err).toContain("✗ Repair failed for antigravity: EACCES: permission denied");
    expect(out).toContain(`✓ Configured statusLine for claude in ${CLAUDE_SETTINGS_PATH}`);
    expect(out).toContain("✓ Repaired: claude\n");
    expect(out).not.toContain("Repair completed successfully");
    expect(base.statSync(CLAUDE_SETTINGS_PATH)).not.toBeNull();
    expect(base.statSync(ANTIGRAVITY_SETTINGS_PATH)).toBeNull();
  });

  for (const args of [["--fx"], ["--fix", "cluade"]]) {
    test(`doctor ${args.join(" ")} is rejected before any check runs or any file is written`, async () => {
      // A fresh home, where a named `--fix` would set that agent up: a rejected argument writes nothing.
      const runtime = new MockPlatformRuntime();
      runtime.homedir = () => "/test-home";
      runtime.writeFileSync("/test-home/.keep", "");
      const before = snapshotTree(runtime);

      const { code, out, err } = await runDoctorStreams(runtime, args);

      expect(code).toBe(1);
      expect(out).toBe("");
      expect(err).toBe(
        `error: unknown doctor argument '${args.at(-1)}'\n` +
          "usage: agent-statusbar doctor [--fix [claude|antigravity]]\n",
      );
      expect(snapshotTree(runtime)).toEqual(before);
      expect(runtime.statSync(CLAUDE_SETTINGS_PATH)).toBeNull();
      expect(runtime.statSync(ANTIGRAVITY_SETTINGS_PATH)).toBeNull();
    });
  }

  test("bare --fix skips an Antigravity file it cannot repair and still repairs Claude, exiting 0", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "/test-home";
    stageBinary(setUpByStagedFiles(runtime));
    runtime.writeFileSync(ANTIGRAVITY_SETTINGS_PATH, "{", { mode: 0o600 });

    const { code, out, err } = await runDoctorStreams(runtime, ["--fix"]);

    expect(code).toBe(0);
    // The diagnosis still shows the failure, with the by-hand remedy --fix cannot replace.
    expect(out).toContain("[FAIL]\x1b[0m Antigravity CLI Settings:");
    expect(out).toContain(
      `💡 Remedy: Repair or remove ${ANTIGRAVITY_SETTINGS_PATH} by hand, then rerun 'agent-statusbar doctor'`,
    );
    // Antigravity is not fixable, so it is not attempted: no repair line of either kind.
    expect(out).not.toContain("for antigravity");
    expect(err).not.toContain("antigravity");
    expect(out).toContain(`✓ Configured statusLine for claude in ${CLAUDE_SETTINGS_PATH}`);
    expect(runtime.readFileSync(ANTIGRAVITY_SETTINGS_PATH)).toBe("{");
    const claude = JSON.parse(runtime.readFileSync(CLAUDE_SETTINGS_PATH));
    expect(claude.statusLine.command).toBe(OWN_CLAUDE_MAIN);
    expect(claude).not.toHaveProperty("subagentStatusLine");
    expect(out).toContain(`✓ Mod: ${CLAUDE_MOD_DIR} (staged)\n`);
  });

  test("bare --fix with only an unrepairable Antigravity file attempts no agent and exits 0", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "/test-home";
    await claudeInstall.setup({}, compiledView(runtime));
    runtime.writeFileSync(ANTIGRAVITY_SETTINGS_PATH, "{", { mode: 0o600 });
    const claudeBefore = runtime.readFileSync(CLAUDE_SETTINGS_PATH);

    const { code, out, err } = await runDoctorStreams(runtime, ["--fix"]);

    expect(code).toBe(0);
    expect(out).toContain("Nothing to repair");
    expect(out).not.toContain("Configured statusLine");
    expect(out).not.toContain("Repaired:");
    expect(err).toBe("");
    expect(runtime.readFileSync(CLAUDE_SETTINGS_PATH)).toBe(claudeBefore);
    expect(runtime.readFileSync(ANTIGRAVITY_SETTINGS_PATH)).toBe("{");
  });

  test("--fix antigravity still attempts an unrepairable Antigravity file and exits 1 with the refusal", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "/test-home";
    await claudeInstall.setup({}, compiledView(runtime));
    runtime.writeFileSync(ANTIGRAVITY_SETTINGS_PATH, "{", { mode: 0o600 });

    const { code, err } = await runDoctorStreams(runtime, ["--fix", "antigravity"]);

    expect(code).toBe(1);
    expect(err).toContain(
      "✗ Repair failed for antigravity: Refusing to overwrite invalid settings",
    );
    expect(runtime.readFileSync(ANTIGRAVITY_SETTINGS_PATH)).toBe("{");
  });

  test("with no home and only a relative XDG_CACHE_HOME, the cache check says there is no cache root", async () => {
    const runtime = new MockPlatformRuntime({ env: { XDG_CACHE_HOME: "rel" } });
    runtime.homedir = () => "";

    let out = "";
    await new DoctorCommand().execute({
      args: [],
      runtime,
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: () => {},
    });

    expect(out).toContain(
      " Cache: No cache root: neither AGENT_STATUSBAR_CACHE_DIR, an absolute XDG_CACHE_HOME, nor a home directory\n",
    );
  });

  test("without --fix, an invalid Antigravity settings file prints [FAIL] and exits 1", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "/test-home";
    runtime.writeFileSync(ANTIGRAVITY_SETTINGS_PATH, "{bad", { mode: 0o600 });

    const { code, out } = await runDoctorStreams(runtime, []);

    expect(out).toContain("[FAIL]\x1b[0m Antigravity CLI Settings:");
    // The closing line still prints on the failing path, before the exit code is returned.
    expect(out).toContain("\n💡 Each warning above names its own remedy.\n");
    expect(code).toBe(1);
  });

  test("tags honour NO_COLOR and start every check name in the same column", async () => {
    const plain = await run({ NO_COLOR: "1" });
    expect(plain).not.toContain("\x1b");
    expect(plain).toContain("[OK]   Theme:");
    expect(plain).toContain("[WARN] ");
    expect(plain).toContain("[FAIL] Antigravity CLI Settings:");

    const coloured = await run({});
    expect(coloured).toContain("\x1b[32m[OK]\x1b[0m   Theme:");
    expect(coloured).toContain("\x1b[33m[WARN]\x1b[0m ");
    expect(coloured).toContain("\x1b[31m[FAIL]\x1b[0m Antigravity CLI Settings:");

    for (const out of [plain, coloured]) {
      const columns = tagLines(out).map(nameColumn);
      expect(columns.length).toBeGreaterThanOrEqual(3);
      expect(new Set(columns)).toEqual(new Set([7]));
    }
  });

  test("warns, naming the file, when the user's Claude settings set disableAllHooks", async () => {
    const runtime = await healthyRuntime();
    disableClaudeHooks(runtime, CLAUDE_SETTINGS_PATH);

    const { out } = await runDoctor(runtime);

    expect(out).toContain(
      `[WARN]\x1b[0m Claude Code Hooks: disableAllHooks is true in user settings (${CLAUDE_SETTINGS_PATH}), so Claude Code skips agent-statusbar's status line\n`,
    );
    expect(out).toContain(`💡 Remedy: Remove disableAllHooks from ${CLAUDE_SETTINGS_PATH}`);
  });

  test("warns, naming the file, when .claude/settings.local.json in doctor's working directory outside a repository sets disableAllHooks", async () => {
    const runtime = await healthyRuntime();
    runtime.setCwd("/work/project");
    disableClaudeHooks(runtime, "/work/project/.claude/settings.local.json");

    const { out } = await runDoctor(runtime);

    expect(out).toContain(
      "Claude Code Hooks: disableAllHooks is true in project-local settings (/work/project/.claude/settings.local.json)",
    );
  });

  const PROJECT_SETTINGS_PATH = "/work/project/.claude/settings.json";

  /** A healthy install, run in `/work/project`, whose project settings run another status line. */
  async function shadowedRuntime(): Promise<MockPlatformRuntime> {
    const runtime = await healthyRuntime();
    runtime.setCwd("/work/project");
    runtime.writeFileSync(
      PROJECT_SETTINGS_PATH,
      JSON.stringify({ statusLine: { type: "command", command: "other-hud" } }),
    );
    return runtime;
  }

  test("warns, naming the file and its command, when project settings carry another statusLine", async () => {
    const { code, out } = await runDoctor(await shadowedRuntime());

    expect(code).toBe(0);
    expect(out).toContain("[OK]\x1b[0m   Claude Code Status Lines: main=agent-statusbar");
    expect(out).toContain(
      `[WARN]\x1b[0m Claude Code Project Status Line: statusLine in project settings (${PROJECT_SETTINGS_PATH}) runs other-hud, and outranks the user settings' statusLine in this project\n`,
    );
    expect(out).toContain(`💡 Remedy: Remove statusLine from ${PROJECT_SETTINGS_PATH}\n`);
  });

  test("no project status-line warning when the user settings hold no statusLine of agent-statusbar's", async () => {
    for (const user of [{}, { statusLine: { type: "command", command: "starship prompt" } }]) {
      const runtime = await shadowedRuntime();
      runtime.writeFileSync(CLAUDE_SETTINGS_PATH, JSON.stringify(user));

      const { out } = await runDoctor(runtime);

      expect(out).toContain("[WARN]\x1b[0m Claude Code Status Lines:");
      expect(out).not.toContain("Claude Code Project Status Line");
    }
  });

  const REMEDY_POINTER = "💡 Each warning above names its own remedy.";

  test("only an unfixable warning: no --fix tip, and the pointer to the per-check remedies", async () => {
    const runtime = await healthyRuntime();
    disableClaudeHooks(runtime, CLAUDE_SETTINGS_PATH);

    const { code, out } = await runDoctor(runtime);

    expect(code).toBe(0);
    expect(out).toContain("[WARN]\x1b[0m Claude Code Hooks:");
    expect(out).not.toContain("--fix");
    expect(out).toContain(`\n${REMEDY_POINTER}\n`);
    expect(out).not.toContain("All systems healthy");
  });

  test("one fixable warning, an agent whose status line is not configured, prints the --fix tip", async () => {
    const runtime = await healthyRuntime();
    runtime.writeFileSync(CLAUDE_SETTINGS_PATH, "{}");

    const { out } = await runDoctor(runtime);

    expect(out).toContain("[WARN]\x1b[0m Claude Code Status Lines:");
    expect(out).toContain(
      "\n💡 Tip: Run 'agent-statusbar doctor --fix' to automatically resolve configuration warnings.\n",
    );
    expect(out).not.toContain(REMEDY_POINTER);

    // The tip is honest: `--fix` clears exactly that warning.
    await runDoctor(runtime, ["--fix"]);
    expect((await runDoctor(runtime)).out).toContain("✨ All systems healthy and ready!");
  });

  test("a custom Claude status line that --fix would preserve does not offer --fix", async () => {
    const runtime = await healthyRuntime();
    runtime.writeFileSync(
      CLAUDE_SETTINGS_PATH,
      JSON.stringify({ statusLine: { type: "command", command: "my-statusline" } }),
    );

    const { out } = await runDoctor(runtime);

    expect(out).toContain("[WARN]\x1b[0m Claude Code Status Lines: main=custom");
    expect(out).not.toContain("💡 Tip:");
    expect(out).toContain(REMEDY_POINTER);
    expect(out).toContain(`💡 Remedy: ${REPLACE_EXISTING_REMEDY}\n`);

    // `--fix` never replaces a custom entry, so it still prints the remedy that would.
    const fixed = await runDoctor(runtime, ["--fix"]);
    expect(fixed.out).toContain(`💡 Remedy: ${REPLACE_EXISTING_REMEDY}\n`);
    expect(JSON.parse(runtime.readFileSync(CLAUDE_SETTINGS_PATH)).statusLine.command).toBe(
      "my-statusline",
    );
  });

  test("every check ok prints the healthy line and neither tip", async () => {
    const { out } = await runDoctor(await healthyRuntime());

    expect(out).toContain("\n✨ All systems healthy and ready!\n");
    expect(out).not.toContain("💡 Tip:");
    expect(out).not.toContain(REMEDY_POINTER);
  });

  test("no hooks warning when agent-statusbar has no Claude status line for disableAllHooks to skip", async () => {
    const antigravityOnly = new MockPlatformRuntime();
    antigravityOnly.homedir = () => "/test-home";
    await antigravityInstall.setup({}, compiledView(antigravityOnly));
    disableClaudeHooks(antigravityOnly, CLAUDE_SETTINGS_PATH);

    const missing = (await runDoctor(antigravityOnly)).out;

    expect(missing).toContain("Claude Code Status Lines: main=missing, refresh=event-only");
    expect(missing).not.toContain("Claude Code Hooks");

    const foreign = await healthyRuntime();
    foreign.writeFileSync(
      CLAUDE_SETTINGS_PATH,
      JSON.stringify({
        disableAllHooks: true,
        statusLine: { type: "command", command: "ccstatusline" },
      }),
    );

    const custom = (await runDoctor(foreign)).out;

    expect(custom).toContain("Claude Code Status Lines: main=custom (ccstatusline)");
    expect(custom).not.toContain("Claude Code Hooks");
  });

  test("a project disableAllHooks: false over a user true gives no warning", async () => {
    const runtime = await healthyRuntime();
    runtime.setCwd("/work/project");
    disableClaudeHooks(runtime, CLAUDE_SETTINGS_PATH);
    runtime.writeFileSync(
      "/work/project/.claude/settings.json",
      JSON.stringify({ disableAllHooks: false }),
    );

    const { out } = await runDoctor(runtime);

    expect(out).not.toContain("Claude Code Hooks");
    expect(out).toContain("✨ All systems healthy and ready!");
  });

  test("bare --fix does not rewrite Claude's statusLine for a disableAllHooks warning", async () => {
    const runtime = await healthyRuntime();
    disableClaudeHooks(runtime, CLAUDE_SETTINGS_PATH);
    const claudeBefore = runtime.readFileSync(CLAUDE_SETTINGS_PATH);

    const { code, out } = await runDoctor(runtime, ["--fix"]);

    expect(code).toBe(0);
    expect(out).toContain("[WARN]");
    expect(out).toContain("Nothing to repair");
    expect(out).not.toContain("Configured statusLine for claude");
    expect(runtime.readFileSync(CLAUDE_SETTINGS_PATH)).toBe(claudeBefore);
  });

  test("bare --fix leaves the project and user files as they were for a shadowed status line", async () => {
    const runtime = await shadowedRuntime();
    const projectBefore = runtime.readFileSync(PROJECT_SETTINGS_PATH);
    const claudeBefore = runtime.readFileSync(CLAUDE_SETTINGS_PATH);

    const { code, out } = await runDoctor(runtime, ["--fix"]);

    expect(code).toBe(0);
    expect(out).toContain("[WARN]\x1b[0m Claude Code Project Status Line:");
    expect(out).toContain("Nothing to repair");
    expect(out).not.toContain("Configured statusLine for claude");
    expect(runtime.readFileSync(PROJECT_SETTINGS_PATH)).toBe(projectBefore);
    expect(runtime.readFileSync(CLAUDE_SETTINGS_PATH)).toBe(claudeBefore);
  });

  test("hints print under the Claude status-line check without changing the exit status or the all-clear", async () => {
    const { code, out } = await runDoctor(await healthyRuntime());

    const lines = out.split("\n");
    const statusLines = lines.findIndex((line) => line.includes(" Claude Code Status Lines:"));
    expect(lines[statusLines]).toContain("[OK]");
    expect(lines.slice(statusLines + 1, statusLines + 4)).toEqual([
      expect.stringMatching(/^\s+ℹ️ Hint: \S/),
      expect.stringMatching(/^\s+ℹ️ Hint: \S/),
      expect.stringMatching(/^\s+ℹ️ Hint: \S/),
    ]);
    expect(code).toBe(0);
    expect(out).toContain("✨ All systems healthy and ready!");
    expect(out).not.toContain("[WARN]");
  });

  test("the safe-mode hint shows only when the Claude status-line check otherwise passes", async () => {
    const hooksOff = await healthyRuntime();
    disableClaudeHooks(hooksOff, CLAUDE_SETTINGS_PATH);
    const unconfigured = new MockPlatformRuntime();
    unconfigured.homedir = () => "/test-home";

    for (const runtime of [hooksOff, unconfigured, await shadowedRuntime()]) {
      const { out } = await runDoctor(runtime);
      expect(out).toContain("workspace trust not accepted");
      expect(out).not.toContain("CLAUDE_CODE_SAFE_MODE runs no custom status line");
    }
  });

  /**
   * The doctor reports the cache agent-statusbar actually uses, one root and one override that relocates
   * all of it, on one `Cache:` line driven by `ReadingStore.inspect()`.
   */
  test("reports the one cache root it actually uses, override or default, and its readings", async () => {
    const now = new Date("2026-08-10T12:00:00.000Z");
    const overrideRoot = "/sandbox/elsewhere/cache";

    const run = async (env: Record<string, string | undefined>): Promise<string> => {
      const runtime = new MockPlatformRuntime({ env });
      runtime.homedir = () => "/test-home";
      runtime.setNow(now);
      await seedFencedReading(
        runtime,
        createReadingStore(runtime, now),
        commandReading(),
        { shell: "echo ok", cwd: "/repo", intervalMs: 10_000 },
        "ok",
      );
      let stdoutData = "";
      const code = await new DoctorCommand().execute({
        args: [],
        runtime,
        stdout: (chunk) => {
          stdoutData += chunk;
        },
        stderr: () => {},
      });
      expect(code).toBe(0);
      return stdoutData;
    };

    const withOverride = await run({ AGENT_STATUSBAR_CACHE_DIR: overrideRoot });
    expect(withOverride).toContain(
      `Cache: ${overrideRoot} (AGENT_STATUSBAR_CACHE_DIR): command 2 file(s)`,
    );
    expect(withOverride).not.toContain("/test-home/.cache/agent-statusbar");

    const withoutOverride = await run({});
    expect(withoutOverride).toContain(
      "Cache: /test-home/.cache/agent-statusbar: command 2 file(s)",
    );
    expect(withoutOverride).not.toContain("AGENT_STATUSBAR_CACHE_DIR");
  });

  /**
   * The `Cache:` line has to say how much dead weight is down there, and name what is not a
   * reading at all. A line that reported a file count and nothing else would make 878 abandoned
   * containers and a leftover `transcript/` tree look exactly like a healthy cache.
   */
  test("the cache line counts what a sweep would remove and names orphaned root entries", async () => {
    const now = new Date("2026-08-26T12:00:00.000Z");
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "/test-home";
    seedDormantCache(runtime, now);
    runtime.setNow(now);

    let stdoutData = "";
    const code = await new DoctorCommand().execute({
      args: [],
      runtime,
      stdout: (chunk) => {
        stdoutData += chunk;
      },
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(stdoutData).toContain("git-status 4 file(s), 2 stale");
    expect(stdoutData).toContain("orphaned: transcript/, width.json");
    expect(stdoutData).toContain("💡 Remedy: agent-statusbar doctor --fix");
    expect(stdoutData).toContain("[WARN]");
  });

  test("--fix sweeps the cache, removes the orphans, and exits 0 with the agents already OK", async () => {
    const now = new Date("2026-08-26T12:00:00.000Z");
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "/test-home";
    await antigravityInstall.setup({}, compiledView(runtime));
    await claudeInstall.setup({}, compiledView(runtime));
    seedDormantCache(runtime, now);
    runtime.setNow(now);

    let stdoutData = "";
    const code = await new DoctorCommand().execute({
      args: ["--fix"],
      runtime,
      stdout: (chunk) => {
        stdoutData += chunk;
      },
      stderr: () => {},
    });

    expect(code).toBe(0);
    // The dormant cursor, plus the killed container's claim and its owner.
    expect(stdoutData).toContain("✓ Swept git-status: 1 container(s), 3 file(s)");
    expect(stdoutData).toContain("✓ Removed orphaned root entries: transcript/, width.json");
    // Cache work is repair, so the "nothing to repair" line must not claim otherwise.
    expect(stdoutData).not.toContain("Nothing to repair");

    expect(runtime.statSync(`${DEFAULT_ROOT}/transcript/old.json`)).toBeNull();
    expect(runtime.statSync(`${DEFAULT_ROOT}/transcript`)).toBeNull();
    expect(runtime.statSync(`${DEFAULT_ROOT}/width.json`)).toBeNull();
    expect(runtime.statSync(DORMANT_CONTAINER)).toBeNull();
    expect(runtime.statSync(DORMANT_CURSOR)).toBeNull();
    // The live entry is untouched: age is the whole policy, and it was written a minute ago.
    expect(runtime.statSync(LIVE_ENTRY)).not.toBeNull();
  });

  /**
   * An entry the cache-root removal could not unlink must surface as a doctor failure instead of a
   * ✓ line. This makes every unlink under `transcript/` fail the way a read-only or foreign-owned
   * file would.
   */
  function refuseUnlinkUnderTranscript(runtime: MockPlatformRuntime): void {
    const originalUnlinkSync = runtime.unlinkSync.bind(runtime);
    runtime.unlinkSync = (filePath: string): void => {
      if (filePath.startsWith(`${DEFAULT_ROOT}/transcript/`)) {
        throw Object.assign(new Error(`EACCES: permission denied, unlink '${filePath}'`), {
          code: "EACCES",
        });
      }
      originalUnlinkSync(filePath);
    };
  }

  const TRANSCRIPT_FAILURE =
    `  ✗ Removal failed for orphaned root entry ${DEFAULT_ROOT}/transcript: ` +
    "some entries could not be removed\n";

  test("--fix exits 1 and names the orphan on stderr when one it tried to remove is still there", async () => {
    for (const args of [["--fix"], ["--fix", "claude"]]) {
      const runtime = new MockPlatformRuntime();
      runtime.homedir = () => "/test-home";
      await antigravityInstall.setup({}, compiledView(runtime));
      await claudeInstall.setup({}, compiledView(runtime));
      runtime.mkdirSync(`${DEFAULT_ROOT}/transcript`, { recursive: true, mode: 0o700 });
      runtime.writeFileSync(`${DEFAULT_ROOT}/transcript/old.json`, "{}", { mode: 0o600 });
      refuseUnlinkUnderTranscript(runtime);

      let stdoutData = "";
      let stderrData = "";
      const code = await new DoctorCommand().execute({
        args,
        runtime,
        stdout: (chunk) => {
          stdoutData += chunk;
        },
        stderr: (chunk) => {
          stderrData += chunk;
        },
      });

      expect(code).toBe(1);
      expect(stderrData).toContain(TRANSCRIPT_FAILURE);
      expect(stdoutData).not.toMatch(/Removed orphaned root entries:[^\n]*transcript/);
      // Every orphan failed, so there is nothing gone to claim at all.
      expect(stdoutData).not.toContain("Removed orphaned root entries");
      // A failed removal is still repair work, so "nothing to repair" would be a lie.
      expect(stdoutData).not.toContain("Nothing to repair");
      expect(runtime.statSync(`${DEFAULT_ROOT}/transcript/old.json`)).not.toBeNull();
    }
  });

  test("bare --fix with agent-statusbar set up for no agent exits with the sweep's status and says so", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "/test-home";
    stageBinary(runtime);
    runtime.mkdirSync(`${DEFAULT_ROOT}/transcript`, { recursive: true, mode: 0o700 });
    runtime.writeFileSync(`${DEFAULT_ROOT}/transcript/old.json`, "{}", { mode: 0o600 });
    refuseUnlinkUnderTranscript(runtime);

    const { code, out, err } = await runDoctorStreams(runtime, ["--fix"]);

    expect(code).toBe(1);
    expect(err).toBe(TRANSCRIPT_FAILURE);
    expect(
      out.endsWith(
        "  ✓ Nothing to repair: agent-statusbar is not set up for any agent. Run 'agent-statusbar setup antigravity' or 'agent-statusbar setup claude'.\n",
      ),
    ).toBe(true);
    expect(runtime.statSync(CLAUDE_SETTINGS_PATH)).toBeNull();
    expect(runtime.statSync(ANTIGRAVITY_SETTINGS_PATH)).toBeNull();
  });

  test("a surviving orphan suppresses the success line even when --fix repairs the agents", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "/test-home";
    stageBinary(setUpByStagedFiles(runtime));
    runtime.mkdirSync(`${DEFAULT_ROOT}/transcript`, { recursive: true, mode: 0o700 });
    runtime.writeFileSync(`${DEFAULT_ROOT}/transcript/old.json`, "{}", { mode: 0o600 });
    refuseUnlinkUnderTranscript(runtime);

    let stdoutData = "";
    let stderrData = "";
    const code = await new DoctorCommand().execute({
      args: ["--fix"],
      runtime,
      stdout: (chunk) => {
        stdoutData += chunk;
      },
      stderr: (chunk) => {
        stderrData += chunk;
      },
    });

    expect(code).toBe(1);
    // The agent repairs still ran: a cache failure only withholds the closing success line.
    expect(stdoutData).toContain("✓ Repaired: antigravity, claude\n");
    expect(stdoutData).not.toContain("Repair completed successfully");
    expect(stderrData).toContain(TRANSCRIPT_FAILURE);
  });

  test("with one orphan removed and one left behind, each line names only its own orphan", async () => {
    const now = new Date("2026-08-26T12:00:00.000Z");
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "/test-home";
    await antigravityInstall.setup({}, compiledView(runtime));
    await claudeInstall.setup({}, compiledView(runtime));
    // Seeds two orphans: `transcript/` (which will survive) and `width.json` (which will not).
    seedDormantCache(runtime, now);
    runtime.setNow(now);
    refuseUnlinkUnderTranscript(runtime);

    let stdoutData = "";
    let stderrData = "";
    const code = await new DoctorCommand().execute({
      args: ["--fix"],
      runtime,
      stdout: (chunk) => {
        stdoutData += chunk;
      },
      stderr: (chunk) => {
        stderrData += chunk;
      },
    });

    expect(code).toBe(1);
    // Counts cover the removed orphan alone: the survivor's partial work is left out.
    expect(stdoutData).toContain(
      "  ✓ Removed orphaned root entries: width.json (0 directory(ies), 1 file(s), 2 byte(s))\n",
    );
    expect(stderrData).toContain(TRANSCRIPT_FAILURE);
    expect(stderrData).not.toContain("width.json");
    expect(runtime.statSync(`${DEFAULT_ROOT}/width.json`)).toBeNull();
    expect(runtime.statSync(`${DEFAULT_ROOT}/transcript/old.json`)).not.toBeNull();
  });

  test("an overridden root's orphans are reported but never removed", async () => {
    const now = new Date("2026-08-26T12:00:00.000Z");
    const runtime = new MockPlatformRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/shared/cache" },
    });
    runtime.homedir = () => "/test-home";
    await antigravityInstall.setup({}, compiledView(runtime));
    await claudeInstall.setup({}, compiledView(runtime));
    seedDormantCache(runtime, now, "/shared/cache");
    // An override can name a directory agent-statusbar does not own. Six reading names cannot tell a
    // leftover `transcript/` from another tool's state, so `--fix` refuses to guess.
    runtime.writeFileSync("/shared/cache/notes.md", "# mine", { mode: 0o600 });
    runtime.writeFileSync("/shared/cache/pip/wheel.whl", "PK", { mode: 0o600 });
    runtime.writeFileSync("/shared/cache/some-other-tool/state.db", "sqlite", { mode: 0o600 });
    runtime.setNow(now);

    let stdoutData = "";
    const code = await new DoctorCommand().execute({
      args: ["--fix"],
      runtime,
      stdout: (chunk) => {
        stdoutData += chunk;
      },
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(stdoutData).toContain("· Left alone under AGENT_STATUSBAR_CACHE_DIR:");
    expect(stdoutData).not.toContain("✓ Removed orphaned root entries");
    for (const survivor of [
      "/shared/cache/notes.md",
      "/shared/cache/pip/wheel.whl",
      "/shared/cache/some-other-tool/state.db",
      "/shared/cache/transcript/old.json",
      "/shared/cache/width.json",
    ]) {
      expect(runtime.statSync(survivor)).not.toBeNull();
    }
    // Sweeping still runs: it only ever descends `<root>/<known-reading>/`.
    expect(runtime.statSync("/shared/cache/git-status/dormant.json")).toBeNull();
  });

  /**
   * An overridden root may be shared, so anyone can leave a name there that is a terminal sequence.
   * Every name doctor prints from the root (the root itself, each orphan, each link) reaches stdout
   * as visible `\u001b` text, never as a live ESC or BEL. `NO_COLOR` keeps the status tags'
   * own escapes out, so any ESC left in the output is one this run let through.
   */
  test("names in an overridden root holding ESC and BEL print escaped, on the Cache line and the Left alone line", async () => {
    const root = "/shared/ca\x1bche";
    const runtime = new MockPlatformRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: root, NO_COLOR: "1" },
    });
    runtime.homedir = () => "/test-home";
    await antigravityInstall.setup({}, compiledView(runtime));
    await claudeInstall.setup({}, compiledView(runtime));
    const directory = root + "/d\x1b]0;t\x07";
    const file = root + "/f\x1b[2Jx\x07";
    const link = root + "/l\x1b[31m\x07";
    runtime.mkdirSync(directory, { recursive: true, mode: 0o700 });
    runtime.writeFileSync(directory + "/state.db", "x", { mode: 0o600 });
    runtime.writeFileSync(file, "x", { mode: 0o600 });
    runtime.symlinkSync("/elsewhere", link);

    const report = await runDoctorStreams(runtime, []);
    const fixed = await runDoctorStreams(runtime, ["--fix"]);

    const cacheLine =
      "[WARN] Cache: /shared/ca\\u001bche (AGENT_STATUSBAR_CACHE_DIR): no readings cached yet" +
      " — orphaned: d\\u001b]0;t\\u0007/, f\\u001b[2Jx\\u0007 — symlink: l\\u001b[31m\\u0007 (left alone)";
    for (const out of [report.out, fixed.out]) {
      expect(out.split("\n").find((line) => line.includes(" Cache: "))).toBe(cacheLine);
    }
    expect(fixed.out.split("\n").find((line) => line.includes("Left alone"))).toBe(
      "  · Left alone under AGENT_STATUSBAR_CACHE_DIR: d\\u001b]0;t\\u0007/, f\\u001b[2Jx\\u0007" +
        " — an overridden root may hold files agent-statusbar does not own",
    );
    for (const stream of [report.out, report.err, fixed.out, fixed.err]) {
      expect(stream).not.toMatch(/[\x1b\x07]/);
    }
    // Escaping is for the terminal only: every entry is still there under its real name.
    expect(runtime.readFileSync(directory + "/state.db")).toBe("x");
    expect(runtime.readFileSync(file)).toBe("x");
    expect(runtime.lstatSync(link)?.isSymbolicLink()).toBe(true);
  });

  test("under the default root, --fix removes an ESC-named orphan by its real name and names it escaped, on stdout and on stderr", async () => {
    const runtime = new MockPlatformRuntime({ env: { NO_COLOR: "1" } });
    runtime.homedir = () => "/test-home";
    await antigravityInstall.setup({}, compiledView(runtime));
    await claudeInstall.setup({}, compiledView(runtime));
    const removable = DEFAULT_ROOT + "/w\x1b[2J\x07.json";
    const stuck = DEFAULT_ROOT + "/t\x1b]0;t\x07";
    runtime.writeFileSync(removable, "{}", { mode: 0o600 });
    runtime.mkdirSync(stuck, { recursive: true, mode: 0o700 });
    runtime.writeFileSync(stuck + "/old.json", "{}", { mode: 0o600 });
    const originalUnlinkSync = runtime.unlinkSync.bind(runtime);
    runtime.unlinkSync = (filePath: string): void => {
      if (filePath.startsWith(stuck + "/")) {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      originalUnlinkSync(filePath);
    };

    const { code, out, err } = await runDoctorStreams(runtime, ["--fix"]);

    expect(code).toBe(1);
    expect(out).toContain(
      "  ✓ Removed orphaned root entries: w\\u001b[2J\\u0007.json" +
        " (0 directory(ies), 1 file(s), 2 byte(s))\n",
    );
    expect(err).toBe(
      "  ✗ Removal failed for orphaned root entry " +
        DEFAULT_ROOT +
        "/t\\u001b]0;t\\u0007: some entries could not be removed\n",
    );
    expect(out).not.toMatch(/[\x1b\x07]/);
    expect(runtime.lstatSync(removable)).toBeNull();
    expect(runtime.readFileSync(stuck + "/old.json")).toBe("{}");
  });

  test("under an overridden root holding ESC, the insecure remedy names the reading directory escaped", async () => {
    const root = "/shared/ca\x1bche";
    const runtime = new MockPlatformRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: root, NO_COLOR: "1" },
    });
    runtime.homedir = () => "/test-home";
    await antigravityInstall.setup({}, compiledView(runtime));
    await claudeInstall.setup({}, compiledView(runtime));
    runtime.mkdirSync(root + "/git-status", { recursive: true, mode: 0o700 });
    runtime.writeFileSync(root + "/git-status/wide.json", "{}", { mode: 0o644 });

    const { out } = await runDoctorStreams(runtime, []);

    expect(cacheRemedyLine(out)).toBe(
      "💡 Remedy: Remove /shared/ca\\u001bche/git-status and let agent-statusbar recreate it",
    );
    expect(out).not.toMatch(/[\x1b\x07]/);
  });

  /**
   * `HOME`, `CLAUDE_CONFIG_DIR` and `COLORTERM` are the user's environment, and a settings file's
   * command is whatever is in it, so any of them can hold a terminal sequence. Every check's details,
   * remedy and hints, and every repair outcome, reach the streams as visible `\u001b` text.
   * `NO_COLOR` keeps the status tags' own escapes out, so any ESC or BEL left is one doctor let through.
   */
  const ESC_HOME = "/h\x1bome";
  const ESC_CLAUDE_DIR = "/x\x1b[31mred";
  const ESCAPED_HOME = "/h\\u001bome";
  const ESCAPED_CLAUDE_DIR = "/x\\u001b[31mred";
  function escHomeRuntime(): MockPlatformRuntime {
    return compiledMockRuntime(ESC_HOME, mockBuild("A"), {
      env: { NO_COLOR: "1", CLAUDE_CONFIG_DIR: ESC_CLAUDE_DIR },
    });
  }

  test("a COLORTERM holding ESC and BEL reads escaped on the Theme line", async () => {
    const runtime = new MockPlatformRuntime({
      env: { COLORTERM: "\x1b]0;pwn\x07", NO_COLOR: "1" },
    });

    const { out, err } = await runDoctorStreams(runtime, []);

    expect(out.split("\n").find((line) => line.includes(" Theme:"))).toBe(
      "[OK]   Theme: auto → classic (COLORTERM=\\u001b]0;pwn\\u0007); colour off (NO_COLOR is set)",
    );
    expectNoLiveControls(out, err);
  });

  test("a HOME and a CLAUDE_CONFIG_DIR holding ESC read escaped in every check's details and remedy", async () => {
    // Nothing set up: each settings check names the file it did not find.
    const missing = await runDoctorStreams(escHomeRuntime(), []);

    expect(checkLines(missing.out, "Config")).toEqual({
      line: expect.stringContaining(`${ESCAPED_HOME}/.config/agent-statusbar/config.toml`),
      remedy: undefined,
    });
    expect(checkLines(missing.out, "Antigravity CLI Settings")).toEqual({
      line: expect.stringContaining(`${ESCAPED_HOME}/.gemini/antigravity-cli/settings.json`),
      remedy: expect.any(String),
    });
    expect(checkLines(missing.out, "Claude Code Status Lines")).toEqual({
      line: expect.stringContaining(`${ESCAPED_CLAUDE_DIR}/settings.json`),
      remedy: expect.any(String),
    });
    expect(checkLines(missing.out, "Claude Code Agent-Panel Mod")).toEqual({
      line: expect.stringContaining(`${ESCAPED_CLAUDE_DIR}/skills/agent-statusbar`),
      remedy: expect.any(String),
    });
    expect(checkLines(missing.out, "Cache").line).toContain(
      `${ESCAPED_HOME}/.cache/agent-statusbar`,
    );

    // Set up, then broken: the Claude settings by-hand remedy and the staged-binary remedy name paths.
    const runtime = escHomeRuntime();
    await antigravityInstall.setup({}, runtime);
    await claudeInstall.setup({}, runtime);
    runtime.writeFileSync(ESC_CLAUDE_DIR + "/settings.json", "{ not json");
    const binary = ESC_HOME + "/.local/share/agent-statusbar/bin/agent-statusbar";
    runtime.unlinkSync(binary);
    runtime.mkdirSync(binary, { recursive: true });
    const escapedBinary = `${ESCAPED_HOME}/.local/share/agent-statusbar/bin/agent-statusbar`;

    const broken = await runDoctorStreams(runtime, []);

    expect(checkLines(broken.out, "Antigravity CLI Settings").line).toContain(escapedBinary);
    expect(checkLines(broken.out, "Antigravity Plugin Files").line).toContain(
      `${ESCAPED_HOME}/.gemini/antigravity-cli/plugins/agent-statusbar`,
    );
    expect(checkLines(broken.out, "Claude Code Status Lines")).toEqual({
      line: expect.stringMatching(/^\[FAIL\] /),
      remedy: expect.stringContaining(`${ESCAPED_CLAUDE_DIR}/settings.json`),
    });
    expect(checkLines(broken.out, "Claude Code Agent-Panel Mod").line).toContain(
      `${ESCAPED_CLAUDE_DIR}/skills/agent-statusbar`,
    );
    expect(checkLines(broken.out, "Staged agent-statusbar Binary")).toEqual({
      line: expect.stringContaining(escapedBinary),
      remedy: expect.stringContaining(escapedBinary),
    });
    expectNoLiveControls(missing.out, missing.err, broken.out, broken.err);
  });

  test("--fix prints the paths it staged and configured escaped, and writes them under their real names", async () => {
    const runtime = setUpByStagedFiles(escHomeRuntime(), ESC_HOME, ESC_CLAUDE_DIR);
    const binary = ESC_HOME + "/.local/share/agent-statusbar/bin/agent-statusbar";

    const { code, out, err } = await runDoctorStreams(runtime, ["--fix"]);

    expect(code).toBe(0);
    expect(out.slice(out.indexOf("\n🔧"))).toBe(
      "\n🔧 Auto-repair in progress...\n" +
        `  ✓ Staged agent-statusbar binary at ${ESCAPED_HOME}/.local/share/agent-statusbar/bin/agent-statusbar\n` +
        "  ✓ Configured statusLine for antigravity in" +
        ` ${ESCAPED_HOME}/.gemini/antigravity-cli/settings.json\n` +
        `  ✓ Staged antigravity plugin files in ${ESCAPED_HOME}/.gemini/antigravity-cli/plugins/agent-statusbar\n` +
        `  ✓ Configured statusLine for claude in ${ESCAPED_CLAUDE_DIR}/settings.json\n` +
        `  ✓ Mod: ${ESCAPED_CLAUDE_DIR}/skills/agent-statusbar (staged)\n` +
        "  ✓ Repaired: antigravity, claude\n" +
        "  ✓ Repair completed successfully.\n",
    );
    expect(err).toBe("");
    expectNoLiveControls(out);
    // The escape is for the terminal only: every file is at its real path and names the real binary.
    expect(runtime.statSync(binary)).not.toBeNull();
    const claude = JSON.parse(runtime.readFileSync(ESC_CLAUDE_DIR + "/settings.json"));
    expect(claude.statusLine.command).toBe(`'${binary}' statusline claude`);
    expect(
      runtime.readFileSync(ESC_CLAUDE_DIR + "/skills/agent-statusbar/hooks/staged-binary.ts"),
    ).toContain(JSON.stringify(binary));
    const antigravity = JSON.parse(
      runtime.readFileSync(ESC_HOME + "/.gemini/antigravity-cli/settings.json"),
    );
    expect(antigravity.statusLine.command).toBe(`'${binary}' statusline`);
  });

  test("--fix prints a staging failure, a repair failure, a plugin-files failure and a kept foreign line escaped", async () => {
    const binary = ESC_HOME + "/.local/share/agent-statusbar/bin/agent-statusbar";
    const antigravitySettings = ESC_HOME + "/.gemini/antigravity-cli/settings.json";

    const staging = await runDoctorStreams(
      failingRename(setUpByStagedFiles(escHomeRuntime(), ESC_HOME, ESC_CLAUDE_DIR), binary),
      ["--fix"],
    );
    const repair = await runDoctorStreams(failingRename(escHomeRuntime(), antigravitySettings), [
      "--fix",
      "antigravity",
    ]);
    const foreign = escHomeRuntime();
    foreign.writeFileSync(
      ESC_CLAUDE_DIR + "/settings.json",
      JSON.stringify({ statusLine: { type: "command", command: "other\x1b]0;t\x07" } }),
    );
    const kept = await runDoctorStreams(foreign, ["--fix", "claude"]);
    const pluginDir = ESC_HOME + "/.gemini/antigravity-cli/plugins/agent-statusbar";
    const plugin = await runDoctorStreams(
      failingRename(escHomeRuntime(), pluginDir + "/plugin.json"),
      ["--fix", "antigravity"],
    );

    expect(staging.err).toBe(
      "  ✗ Staging failed: EACCES: permission denied, rename to" +
        ` '${ESCAPED_HOME}/.local/share/agent-statusbar/bin/agent-statusbar'\n` +
        "  ✗ Not repaired: antigravity, because the agent-statusbar binary could not be staged\n" +
        "  ✗ Not repaired: claude, because the agent-statusbar binary could not be staged\n",
    );
    expect(repair.err).toBe(
      "  ✗ Repair failed for antigravity: EACCES: permission denied, rename to" +
        ` '${ESCAPED_HOME}/.gemini/antigravity-cli/settings.json'\n`,
    );
    expect(kept.err).toBe(
      "  ✗ Repair kept a foreign status line for claude: statusLine runs other\\u001b]0;t\\u0007," +
        " a command agent-statusbar's setup does not write." +
        " Run 'agent-statusbar setup claude --replace-existing' (this replaces that status-line command" +
        " and keeps settings.json.bak)\n",
    );
    expect(plugin.err).toBe(
      `  ✗ Staging antigravity plugin files in ${ESCAPED_HOME}/.gemini/antigravity-cli/plugins/agent-statusbar` +
        " failed: EACCES: permission denied, rename to" +
        ` '${ESCAPED_HOME}/.gemini/antigravity-cli/plugins/agent-statusbar/plugin.json'\n`,
    );
    for (const run of [staging, repair, kept, plugin]) {
      expect(run.code).toBe(1);
      expectNoLiveControls(run.out, run.err);
    }
    // The foreign command is kept byte for byte, ESC and BEL included.
    expect(
      JSON.parse(foreign.readFileSync(ESC_CLAUDE_DIR + "/settings.json")).statusLine.command,
    ).toBe("other\x1b]0;t\x07");
  });

  test("a file at a reading's name under an override is a WARN with the override remedy, and --fix leaves it", async () => {
    const now = new Date("2026-08-26T12:00:00.000Z");
    const runtime = new MockPlatformRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/shared/cache" },
    });
    runtime.homedir = () => "/test-home";
    await antigravityInstall.setup({}, compiledView(runtime));
    await claudeInstall.setup({}, compiledView(runtime));
    // A stray file holding `git-status`'s name: that reading's directory can never be created.
    runtime.writeFileSync("/shared/cache/git-status", "", { mode: 0o600 });
    runtime.setNow(now);

    let reportData = "";
    await new DoctorCommand().execute({
      args: [],
      runtime,
      stdout: (chunk) => {
        reportData += chunk;
      },
      stderr: () => {},
    });

    expect(reportData).toMatch(/\[WARN\]\S* Cache: [^\n]*orphaned: git-status\n/);
    expect(reportData).not.toMatch(/\[OK\]\S*\s+Cache/);
    expect(reportData).toContain(
      "Not removed under AGENT_STATUSBAR_CACHE_DIR — delete them yourself, or unset the override",
    );

    let fixData = "";
    const code = await new DoctorCommand().execute({
      args: ["--fix"],
      runtime,
      stdout: (chunk) => {
        fixData += chunk;
      },
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(fixData).toContain("· Left alone under AGENT_STATUSBAR_CACHE_DIR:");
    expect(fixData).not.toContain("✓ Removed orphaned root entries");
    expect(runtime.lstatSync("/shared/cache/git-status")?.isFile()).toBe(true);
  });

  test("--fix removes a file at a reading's name under the default root as an orphan", async () => {
    const now = new Date("2026-08-26T12:00:00.000Z");
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "/test-home";
    await antigravityInstall.setup({}, compiledView(runtime));
    await claudeInstall.setup({}, compiledView(runtime));
    runtime.writeFileSync(`${DEFAULT_ROOT}/git-status`, "", { mode: 0o600 });
    runtime.setNow(now);

    let stdoutData = "";
    const code = await new DoctorCommand().execute({
      args: ["--fix"],
      runtime,
      stdout: (chunk) => {
        stdoutData += chunk;
      },
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(stdoutData).toContain(
      "✓ Removed orphaned root entries: git-status (0 directory(ies), 1 file(s)",
    );
    expect(runtime.lstatSync(`${DEFAULT_ROOT}/git-status`)).toBeNull();
  });

  test("under an override, the insecure remedy names the reading directory and never the root", async () => {
    const now = new Date("2026-08-26T12:00:00.000Z");
    const runtime = new MockPlatformRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/shared/cache" },
    });
    runtime.homedir = () => "/test-home";
    runtime.setNow(now);
    await antigravityInstall.setup({}, compiledView(runtime));
    await claudeInstall.setup({}, compiledView(runtime));
    runtime.mkdirSync("/shared/cache/git-status", { recursive: true, mode: 0o700 });
    runtime.writeFileSync("/shared/cache/git-status/wide.json", "{}", { mode: 0o644 });
    // Another tool's file beside agent-statusbar's reading: removing the root would take it too.
    runtime.writeFileSync("/shared/cache/notes.md", "# mine", { mode: 0o600 });

    const report = await runDoctorStreams(runtime, []);

    expect(report.code).toBe(0);
    expect(report.out).toContain("[WARN]\x1b[0m Cache:");
    expect(report.out).toContain("1 path(s) wider than 0600/0700");
    expect(cacheRemedyLine(report.out)).toBe(
      "💡 Remedy: Remove /shared/cache/git-status and let agent-statusbar recreate it",
    );
    expect(report.out).not.toContain("Remove /shared/cache and");

    // `--fix` neither repairs modes nor removes anything under an override.
    const fixed = await runDoctorStreams(runtime, ["--fix"]);

    expect(fixed.code).toBe(0);
    expect(fixed.out).toContain("· Left alone under AGENT_STATUSBAR_CACHE_DIR:");
    expect(fixed.out).not.toContain("✓ Removed orphaned root entries");
    expect(cacheRemedyLine(fixed.out)).toBe(
      "💡 Remedy: Remove /shared/cache/git-status and let agent-statusbar recreate it",
    );
    expect(runtime.readFileSync("/shared/cache/notes.md")).toBe("# mine");
    expect(runtime.readFileSync("/shared/cache/git-status/wide.json")).toBe("{}");
  });

  test("under an override with wide paths in two readings, the remedy names both reading directories and no other", async () => {
    const now = new Date("2026-08-26T12:00:00.000Z");
    const runtime = new MockPlatformRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/shared/cache" },
    });
    runtime.homedir = () => "/test-home";
    runtime.setNow(now);
    await antigravityInstall.setup({}, compiledView(runtime));
    await claudeInstall.setup({}, compiledView(runtime));
    for (const reading of ["command", "git-status", "transcript-scan"]) {
      runtime.mkdirSync(`/shared/cache/${reading}`, { recursive: true, mode: 0o700 });
    }
    runtime.writeFileSync("/shared/cache/git-status/wide.json", "{}", { mode: 0o644 });
    runtime.writeFileSync("/shared/cache/command/wide.json", "{}", { mode: 0o644 });
    // A reading whose modes are the store's own is not named.
    runtime.writeFileSync("/shared/cache/transcript-scan/narrow.json", "{}", { mode: 0o600 });

    const { code, out } = await runDoctorStreams(runtime, []);

    expect(code).toBe(0);
    expect(out).toContain("2 path(s) wider than 0600/0700");
    expect(cacheRemedyLine(out)).toBe(
      "💡 Remedy: Remove /shared/cache/command, /shared/cache/git-status and let agent-statusbar recreate it",
    );
  });

  test("under the default root, the insecure remedy names the root", async () => {
    const now = new Date("2026-08-26T12:00:00.000Z");
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "/test-home";
    runtime.setNow(now);
    await antigravityInstall.setup({}, compiledView(runtime));
    await claudeInstall.setup({}, compiledView(runtime));
    runtime.mkdirSync(`${DEFAULT_ROOT}/git-status`, { recursive: true, mode: 0o700 });
    runtime.writeFileSync(`${DEFAULT_ROOT}/git-status/wide.json`, "{}", { mode: 0o644 });

    const { code, out } = await runDoctorStreams(runtime, []);

    expect(code).toBe(0);
    expect(out).toContain("1 path(s) wider than 0600/0700");
    expect(cacheRemedyLine(out)).toBe(
      `💡 Remedy: Remove ${DEFAULT_ROOT} and let agent-statusbar recreate it`,
    );
  });

  /**
   * With both agents configured, the cache is the only check that can warn, so the closing line
   * says whether `--fix` clears that cache warning: it removes orphans under the default root, and
   * neither touches an overridden root's orphans nor changes a path's mode.
   */
  test("the closing line offers --fix for the cache warnings --fix clears, and only those", async () => {
    const now = new Date("2026-08-26T12:00:00.000Z");
    async function closingLine(
      cacheDir: string | undefined,
      seed: (r: MockPlatformRuntime) => void,
    ) {
      const runtime = new MockPlatformRuntime({
        env: cacheDir ? { AGENT_STATUSBAR_CACHE_DIR: cacheDir } : {},
      });
      runtime.homedir = () => "/test-home";
      await antigravityInstall.setup({}, compiledView(runtime));
      await claudeInstall.setup({}, compiledView(runtime));
      seed(runtime);
      runtime.setNow(now);
      let out = "";
      await new DoctorCommand().execute({
        args: [],
        runtime,
        stdout: (chunk) => {
          out += chunk;
        },
        stderr: () => {},
      });
      expect(out).toContain("[WARN]\x1b[0m Cache:");
      return out.trimEnd().split("\n").at(-1);
    }

    expect(await closingLine(undefined, (r) => seedDormantCache(r, now))).toBe(
      "💡 Tip: Run 'agent-statusbar doctor --fix' to automatically resolve configuration warnings.",
    );
    expect(
      await closingLine("/shared/cache", (r) => seedDormantCache(r, now, "/shared/cache")),
    ).toBe("💡 Each warning above names its own remedy.");
    expect(
      await closingLine("/cache", (r) =>
        r.writeFileSync("/cache/command/intruder.json", "{}", { mode: 0o644 }),
      ),
    ).toBe("💡 Each warning above names its own remedy.");
  });
});

/** The default root: orphan removal is only ever offered for a root agent-statusbar chose itself. */
const DEFAULT_ROOT = "/test-home/.cache/agent-statusbar";

/** Every path {@link snapshotTree} finds outside {@link DEFAULT_ROOT}, with its content. */
function outsideCache(runtime: MockPlatformRuntime): Array<[string, string]> {
  return Object.entries(snapshotTree(runtime)).filter(([entry]) => !entry.startsWith(DEFAULT_ROOT));
}

/** The line printed under the Cache check, indentation stripped: its remedy, when it has one. */
function cacheRemedyLine(out: string): string | undefined {
  const lines = out.split("\n");
  const at = lines.findIndex((line) => line.includes(" Cache: "));
  return at === -1 ? undefined : lines[at + 1]?.trim();
}
const LIVE_ENTRY = `${DEFAULT_ROOT}/git-status/live.json`;
const DORMANT_CURSOR = `${DEFAULT_ROOT}/git-status/dormant.json`;
const DORMANT_CONTAINER = `${DEFAULT_ROOT}/git-status/killed`;

/**
 * A root in a dormant state seen in real use: one live entry, one entry nobody has touched in over
 * a week, one container whose refresh was killed before it published, and two orphans that are not
 * readings of this build, a `transcript/` tree and a `width.json` file.
 */
function seedDormantCache(runtime: MockPlatformRuntime, now: Date, root = DEFAULT_ROOT): void {
  const at = (offsetMs: number, filePath: string, contents: string): void => {
    runtime.setNow(new Date(now.getTime() - offsetMs));
    runtime.writeFileSync(filePath, contents, { mode: 0o600 });
  };
  const MINUTE_MS = 60 * 1000;
  const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const container = `${root}/git-status/killed`;

  runtime.mkdirSync(`${root}/git-status`, { recursive: true, mode: 0o700 });
  at(MINUTE_MS, `${root}/git-status/live.json`, "{}");
  at(8 * 24 * 60 * MINUTE_MS, `${root}/git-status/dormant.json`, "{}");

  runtime.mkdirSync(container, { recursive: true, mode: 0o700 });
  at(2 * 60 * MINUTE_MS, `${container}/1.claim`, `1.${owner}.owner`);
  at(2 * 60 * MINUTE_MS, `${container}/1.${owner}.owner`, owner);

  runtime.mkdirSync(`${root}/transcript`, { recursive: true, mode: 0o700 });
  at(MINUTE_MS, `${root}/transcript/old.json`, "{}");
  at(MINUTE_MS, `${root}/width.json`, "{}");
  runtime.setNow(now);
}

/**
 * The real adapter with a temporary home and no cache override, so the root is the default, and
 * an executable at the staged path there, so a from-source `--fix` repairs instead of refusing.
 */
function rooted(home: string): PlatformRuntime {
  const staged = path.join(home, ".local", "share", "agent-statusbar", "bin", "agent-statusbar");
  fs.mkdirSync(path.dirname(staged), { recursive: true });
  fs.writeFileSync(staged, "", { mode: 0o755 });
  const base = new BunRuntimeAdapter();
  return withRuntime(base, {
    homedir: () => home,
    env: (name) =>
      name === "AGENT_STATUSBAR_CACHE_DIR" ||
      name === "XDG_CACHE_HOME" ||
      name === "CLAUDE_CONFIG_DIR"
        ? undefined
        : base.env(name),
  });
}

/**
 * `doctor --fix` against a real filesystem, to pin the adapter semantics beneath the mock.
 *
 * `MockPlatformRuntime` follows a recorded final directory link, but it does not resolve links in
 * intermediate path components. The real adapter case remains the proof that every child path in
 * a recursive walk has the host filesystem's link semantics.
 */
describe("DoctorCommand --fix on a real filesystem", () => {
  test("a root-level symlink is left standing and its target is untouched", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-doctor-links-"));
    try {
      const root = path.join(temporary, ".cache", "agent-statusbar");
      const victim = path.join(temporary, "victim");
      fs.mkdirSync(path.join(root, "git-status"), { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.join(victim, "sub"), { recursive: true });
      fs.writeFileSync(path.join(victim, "important.txt"), "do not delete");
      fs.writeFileSync(path.join(victim, "sub", "nested.txt"), "nor this");
      fs.symlinkSync(victim, path.join(root, "oldcache"));
      // A real orphan beside it, so a `--fix` that removes nothing at all cannot pass.
      fs.mkdirSync(path.join(root, "transcript"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(root, "transcript", "old.json"), "{}", { mode: 0o600 });

      const before = fs.readdirSync(victim).sort();
      let stdoutData = "";
      const code = await new DoctorCommand().execute({
        args: ["--fix"],
        runtime: rooted(temporary),
        stdout: (chunk) => {
          stdoutData += chunk;
        },
        stderr: () => {},
      });

      expect(code).toBe(0);
      expect(stdoutData).toContain("symlink: oldcache (left alone)");
      expect(stdoutData).not.toContain("oldcache/ (");
      expect(stdoutData).toContain("✓ Removed orphaned root entries: transcript/");

      // The link is still a link, and the tree it points at is byte for byte what it was.
      expect(fs.lstatSync(path.join(root, "oldcache")).isSymbolicLink()).toBe(true);
      expect(fs.readdirSync(victim).sort()).toEqual(before);
      expect(fs.readFileSync(path.join(victim, "important.txt"), "utf8")).toBe("do not delete");
      expect(fs.readFileSync(path.join(victim, "sub", "nested.txt"), "utf8")).toBe("nor this");
      expect(fs.existsSync(path.join(root, "transcript"))).toBe(false);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  test("an orphan directory holding a link is removed, by unlinking the link, and the link's target is untouched", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-doctor-orphan-link-"));
    try {
      const root = path.join(temporary, ".cache", "agent-statusbar");
      const outside = path.join(temporary, "outside");
      const target = path.join(outside, "keep.txt");
      fs.mkdirSync(path.join(root, "git-status"), { recursive: true, mode: 0o700 });
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(target, "outside the cache root");
      // A leftover tree with a file, a nested directory, and links to a file and to a directory
      // outside the root: removing the tree must take the links and leave what they point at.
      const orphan = path.join(root, "transcript");
      fs.mkdirSync(path.join(orphan, "nested"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(orphan, "old.json"), "{}", { mode: 0o600 });
      fs.symlinkSync(target, path.join(orphan, "nested", "to-file"));
      fs.symlinkSync(outside, path.join(orphan, "to-directory"));

      let stdoutData = "";
      const code = await new DoctorCommand().execute({
        args: ["--fix"],
        runtime: rooted(temporary),
        stdout: (chunk) => {
          stdoutData += chunk;
        },
        stderr: () => {},
      });

      expect(code).toBe(0);
      expect(stdoutData).toContain("✓ Removed orphaned root entries: transcript/");
      expect(fs.existsSync(orphan)).toBe(false);
      expect(fs.readdirSync(root)).toEqual(["git-status"]);
      expect(fs.readFileSync(target, "utf8")).toBe("outside the cache root");
      expect(fs.readdirSync(outside)).toEqual(["keep.txt"]);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  test("an overridden root's insecure remedy names the reading directory, not the root", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-doctor-wide-"));
    try {
      const base = new BunRuntimeAdapter();
      const wide = path.join(temporary, "git-status", "wide.json");
      fs.mkdirSync(path.dirname(wide), { recursive: true, mode: 0o700 });
      fs.writeFileSync(wide, "{}");
      fs.chmodSync(wide, 0o644);
      fs.writeFileSync(path.join(temporary, "notes.md"), "# mine");

      let stdoutData = "";
      const code = await new DoctorCommand().execute({
        args: [],
        runtime: withRuntime(base, {
          homedir: () => temporary,
          env: (name) =>
            name === "AGENT_STATUSBAR_CACHE_DIR"
              ? temporary
              : name === "CLAUDE_CONFIG_DIR"
                ? undefined
                : base.env(name),
        }),
        stdout: (chunk) => {
          stdoutData += chunk;
        },
        stderr: () => {},
      });

      expect(code).toBe(0);
      expect(stdoutData).toContain("1 path(s) wider than 0600/0700");
      expect(cacheRemedyLine(stdoutData)).toBe(
        `💡 Remedy: Remove ${path.join(temporary, "git-status")} and let agent-statusbar recreate it`,
      );
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });
});

async function doctor(
  runtime: PlatformRuntime,
  args: Array<string> = [],
): Promise<{ code: number; out: string; err: string; lines: Array<string> }> {
  let out = "";
  let err = "";
  const code = await new DoctorCommand().execute({
    args,
    runtime,
    stdout: (chunk) => {
      out += chunk;
    },
    stderr: (chunk) => {
      err += chunk;
    },
  });
  return { code, out, err, lines: out.split("\n") };
}

const bytesAt = (runtime: MockPlatformRuntime, filePath: string): Buffer =>
  Buffer.from(runtime.readFileRangeBytes(filePath, 0, runtime.statSync(filePath)!.size));

/**
 * Doctor checks the one staged binary both providers run, byte for byte against the
 * running executable when doctor is compiled, and only when a provider runs agent-statusbar's own
 * command. `--fix` stages it only when nothing is there.
 */
describe("DoctorCommand checks the staged agent-statusbar binary", () => {
  const CHECK = "Staged agent-statusbar Binary";
  const COMPILED_MISSING_REMEDY =
    "Run 'agent-statusbar doctor --fix', or 'setup' from the agent-statusbar binary you want staged";
  const SOURCE_MISSING_REMEDY =
    "Build agent-statusbar and run its setup: 'bun run build' then 'dist/agent-statusbar setup <agent>'";
  const STALE_REMEDY =
    "Run 'setup' from the agent-statusbar binary you want staged (for example 'agent-statusbar setup claude')";
  const NOT_A_BINARY_REMEDY = `Remove ${STAGED_BINARY_PATH}, then ${STALE_REMEDY.replace("Run", "run")}`;

  /**
   * Both providers set up with agent-statusbar's own commands, then the staged binary deleted, so nothing
   * is at the staged path. From source unless `runtime` is compiled.
   */
  async function configured(runtime = new MockPlatformRuntime()): Promise<MockPlatformRuntime> {
    runtime.homedir = () => "/test-home";
    await antigravityInstall.setup({}, compiledView(runtime));
    await claudeInstall.setup({}, compiledView(runtime));
    runtime.unlinkSync(STAGED_BINARY_PATH);
    return runtime;
  }

  /** {@link configured}, compiled from a build holding `mockBuild("A")`. */
  async function configuredCompiled(): Promise<MockPlatformRuntime> {
    return configured(compiledMockRuntime("/test-home", mockBuild("A")));
  }

  /** The check line and the remedy line under it, each undefined when not printed. */
  interface PrintedCheck {
    line: string | undefined;
    remedy: string | undefined;
  }

  /** The check line and the remedy line under it, if any. */
  function printed(out: string): PrintedCheck {
    const lines = out.split("\n");
    const at = lines.findIndex((line) => line.includes(` ${CHECK}: `));
    if (at === -1) {
      return { line: undefined, remedy: undefined };
    }
    const remedy = /^\s+💡 Remedy: (.*)$/.exec(lines[at + 1] ?? "")?.[1];
    return { line: lines[at], remedy };
  }

  test("missing, compiled: fails, names the path, is fixable, and exits 1", async () => {
    const { code, out } = await doctor(await configuredCompiled());

    expect(printed(out)).toEqual({
      line: `\x1b[31m[FAIL]\x1b[0m ${CHECK}: Not found at ${STAGED_BINARY_PATH}`,
      remedy: COMPILED_MISSING_REMEDY,
    });
    expect(out).toContain("💡 Tip: Run 'agent-statusbar doctor --fix'");
    expect(code).toBe(1);
  });

  test("missing, from source: fails with the build remedy, and is not fixable", async () => {
    const { code, out } = await doctor(await configured());

    expect(printed(out)).toEqual({
      line: `\x1b[31m[FAIL]\x1b[0m ${CHECK}: Not found at ${STAGED_BINARY_PATH}`,
      remedy: SOURCE_MISSING_REMEDY,
    });
    // Both settings checks are ok, so nothing on screen is fixable.
    expect(out).not.toContain("💡 Tip:");
    expect(code).toBe(1);
  });

  for (const [label, place] of [
    [
      "a directory",
      (runtime: MockPlatformRuntime) => runtime.mkdirSync(STAGED_BINARY_PATH, { recursive: true }),
    ],
    [
      "a broken link",
      (runtime: MockPlatformRuntime) =>
        runtime.symlinkSync("/nowhere/agent-statusbar", STAGED_BINARY_PATH),
    ],
  ] as const) {
    test(`${label} at the staged path fails as not a regular file, never fixable, compiled or not`, async () => {
      for (const runtime of [await configured(), await configuredCompiled()]) {
        place(runtime);
        const { code, out } = await doctor(runtime);
        expect(printed(out)).toEqual({
          line: `\x1b[31m[FAIL]\x1b[0m ${CHECK}: ${STAGED_BINARY_PATH} is not a regular file`,
          remedy: NOT_A_BINARY_REMEDY,
        });
        expect(code).toBe(1);
      }
    });
  }

  test("a staged file without an execute bit fails, never fixable, and --fix leaves it", async () => {
    const runtime = await configuredCompiled();
    // Bytes other than the running build's, so restaging it would change them as well as the mode.
    runtime.writeFileBytesSync(STAGED_BINARY_PATH, mockBuild("older"), { mode: 0o644 });

    const { out } = await doctor(runtime);
    expect(printed(out)).toEqual({
      line: `\x1b[31m[FAIL]\x1b[0m ${CHECK}: ${STAGED_BINARY_PATH} is not executable`,
      remedy: NOT_A_BINARY_REMEDY,
    });

    const fixed = await doctor(runtime, ["--fix"]);
    expect(fixed.out).not.toContain("Staged agent-statusbar binary at");
    expect(runtime.statSync(STAGED_BINARY_PATH)?.mode).toBe(0o644);

    // A named --fix runs the adapter repair, which is when --fix stages a missing binary. Something
    // is at the path, so it still stages nothing.
    const named = await doctor(runtime, ["--fix", "claude"]);
    expect(named.out).toContain("✓ Repaired: claude\n");
    expect(named.out).not.toContain("Staged agent-statusbar binary at");
    expect(bytesAt(runtime, STAGED_BINARY_PATH).equals(mockBuild("older"))).toBe(true);
    expect(runtime.statSync(STAGED_BINARY_PATH)?.mode).toBe(0o644);
  });

  test("stale, compiled: warns, naming setup and never --fix, without failing doctor", async () => {
    const runtime = await configuredCompiled();
    runtime.writeFileBytesSync(STAGED_BINARY_PATH, mockBuild("older"), { mode: 0o755 });

    const { code, out } = await doctor(runtime);

    expect(printed(out)).toEqual({
      line: `\x1b[33m[WARN]\x1b[0m ${CHECK}: ${STAGED_BINARY_PATH} differs from the running agent-statusbar (${MOCK_BUILD_PATH})`,
      remedy: STALE_REMEDY,
    });
    expect(STALE_REMEDY).not.toContain("--fix");
    expect(out).not.toContain("💡 Tip:");
    expect(out).toContain("💡 Each warning above names its own remedy.");
    expect(code).toBe(0);
  });

  test("an unreadable running binary fails, naming it rather than the staged copy", async () => {
    const runtime = await configuredCompiled();
    runtime.writeFileBytesSync(STAGED_BINARY_PATH, mockBuild("A"), { mode: 0o755 });
    runtime.unlinkSync(MOCK_BUILD_PATH);

    const { code, out } = await doctor(runtime);

    expect(printed(out)).toEqual({
      line: `\x1b[31m[FAIL]\x1b[0m ${CHECK}: The running agent-statusbar (${MOCK_BUILD_PATH}) could not be read to compare: ${MOCK_BUILD_PATH} is not a readable file`,
      remedy: "Rerun 'agent-statusbar doctor' from an agent-statusbar binary you can read",
    });
    expect(code).toBe(1);
    expect(bytesAt(runtime, STAGED_BINARY_PATH).equals(mockBuild("A"))).toBe(true);
  });

  test("identical, compiled: ok, saying it matches the running binary", async () => {
    const runtime = await configuredCompiled();
    runtime.writeFileBytesSync(STAGED_BINARY_PATH, mockBuild("A"), { mode: 0o755 });

    const { code, out } = await doctor(runtime);

    expect(printed(out)).toEqual({
      line: `\x1b[32m[OK]\x1b[0m   ${CHECK}: ${STAGED_BINARY_PATH} matches the running agent-statusbar (${MOCK_BUILD_PATH})`,
      remedy: undefined,
    });
    expect(out).toContain("✨ All systems healthy and ready!");
    expect(code).toBe(0);
  });

  test("present and executable, from source: ok, saying the byte comparison was skipped", async () => {
    const runtime = await configured();
    // Any bytes: from source there is no running executable to compare them with.
    runtime.writeFileBytesSync(STAGED_BINARY_PATH, mockBuild("anything"), { mode: 0o755 });

    const { code, out } = await doctor(runtime);

    expect(printed(out)).toEqual({
      line: `\x1b[32m[OK]\x1b[0m   ${CHECK}: ${STAGED_BINARY_PATH} is executable; byte comparison skipped because doctor is running from source`,
      remedy: undefined,
    });
    expect(code).toBe(0);
  });

  test("printed once, after both providers' settings checks and Claude's hooks check, before the cache", async () => {
    const runtime = await configuredCompiled();
    runtime.writeFileSync(
      CLAUDE_SETTINGS_PATH,
      JSON.stringify({
        ...JSON.parse(runtime.readFileSync(CLAUDE_SETTINGS_PATH)),
        disableAllHooks: true,
      }),
    );

    const { lines } = await doctor(runtime);

    const at = (name: string) => lines.findIndex((line) => line.includes(` ${name}:`));
    expect(lines.filter((line) => line.includes(` ${CHECK}:`))).toHaveLength(1);
    expect(at("Antigravity CLI Settings")).toBeLessThan(at("Claude Code Status Lines"));
    expect(at("Claude Code Status Lines")).toBeLessThan(at("Claude Code Hooks"));
    expect(at("Claude Code Hooks")).toBeLessThan(at(CHECK));
    expect(at(CHECK)).toBeLessThan(at("Cache"));
  });

  test("check absent when no provider runs agent-statusbar's own command", async () => {
    const commands = [
      "ccstatusline",
      // What an older setup wrote: a bare PATH command, and the plugin directory's copy.
      "agent-statusbar statusline claude",
      "'/test-home/.gemini/antigravity-cli/plugins/agent-statusbar/dist/agent-statusbar' statusline",
    ];
    const fresh = compiledMockRuntime("/test-home");
    expect((await doctor(fresh)).out).not.toContain(CHECK);
    for (const command of commands) {
      const runtime = compiledMockRuntime("/test-home");
      runtime.writeFileSync(
        ANTIGRAVITY_SETTINGS_PATH,
        JSON.stringify({ statusLine: { type: "command", command, enabled: true } }),
      );
      runtime.writeFileSync(
        CLAUDE_SETTINGS_PATH,
        JSON.stringify({ statusLine: { type: "command", command } }),
      );
      expect({ command, out: (await doctor(runtime)).out.includes(CHECK) }).toEqual({
        command,
        out: false,
      });
    }
  });

  test("--fix compiled restores a deleted staged binary, and a rerun of doctor reports ok", async () => {
    const runtime = await configuredCompiled();
    runtime.writeFileBytesSync(STAGED_BINARY_PATH, mockBuild("A"), { mode: 0o755 });
    runtime.unlinkSync(STAGED_BINARY_PATH);

    const fixed = await doctor(runtime, ["--fix"]);

    expect(fixed.code).toBe(0);
    expect(fixed.out).toContain(`  ✓ Staged agent-statusbar binary at ${STAGED_BINARY_PATH}\n`);
    // --fix is the remedy, so it is not printed under --fix.
    expect(printed(fixed.out).remedy).toBeUndefined();
    expect(fixed.out).not.toContain("Nothing to repair");
    expect(bytesAt(runtime, STAGED_BINARY_PATH).equals(mockBuild("A"))).toBe(true);
    expect(runtime.statSync(STAGED_BINARY_PATH)?.mode).toBe(0o755);

    const rerun = await doctor(runtime);
    expect(printed(rerun.out).line).toContain(`[OK]\x1b[0m   ${CHECK}:`);
    expect(rerun.code).toBe(0);
  });

  test("--fix compiled leaves stale bytes unchanged", async () => {
    const runtime = await configuredCompiled();
    runtime.writeFileBytesSync(STAGED_BINARY_PATH, mockBuild("older"), { mode: 0o755 });
    const before = runtime.statSync(STAGED_BINARY_PATH)!.mtimeMs;
    runtime.setNow(new Date(before + 60_000));

    for (const args of [["--fix"], ["--fix", "claude"]]) {
      const fixed = await doctor(runtime, args);
      expect({ args, staged: fixed.out.includes("Staged agent-statusbar binary at") }).toEqual({
        args,
        staged: false,
      });
      expect(printed(fixed.out).remedy).toBe(STALE_REMEDY);
      expect(bytesAt(runtime, STAGED_BINARY_PATH).equals(mockBuild("older"))).toBe(true);
      expect(runtime.statSync(STAGED_BINARY_PATH)!.mtimeMs).toBe(before);
    }
  });

  test("--fix from source with nothing staged refuses after the cache sweep and writes no settings, mod or plugin files", async () => {
    const REFUSAL =
      "error: doctor --fix configures the staged agent-statusbar binary, which is missing, and this is running from source; build it first: 'bun run build' then 'dist/agent-statusbar doctor --fix'\n";

    // A fresh home: agent-statusbar is set up for no agent, and the cache holds a dormant container.
    const fresh = new MockPlatformRuntime();
    fresh.homedir = () => "/test-home";
    const now = new Date("2026-08-26T12:00:00.000Z");
    seedDormantCache(fresh, now);
    fresh.setNow(now);
    const freshFix = await doctor(fresh, ["--fix"]);
    expect(freshFix.code).toBe(1);
    expect(freshFix.err).toBe(REFUSAL);
    expect(freshFix.out).not.toContain("Repair completed successfully");
    // The cache sweep still runs first.
    expect(freshFix.out).toContain("✓ Swept git-status: 1 container(s), 3 file(s)");
    expect(fresh.statSync(CLAUDE_SETTINGS_PATH)).toBeNull();
    expect(fresh.statSync(ANTIGRAVITY_SETTINGS_PATH)).toBeNull();
    expect(fresh.readdirSync(CLAUDE_MOD_DIR)).toEqual([]);
    expect(fresh.readdirSync("/test-home/.gemini/antigravity-cli/plugins/agent-statusbar")).toEqual(
      [],
    );
    expect(fresh.lstatSync(STAGED_BINARY_PATH)).toBeNull();

    // Configured, then the binary deleted: a named agent is refused too, and nothing is rewritten.
    const owned = await configured();
    const claudeBefore = owned.readFileSync(CLAUDE_SETTINGS_PATH);
    const ownedFix = await doctor(owned, ["--fix", "claude"]);
    expect(ownedFix.code).toBe(1);
    expect(ownedFix.err).toBe(REFUSAL);
    expect(ownedFix.out).not.toContain("Configured statusLine");
    expect(owned.readFileSync(CLAUDE_SETTINGS_PATH)).toBe(claudeBefore);
    expect(owned.statSync(`${CLAUDE_SETTINGS_PATH}.bak`)).toBeNull();
    expect(owned.lstatSync(STAGED_BINARY_PATH)).toBeNull();
  });

  test("plain doctor from source with nothing staged ends with the build-first tip when a check is fixable, never the --fix tip", async () => {
    const BUILD_FIRST_TIP =
      "\n💡 Tip: --fix needs the staged binary; build it first: 'bun run build' then 'dist/agent-statusbar doctor --fix'\n";

    // A fresh home: both agents warn, naming setup, and neither is fixable, so no tip.
    const fresh = new MockPlatformRuntime();
    fresh.homedir = () => "/test-home";
    const freshRun = await doctor(fresh);
    expect(freshRun.code).toBe(0);
    expect(freshRun.out).not.toContain("Run 'agent-statusbar doctor --fix'");
    expect(freshRun.out.endsWith("\n💡 Each warning above names its own remedy.\n")).toBe(true);

    // Both settings files hold another tool's status line, so Cache is the only fixable check.
    const cacheOnly = new MockPlatformRuntime();
    cacheOnly.homedir = () => "/test-home";
    const foreign = JSON.stringify({ statusLine: { type: "command", command: "other-tool" } });
    cacheOnly.writeFileSync(CLAUDE_SETTINGS_PATH, foreign, { mode: 0o600 });
    cacheOnly.writeFileSync(ANTIGRAVITY_SETTINGS_PATH, foreign, { mode: 0o600 });
    const now = new Date("2026-08-26T12:00:00.000Z");
    seedDormantCache(cacheOnly, now);
    cacheOnly.setNow(now);
    const cacheRun = await doctor(cacheOnly);
    expect(cacheRun.code).toBe(0);
    expect(cacheRun.out).toContain("[WARN]\x1b[0m Cache:");
    expect(cacheRun.out).not.toContain("Run 'agent-statusbar doctor --fix'");
    expect(cacheRun.out.endsWith(BUILD_FIRST_TIP)).toBe(true);
  });

  test("a fresh-HOME bare doctor --fix sets up no agent: it writes nothing outside the cache and names setup", async () => {
    const NOT_SET_UP =
      "  ✓ Nothing to repair: agent-statusbar is not set up for any agent. Run 'agent-statusbar setup antigravity' or 'agent-statusbar setup claude'.\n";
    const now = new Date("2026-08-26T12:00:00.000Z");

    // Compiled, with an empty cache: the sweep does nothing.
    const fresh = compiledMockRuntime("/test-home", mockBuild("A"));
    const freshBefore = outsideCache(fresh);
    const fixed = await doctor(fresh, ["--fix"]);
    expect(fixed.code).toBe(0);
    expect(fixed.err).toBe("");
    expect(fixed.out.slice(fixed.out.indexOf("\n🔧"))).toBe(
      "\n🔧 Auto-repair in progress...\n" + NOT_SET_UP,
    );
    expect(outsideCache(fresh)).toEqual(freshBefore);

    // Compiled, with a dormant container: the sweep acts, and the same line follows it.
    const cached = compiledMockRuntime("/test-home", mockBuild("A"));
    seedDormantCache(cached, now);
    cached.setNow(now);
    const cachedBefore = outsideCache(cached);
    const swept = await doctor(cached, ["--fix"]);
    expect(swept.code).toBe(0);
    expect(swept.out).toContain("✓ Swept git-status: 1 container(s), 3 file(s)");
    expect(swept.out.endsWith(NOT_SET_UP)).toBe(true);
    expect(outsideCache(cached)).toEqual(cachedBefore);

    // Named, a fresh home is still set up for that agent, and only that one.
    const named = compiledMockRuntime("/test-home", mockBuild("A"));
    const claudeFix = await doctor(named, ["--fix", "claude"]);
    expect(claudeFix.code).toBe(0);
    expect(claudeFix.out).toContain("✓ Repaired: claude\n");
    expect(JSON.parse(named.readFileSync(CLAUDE_SETTINGS_PATH)).statusLine.command).toBe(
      OWN_CLAUDE_MAIN,
    );
    expect(named.lstatSync("/test-home/.gemini")).toBeNull();
  });

  test("plain doctor on a fresh home names setup for each agent and points at the remedies, compiled and from source; --fix shows that remedy", async () => {
    const fromSource = new MockPlatformRuntime();
    fromSource.homedir = () => "/test-home";
    for (const runtime of [compiledMockRuntime("/test-home", mockBuild("A")), fromSource]) {
      const plain = await doctor(runtime);
      expect(plain.code).toBe(0);
      expect(plain.out.endsWith("\n💡 Each warning above names its own remedy.\n")).toBe(true);
      // Under --fix the remedy is still printed: a bare --fix does not clear it.
      const fixed = await doctor(runtime, ["--fix"]);
      for (const out of [plain.out, fixed.out]) {
        expect([
          checkLines(out, "Antigravity CLI Settings").remedy,
          checkLines(out, "Claude Code Status Lines").remedy,
          checkLines(out, "Claude Code Agent-Panel Mod").remedy,
        ]).toEqual([
          "Run 'agent-statusbar setup antigravity'",
          "Run 'agent-statusbar setup claude'",
          "Run 'agent-statusbar setup claude'",
        ]);
      }
    }
  });

  test("a staging failure under --fix is reported once, each skipped agent is not repaired, no settings are written, and it exits 1", async () => {
    class NoStaging extends MockPlatformRuntime {
      override renameSync(oldPath: string, newPath: string): void {
        if (newPath === STAGED_BINARY_PATH) {
          throw Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" });
        }
        super.renameSync(oldPath, newPath);
      }
    }
    const runtime = new NoStaging();
    runtime.homedir = () => "/test-home";
    setUpByStagedFiles(runtime);
    runtime.writeFileBytesSync(MOCK_BUILD_PATH, mockBuild("A"), { mode: 0o755 });
    runtime.setCompiledExecutablePath(MOCK_BUILD_PATH);
    const now = new Date("2026-08-26T12:00:00.000Z");
    seedDormantCache(runtime, now);
    runtime.setNow(now);

    const fixed = await doctor(runtime, ["--fix"]);

    expect(fixed.code).toBe(1);
    // The cache half of --fix still runs.
    expect(fixed.out).toContain("✓ Swept git-status: 1 container(s), 3 file(s)");
    expect(fixed.out).toContain("✓ Removed orphaned root entries: transcript/, width.json");
    expect(fixed.err).toBe(
      "  ✗ Staging failed: EACCES: permission denied, rename\n" +
        "  ✗ Not repaired: antigravity, because the agent-statusbar binary could not be staged\n" +
        "  ✗ Not repaired: claude, because the agent-statusbar binary could not be staged\n",
    );
    expect(fixed.out).not.toContain("Repaired:");
    expect(fixed.out).not.toContain("Repair completed successfully");
    // No settings file names a binary that is not there.
    expect(runtime.statSync(CLAUDE_SETTINGS_PATH)).toBeNull();
    expect(runtime.statSync(ANTIGRAVITY_SETTINGS_PATH)).toBeNull();
    expect(runtime.readdirSync(path.dirname(STAGED_BINARY_PATH))).toEqual([]);
  });

  test("the execute bit is read from a real filesystem", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-doctor-binary-"));
    try {
      const base = new BunRuntimeAdapter();
      const runtime = withRuntime(base, {
        homedir: () => home,
        cwd: () => home,
        env: (name) =>
          name === "AGENT_STATUSBAR_CONFIG"
            ? path.join(home, "config.toml")
            : name === "AGENT_STATUSBAR_CACHE_DIR"
              ? path.join(home, "cache")
              : name === "CLAUDE_CONFIG_DIR"
                ? undefined
                : base.env(name),
      });
      const build = path.join(home, "build", "agent-statusbar");
      fs.mkdirSync(path.dirname(build), { recursive: true });
      fs.writeFileSync(build, "#!/bin/sh\n", { mode: 0o755 });
      const compiled = withRuntime(runtime, { compiledExecutablePath: () => build });
      await antigravityInstall.setup({}, compiled);
      await claudeInstall.setup({}, compiled);
      const binary = path.join(
        home,
        ".local",
        "share",
        "agent-statusbar",
        "bin",
        "agent-statusbar",
      );
      // Set up, then the staged binary deleted: doctor starts from nothing at the staged path.
      fs.rmSync(binary);

      const missing = await doctor(runtime);
      expect(missing.out).toContain(`[FAIL]\x1b[0m ${CHECK}: Not found at ${binary}\n`);
      expect(missing.code).toBe(1);

      fs.mkdirSync(path.dirname(binary), { recursive: true });
      fs.writeFileSync(binary, "#!/bin/sh\n", { mode: 0o644 });
      const plain = await doctor(runtime);
      expect(plain.out).toContain(`[FAIL]\x1b[0m ${CHECK}: ${binary} is not executable\n`);

      fs.chmodSync(binary, 0o755);
      const staged = await doctor(runtime);
      expect(staged.out).toContain(`[OK]\x1b[0m   ${CHECK}: ${binary} is executable;`);
      expect(staged.code).toBe(0);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

/** Both providers set up from the compiled build `mockBuild("A")`, colour off. */
async function setUp(): Promise<MockPlatformRuntime> {
  const runtime = compiledMockRuntime("/test-home", mockBuild("A"), { env: { NO_COLOR: "1" } });
  await antigravityInstall.setup({}, runtime);
  await claudeInstall.setup({}, runtime);
  return runtime;
}

/** The by-hand remedy for `parts`, in the form `byHandRemedy` gives a settings file. */
const byHand = (parts: string): string =>
  `${parts[0]!.toUpperCase()}${parts.slice(1)} by hand, then rerun 'agent-statusbar doctor'`;

async function doctorOutcome(
  runtime: PlatformRuntime,
  args: Array<string> = [],
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await new DoctorCommand().execute({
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

/**
 * Once Antigravity runs agent-statusbar's own command, doctor checks the plugin files
 * `setup antigravity` stages against the bytes this build carries, and `--fix` restages them.
 */
describe("DoctorCommand checks Antigravity's staged plugin files", () => {
  const CHECK = "Antigravity Plugin Files";
  const PLUGIN_DIR = "/test-home/.gemini/antigravity-cli/plugins/agent-statusbar";
  const PLUGIN_JSON = `${PLUGIN_DIR}/plugin.json`;
  const SKILL = `${PLUGIN_DIR}/skills/agent-statusbar/SKILL.md`;
  const REMEDY = "Run 'agent-statusbar setup antigravity' or 'agent-statusbar doctor --fix'";
  const OK_LINE = `[OK]   ${CHECK}: ${PLUGIN_DIR} holds this agent-statusbar's plugin files`;

  /** The check line and the line under it. */
  function printed(out: string): Array<string> {
    const lines = out.split("\n");
    const at = lines.findIndex((line) => line.includes(` ${CHECK}: `));
    return at === -1 ? [] : lines.slice(at, at + 2);
  }

  const expectBuildBytes = (runtime: MockPlatformRuntime): void => {
    for (const file of pluginFiles(STAGED_BINARY_PATH)) {
      expect({ file: file.path, text: runtime.readFileSync(`${PLUGIN_DIR}/${file.path}`) }).toEqual(
        {
          file: file.path,
          text: file.text,
        },
      );
    }
  };

  test("the skill setup antigravity stages is current, and one holding the repository's bare-name commands warns until --fix restages it", async () => {
    const runtime = compiledMockRuntime("/test-home", mockBuild("A"), { env: { NO_COLOR: "1" } });
    expect((await setup(runtime, ["antigravity"])).code).toBe(0);

    expect(printed((await doctorOutcome(runtime)).out)[0]).toBe(OK_LINE);

    const repositorySkill = path.resolve(
      import.meta.dir,
      "../../plugins/antigravity/skills/agent-statusbar/SKILL.md",
    );
    runtime.writeFileSync(SKILL, fs.readFileSync(repositorySkill, "utf8"));
    expect(printed((await doctorOutcome(runtime)).out)).toEqual([
      `[WARN] ${CHECK}: In ${PLUGIN_DIR}, skills/agent-statusbar/SKILL.md differs from this agent-statusbar's`,
      `               💡 Remedy: ${REMEDY}`,
    ]);

    const fixed = await doctorOutcome(runtime, ["--fix"]);
    expect(fixed.out).toContain(`  ✓ Staged antigravity plugin files in ${PLUGIN_DIR}\n`);
    expect(runtime.readFileSync(SKILL)).toContain(`\`'${STAGED_BINARY_PATH}' doctor\``);
    expect(printed((await doctorOutcome(runtime)).out)[0]).toBe(OK_LINE);
  });

  test("a deleted plugin.json warns, naming the plugin directory with the remedy, and offers --fix", async () => {
    const runtime = await setUp();
    runtime.unlinkSync(PLUGIN_JSON);

    const { code, out } = await doctorOutcome(runtime);

    expect(printed(out)).toEqual([
      `[WARN] ${CHECK}: In ${PLUGIN_DIR}, plugin.json is missing`,
      `               💡 Remedy: ${REMEDY}`,
    ]);
    expect(out).toContain("💡 Tip: Run 'agent-statusbar doctor --fix'");
    expect(code).toBe(0);
  });

  test("--fix restages both files, prints the staged path, and a second doctor is clean", async () => {
    const runtime = await setUp();
    runtime.unlinkSync(PLUGIN_JSON);
    runtime.writeFileSync(SKILL, "# edited\n");

    const fixed = await doctorOutcome(runtime, ["--fix"]);

    expect(fixed.code).toBe(0);
    expect(fixed.err).toBe("");
    // --fix is the remedy, so it is not printed under --fix.
    expect(printed(fixed.out)[1]).not.toContain("Remedy");
    expect(fixed.out.slice(fixed.out.indexOf("\n🔧"))).toBe(
      "\n🔧 Auto-repair in progress...\n" +
        `  ✓ Staged antigravity plugin files in ${PLUGIN_DIR}\n` +
        "  ✓ Repair completed successfully.\n",
    );
    expectBuildBytes(runtime);

    const rerun = await doctorOutcome(runtime);
    expect(printed(rerun.out)[0]).toBe(OK_LINE);
    expect(rerun.out).toContain("✨ All systems healthy and ready!");
    expect(rerun.code).toBe(0);
  });

  test("--fix claude leaves the plugin files; --fix antigravity restages them", async () => {
    const runtime = await setUp();
    runtime.unlinkSync(PLUGIN_JSON);

    const claude = await doctorOutcome(runtime, ["--fix", "claude"]);
    expect(claude.out).not.toContain("plugin files in");
    expect(runtime.statSync(PLUGIN_JSON)).toBeNull();

    const antigravity = await doctorOutcome(runtime, ["--fix", "antigravity"]);
    expect(antigravity.code).toBe(0);
    expect(antigravity.out).toContain(`  ✓ Staged antigravity plugin files in ${PLUGIN_DIR}\n`);
    expectBuildBytes(runtime);
  });

  test("a binary staging failure under --fix restages no plugin files", async () => {
    const runtime = await setUp();
    runtime.unlinkSync(STAGED_BINARY_PATH);
    runtime.unlinkSync(PLUGIN_JSON);
    const failing = withRuntime(runtime, {
      renameSync: (oldPath, newPath) => {
        if (newPath === STAGED_BINARY_PATH) {
          throw new Error("EACCES: permission denied, rename");
        }
        runtime.renameSync(oldPath, newPath);
      },
    });

    const fixed = await doctorOutcome(failing, ["--fix"]);

    expect(fixed.code).toBe(1);
    expect(fixed.err).toBe("  ✗ Staging failed: EACCES: permission denied, rename\n");
    expect(fixed.out).not.toContain("plugin files in");
    expect(runtime.statSync(PLUGIN_JSON)).toBeNull();
  });

  test("without agent-statusbar's own Antigravity entry, doctor says nothing about plugin files", async () => {
    // Claude alone set up: Antigravity's settings hold no statusLine.
    const claudeOnly = compiledMockRuntime("/test-home", mockBuild("A"), {
      env: { NO_COLOR: "1" },
    });
    await claudeInstall.setup({}, claudeOnly);
    const fresh = await doctorOutcome(claudeOnly);
    expect(fresh.out).toContain("Antigravity CLI Settings: Not found at");
    expect(fresh.out).not.toContain(CHECK);

    // Set up once, then another tool's statusLine: agent-statusbar is not what Antigravity runs.
    const foreign = await setUp();
    foreign.unlinkSync(PLUGIN_JSON);
    foreign.writeFileSync(
      ANTIGRAVITY_SETTINGS_PATH,
      JSON.stringify({ statusLine: { type: "command", command: "ccstatusline", enabled: true } }),
    );
    const other = await doctorOutcome(foreign);
    expect(other.out).toContain("Antigravity CLI Settings: statusLine runs ccstatusline");
    expect(other.out).not.toContain(CHECK);
    const fixed = await doctorOutcome(foreign, ["--fix"]);
    expect(fixed.out).not.toContain("plugin files in");
    expect(foreign.statSync(PLUGIN_JSON)).toBeNull();
  });

  const SKILLS = `${PLUGIN_DIR}/skills`;
  const DIRECTORY_REMEDY = byHand(`remove ${PLUGIN_JSON}`);
  const PARENT_REMEDY = byHand(`remove ${SKILLS}`);

  /** A directory where `plugin.json` belongs. */
  const directoryAtPluginJson = (runtime: MockPlatformRuntime): void => {
    runtime.unlinkSync(PLUGIN_JSON);
    runtime.mkdirSync(PLUGIN_JSON);
  };
  /**
   * A regular file where `skills/` belongs, with nothing under it: the mock is a flat map, so
   * `skills/agent-statusbar/` and `SKILL.md` go first.
   */
  const fileAtSkills = (runtime: MockPlatformRuntime): void => {
    runtime.unlinkSync(SKILL);
    runtime.unlinkSync(`${SKILLS}/agent-statusbar`);
    runtime.unlinkSync(SKILLS);
    runtime.writeFileSync(SKILLS, "not a directory\n");
  };
  /** A link at `plugin.json` to `target`, which holds `text` when given. */
  const linkAtPluginJson =
    (target: string, text?: string) =>
    (runtime: MockPlatformRuntime): void => {
      if (text !== undefined) {
        runtime.writeFileSync(target, text);
      }
      runtime.unlinkSync(PLUGIN_JSON);
      runtime.symlinkSync(target, PLUGIN_JSON);
    };

  async function pluginCheck(runtime: PlatformRuntime): Promise<DiagnosticCheck | undefined> {
    return (await diagnoseInstallation(runtime)).checks.find((check) => check.name === CHECK);
  }

  const missing = (file: string): Omit<DiagnosticCheck, "name"> => ({
    status: "warn",
    details: `In ${PLUGIN_DIR}, ${file} is missing`,
    remedy: REMEDY,
    fixable: true,
  });
  const differs = (file: string): Omit<DiagnosticCheck, "name"> => ({
    status: "warn",
    details: `In ${PLUGIN_DIR}, ${file} differs from this agent-statusbar's`,
    remedy: REMEDY,
    fixable: true,
  });

  // The contract table, one row per case: status, fixable, the phrase and the remedy. A
  // file is fixable exactly when staging's rename would replace it. The rows a mock cannot shape
  // (a link or a file at a parent the mock does not record, a FIFO) are real-filesystem tests in
  // "DoctorCommand's error states on a real filesystem".
  const ROWS: Array<{
    label: string;
    shape: (runtime: MockPlatformRuntime) => void;
    check: Omit<DiagnosticCheck, "name">;
  }> = [
    {
      label: "every file current",
      shape: () => {},
      check: { status: "ok", details: `${PLUGIN_DIR} holds this agent-statusbar's plugin files` },
    },
    {
      // The bytes are read through the link, and they are the build's.
      label: "a symbolic link at the path to the build's own bytes",
      shape: linkAtPluginJson("/elsewhere/plugin.json", pluginFiles(STAGED_BINARY_PATH)[0]!.text),
      check: { status: "ok", details: `${PLUGIN_DIR} holds this agent-statusbar's plugin files` },
    },
    {
      label: "a parent directory with the file absent",
      shape: (runtime) => runtime.unlinkSync(PLUGIN_JSON),
      check: missing("plugin.json"),
    },
    {
      label: "the file and all its parents absent",
      shape: (runtime) => {
        runtime.unlinkSync(SKILL);
        runtime.unlinkSync(`${SKILLS}/agent-statusbar`);
        runtime.unlinkSync(SKILLS);
      },
      check: missing("skills/agent-statusbar/SKILL.md"),
    },
    {
      label: "a regular file with other bytes",
      shape: (runtime) => runtime.writeFileSync(PLUGIN_JSON, "{}\n"),
      check: differs("plugin.json"),
    },
    {
      label: "a symbolic link at the path to a file with other bytes",
      shape: linkAtPluginJson("/elsewhere/plugin.json", "{}\n"),
      check: differs("plugin.json"),
    },
    {
      label: "a dangling symbolic link at the path",
      shape: linkAtPluginJson("/elsewhere/nothing"),
      check: differs("plugin.json"),
    },
    {
      // Judged with lstat: the rename replaces the link and leaves the directory alone.
      label: "a symbolic link at the path to a directory",
      shape: (runtime) => {
        runtime.mkdirSync("/elsewhere/directory");
        linkAtPluginJson("/elsewhere/directory")(runtime);
      },
      check: differs("plugin.json"),
    },
    {
      label: "a directory at the path",
      shape: directoryAtPluginJson,
      check: {
        status: "fail",
        details: `In ${PLUGIN_DIR}, plugin.json is a directory`,
        remedy: DIRECTORY_REMEDY,
      },
    },
    {
      label: "a regular file where a parent directory belongs",
      shape: fileAtSkills,
      check: {
        status: "fail",
        details: `In ${PLUGIN_DIR}, skills/agent-statusbar/SKILL.md is under ${SKILLS}, which is not a directory`,
        remedy: PARENT_REMEDY,
      },
    },
    {
      label: "lstat of a component failing with EACCES",
      shape: (runtime) => {
        const lstat = runtime.lstatSync.bind(runtime);
        runtime.lstatSync = (filePath: string) => {
          if (filePath === SKILL) {
            throw new Error(`EACCES: permission denied, lstat '${SKILL}'`);
          }
          return lstat(filePath);
        };
      },
      check: {
        status: "fail",
        details: `In ${PLUGIN_DIR}, skills/agent-statusbar/SKILL.md cannot be inspected: EACCES: permission denied, lstat '${SKILL}'`,
        remedy: byHand(`check the permissions of ${PLUGIN_DIR}`),
      },
    },
    {
      // The walk judges each component above the file before the file itself.
      label: "lstat of a parent directory failing with EACCES",
      shape: (runtime) => {
        const lstat = runtime.lstatSync.bind(runtime);
        runtime.lstatSync = (filePath: string) => {
          if (filePath === SKILLS) {
            throw new Error(`EACCES: permission denied, lstat '${SKILLS}'`);
          }
          return lstat(filePath);
        };
      },
      check: {
        status: "fail",
        details: `In ${PLUGIN_DIR}, skills/agent-statusbar/SKILL.md cannot be inspected: EACCES: permission denied, lstat '${SKILLS}'`,
        remedy: byHand(`check the permissions of ${PLUGIN_DIR}`),
      },
    },
    {
      // Any fail row makes the check fail, and the details still name every file with its own phrase.
      label: "plugin.json absent beside a directory at skills/agent-statusbar/SKILL.md",
      shape: (runtime) => {
        runtime.unlinkSync(PLUGIN_JSON);
        runtime.unlinkSync(SKILL);
        runtime.mkdirSync(SKILL);
      },
      check: {
        status: "fail",
        details: `In ${PLUGIN_DIR}, plugin.json is missing and skills/agent-statusbar/SKILL.md is a directory`,
        remedy: byHand(`remove ${SKILL}`),
      },
    },
    {
      label: "two files staging cannot replace",
      shape: (runtime) => {
        directoryAtPluginJson(runtime);
        fileAtSkills(runtime);
      },
      check: {
        status: "fail",
        details:
          `In ${PLUGIN_DIR}, plugin.json is a directory and` +
          ` skills/agent-statusbar/SKILL.md is under ${SKILLS}, which is not a directory`,
        remedy: byHand(`remove ${PLUGIN_JSON} and remove ${SKILLS}`),
      },
    },
  ];

  for (const { label, shape, check } of ROWS) {
    test(`the plugin-files check for ${label}`, async () => {
      const runtime = await setUp();
      shape(runtime);
      expect(await pluginCheck(runtime)).toEqual({ name: CHECK, ...check });
    });
  }

  test("a symbolic link at plugin.json to other bytes warns, and --fix replaces the link", async () => {
    const runtime = await setUp();
    linkAtPluginJson("/elsewhere/plugin.json", "{}\n")(runtime);

    const diagnosed = await doctorOutcome(runtime);
    expect(printed(diagnosed.out)).toEqual([
      `[WARN] ${CHECK}: In ${PLUGIN_DIR}, plugin.json differs from this agent-statusbar's`,
      `               💡 Remedy: ${REMEDY}`,
    ]);
    expect(diagnosed.out).toContain("💡 Tip: Run 'agent-statusbar doctor --fix'");

    const fixed = await doctorOutcome(runtime, ["--fix"]);
    expect(fixed.code).toBe(0);
    expect(fixed.out).toContain(`  ✓ Staged antigravity plugin files in ${PLUGIN_DIR}\n`);
    expect(runtime.lstatSync(PLUGIN_JSON)?.isSymbolicLink()).toBe(false);
    expectBuildBytes(runtime);
    // The link was replaced, not written through.
    expect(runtime.readFileSync("/elsewhere/plugin.json")).toBe("{}\n");
    expect(printed((await doctorOutcome(runtime)).out)[0]).toBe(OK_LINE);
  });

  for (const [label, shape, line, remedy, intact] of [
    [
      "a directory at plugin.json",
      directoryAtPluginJson,
      `In ${PLUGIN_DIR}, plugin.json is a directory`,
      DIRECTORY_REMEDY,
      (runtime: MockPlatformRuntime) => runtime.lstatSync(PLUGIN_JSON)?.isDirectory(),
    ],
    [
      "a regular file at skills/",
      fileAtSkills,
      `In ${PLUGIN_DIR}, skills/agent-statusbar/SKILL.md is under ${SKILLS}, which is not a directory`,
      PARENT_REMEDY,
      (runtime: MockPlatformRuntime) => runtime.lstatSync(SKILLS)?.isFile(),
    ],
  ] as const) {
    test(`${label} fails with a by-hand remedy, offers no --fix, and --fix leaves it`, async () => {
      const runtime = await setUp();
      shape(runtime);
      const expected = [`[FAIL] ${CHECK}: ${line}`, `               💡 Remedy: ${remedy}`];

      const diagnosed = await doctorOutcome(runtime);
      expect(printed(diagnosed.out)).toEqual(expected);
      expect(diagnosed.out).not.toContain("doctor --fix' to automatically");
      expect(diagnosed.code).toBe(1);

      const fixed = await doctorOutcome(runtime, ["--fix"]);
      expect(fixed.out + fixed.err).not.toContain("plugin files in");
      expect(fixed.out).toEndWith(
        "  ✓ Nothing to repair — no diagnosed agent has a fault --fix can clear.\n",
      );
      // Not fixable, so its remedy still prints under --fix.
      expect(printed(fixed.out)).toEqual(expected);
      expect(intact(runtime)).toBe(true);
      expect(printed((await doctorOutcome(runtime)).out)).toEqual(expected);
    });
  }
});

/**
 * Doctor's handled error states on a real temporary filesystem, each with its check's line and
 * remedy, its exit status and stderr. The environment pins COLORTERM and NO_COLOR, so the Theme
 * line and the tags read the same on every host.
 */
describe("DoctorCommand's error states on a real filesystem", () => {
  const OK = "\x1b[32m[OK]\x1b[0m   ";
  const WARN = "\x1b[33m[WARN]\x1b[0m ";
  const FAIL = "\x1b[31m[FAIL]\x1b[0m ";
  const INDENT = "               ";
  const FIX_TIP =
    "\n💡 Tip: Run 'agent-statusbar doctor --fix' to automatically resolve configuration warnings.\n";

  let temporary: string;
  let home: string;
  let build: string;
  let config: string;
  let cacheRoot: string;
  let claudeSettings: string;
  let staged: string;

  beforeEach(() => {
    temporary = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-doctor-errors-")),
    );
    home = path.join(temporary, "home");
    build = path.join(temporary, "build", "agent-statusbar");
    config = path.join(temporary, "config.toml");
    cacheRoot = path.join(temporary, "xdg-cache", "agent-statusbar");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(path.dirname(build), { recursive: true });
    fs.writeFileSync(build, "#!/bin/sh\necho build\n", { mode: 0o755 });
    claudeSettings = path.join(home, ".claude", "settings.json");
    staged = path.join(home, ".local", "share", "agent-statusbar", "bin", "agent-statusbar");
  });

  afterEach(() => {
    fs.rmSync(temporary, { recursive: true, force: true });
  });

  /** The real adapter isolated in `temporary`, compiled from {@link build}. */
  function rooted(): PlatformRuntime {
    const base = new BunRuntimeAdapter();
    const env: EnvironmentOverrides = {
      HOME: home,
      XDG_CACHE_HOME: path.dirname(cacheRoot),
      AGENT_STATUSBAR_CONFIG: config,
      AGENT_STATUSBAR_CACHE_DIR: undefined,
      CLAUDE_CONFIG_DIR: undefined,
      COLORTERM: "truecolor",
      NO_COLOR: undefined,
    };
    return withRuntime(base, {
      homedir: () => home,
      cwd: () => home,
      env: (name) => (Object.hasOwn(env, name) ? env[name] : base.env(name)),
      compiledExecutablePath: () => build,
    });
  }

  async function doctor(
    args: Array<string> = [],
  ): Promise<{ code: number; out: string; err: string }> {
    let out = "";
    let err = "";
    const code = await new DoctorCommand().execute({
      args,
      runtime: rooted(),
      stdout: (chunk) => (out += chunk),
      stderr: (chunk) => (err += chunk),
    });
    return { code, out, err };
  }

  /** Claude set up from {@link build}, so the staged binary is a copy of it. */
  async function setUpClaude(): Promise<void> {
    const result = await claudeInstall.setup({}, rooted());
    expect({ success: result.success, error: result.error }).toEqual({
      success: true,
      error: undefined,
    });
  }

  /**
   * The Claude status-line check fails with the by-hand remedy under doctor and `doctor --fix
   * claude`, both exit 1, and `--fix claude` reports the same failure on stderr.
   */
  async function expectUnreadableClaudeSettings(): Promise<void> {
    const prefix = `${FAIL}Claude Code Status Lines: `;
    const remedy = `Repair or remove ${claudeSettings} by hand, then rerun 'agent-statusbar doctor'`;

    const diagnosed = await doctor();
    const check = checkLines(diagnosed.out, "Claude Code Status Lines");
    expect({ code: diagnosed.code, err: diagnosed.err, remedy: check.remedy }).toEqual({
      code: 1,
      err: "",
      remedy,
    });
    expect(check.line).toStartWith(prefix);
    const error = check.line!.slice(prefix.length);
    expect(error).not.toBe("");

    const fixed = await doctor(["--fix", "claude"]);
    expect({
      code: fixed.code,
      err: fixed.err,
      check: checkLines(fixed.out, "Claude Code Status Lines"),
    }).toEqual({
      code: 1,
      err: `  ✗ Repair failed for claude: ${error}\n`,
      check: { line: check.line, remedy },
    });
  }

  test("a Claude settings path that is a directory fails with the by-hand remedy, and --fix claude reports the failure and exits 1", async () => {
    fs.mkdirSync(claudeSettings, { recursive: true });

    await expectUnreadableClaudeSettings();

    expect(fs.readdirSync(claudeSettings)).toEqual([]);
  });

  test.skipIf(process.getuid?.() === 0)(
    "a Claude settings file it cannot read fails with the by-hand remedy, and --fix claude leaves it and exits 1 (skipped as root: root bypasses file permissions)",
    async () => {
      fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
      fs.writeFileSync(claudeSettings, '{"model":"opus"}', { mode: 0o600 });

      fs.chmodSync(claudeSettings, 0o000);
      try {
        await expectUnreadableClaudeSettings();
      } finally {
        fs.chmodSync(claudeSettings, 0o600);
      }

      expect(fs.readFileSync(claudeSettings, "utf8")).toBe('{"model":"opus"}');
    },
  );

  /** The staged-binary check's line and remedy, and doctor's exit status and stderr. */
  async function binaryCheck(): Promise<{
    code: number;
    err: string;
    line?: string;
    remedy?: string;
  }> {
    const { code, out, err } = await doctor();
    return { code, err, ...checkLines(out, "Staged agent-statusbar Binary") };
  }

  const STAGED_REMEDY = () =>
    `Remove ${staged}, then run 'setup' from the agent-statusbar binary you want staged (for example 'agent-statusbar setup claude')`;

  test("a regular file where the staged-binary directory belongs fails the binary check as not inspectable", async () => {
    await setUpClaude();
    const shareDir = path.dirname(path.dirname(staged));
    fs.rmSync(shareDir, { recursive: true });
    fs.writeFileSync(shareDir, "not a directory");

    const result = await binaryCheck();

    expect(result).toEqual({
      code: 1,
      err: "",
      line: expect.any(String),
      remedy: STAGED_REMEDY(),
    });
    expect(result.line).toStartWith(
      `${FAIL}Staged agent-statusbar Binary: ${staged} cannot be inspected: `,
    );
  });

  test.skipIf(process.getuid?.() === 0)(
    "a running binary it cannot read fails the binary check with the short read, naming the running binary (skipped as root: root bypasses file permissions)",
    async () => {
      await setUpClaude();

      let result: Awaited<ReturnType<typeof binaryCheck>>;
      // Executable but unreadable, so reading it yields no bytes.
      fs.chmodSync(build, 0o111);
      try {
        result = await binaryCheck();
      } finally {
        fs.chmodSync(build, 0o755);
      }

      expect(result).toEqual({
        code: 1,
        err: "",
        line: `${FAIL}Staged agent-statusbar Binary: The running agent-statusbar (${build}) could not be read to compare: Short read of ${build}: 0 of 21 bytes`,
        remedy: "Rerun 'agent-statusbar doctor' from an agent-statusbar binary you can read",
      });
    },
  );

  test.skipIf(process.getuid?.() === 0)(
    "a staged binary it cannot read fails the binary check with the short read, naming the staged copy (skipped as root: root bypasses file permissions)",
    async () => {
      await setUpClaude();

      let result: Awaited<ReturnType<typeof binaryCheck>>;
      // Executable but unreadable: mode 000 would fail first as not executable.
      fs.chmodSync(staged, 0o111);
      try {
        result = await binaryCheck();
      } finally {
        fs.chmodSync(staged, 0o755);
      }

      expect(result).toEqual({
        code: 1,
        err: "",
        line: `${FAIL}Staged agent-statusbar Binary: ${staged} could not be read: Short read of ${staged}: 0 of 21 bytes`,
        remedy: STAGED_REMEDY(),
      });
    },
  );

  const BY_HAND = (parts: string) =>
    `${INDENT}💡 Remedy: ${parts[0]!.toUpperCase()}${parts.slice(1)} by hand, then rerun 'agent-statusbar doctor'\n`;

  /** Doctor's plugin-files lines, and whether --fix is offered; then the same after a bare --fix. */
  async function expectUnfixable(lines: string, unchanged: () => boolean): Promise<void> {
    const diagnosed = await doctor();
    expect(diagnosed.out).toContain(lines);
    expect(diagnosed.out).not.toContain(FIX_TIP);
    expect(diagnosed.code).toBe(1);

    const fixed = await doctor(["--fix"]);
    expect(fixed.out + fixed.err).not.toContain("plugin files in");
    expect(fixed.out).toContain(lines);
    expect(unchanged()).toBe(true);
    expect((await doctor()).out).toContain(lines);
  }

  /**
   * The rows a mock cannot shape: its `statSync` follows only the last component's
   * link, its `lstatSync` never throws, and it makes no FIFO.
   */
  describe("Antigravity's plugin files", () => {
    let pluginDir: string;
    let pluginJson: string;
    const LINE = (status: string, details: string) =>
      `${status}Antigravity Plugin Files: In ${pluginDir}, ${details}\n`;

    beforeEach(async () => {
      pluginDir = path.join(home, ".gemini", "antigravity-cli", "plugins", "agent-statusbar");
      pluginJson = path.join(pluginDir, "plugin.json");
      for (const install of [antigravityInstall, claudeInstall]) {
        const result = await install.setup({}, rooted());
        expect({ success: result.success, error: result.error }).toEqual({
          success: true,
          error: undefined,
        });
      }
    });

    const okLine = () =>
      `${OK}Antigravity Plugin Files: ${pluginDir} holds this agent-statusbar's plugin files\n`;

    test("a regular file at plugins/ puts both files under it, with one remedy", async () => {
      const plugins = path.dirname(pluginDir);
      fs.rmSync(plugins, { recursive: true });
      fs.writeFileSync(plugins, "not a directory\n");

      await expectUnfixable(
        LINE(
          FAIL,
          `plugin.json is under ${plugins}, which is not a directory and` +
            ` skills/agent-statusbar/SKILL.md is under ${plugins}, which is not a directory`,
        ) + BY_HAND(`remove ${plugins}`),
        () => fs.lstatSync(plugins).isFile(),
      );
    });

    test("a dangling link at skills/ puts SKILL.md under a parent that is not a directory", async () => {
      const skills = path.join(pluginDir, "skills");
      fs.rmSync(skills, { recursive: true });
      fs.symlinkSync(path.join(temporary, "nothing"), skills);

      await expectUnfixable(
        LINE(FAIL, `skills/agent-statusbar/SKILL.md is under ${skills}, which is not a directory`) +
          BY_HAND(`remove ${skills}`),
        () => fs.lstatSync(skills).isSymbolicLink(),
      );
    });

    test("skills/ linking to a directory holding the current files is ok", async () => {
      const skills = path.join(pluginDir, "skills");
      const moved = path.join(temporary, "skills");
      fs.renameSync(skills, moved);
      fs.symlinkSync(moved, skills);

      const { code, out } = await doctor();
      expect(out).toContain(okLine());
      expect(code).toBe(0);
    });

    test("a FIFO at plugin.json differs, and --fix replaces it", async () => {
      fs.rmSync(pluginJson);
      const made = Bun.spawnSync(["mkfifo", pluginJson], { stdout: "pipe", stderr: "pipe" });
      expect({ exitCode: made.exitCode, stderr: made.stderr.toString() }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      const diagnosed = await doctor();
      expect(diagnosed.out).toContain(
        LINE(WARN, "plugin.json differs from this agent-statusbar's") +
          `${INDENT}💡 Remedy: Run 'agent-statusbar setup antigravity' or 'agent-statusbar doctor --fix'\n`,
      );
      expect(diagnosed.out).toContain(FIX_TIP);
      expect(diagnosed.code).toBe(0);

      const fixed = await doctor(["--fix"]);
      expect(fixed.out).toContain(`  ✓ Staged antigravity plugin files in ${pluginDir}\n`);
      expect(fixed.code).toBe(0);
      expect(fs.readFileSync(pluginJson, "utf8")).toBe(pluginFiles("")[0]!.text);

      const rerun = await doctor();
      expect(rerun.out).toContain(okLine());
      expect(rerun.code).toBe(0);
    });

    test.skipIf(process.getuid?.() === 0)(
      "a SKILL.md lstat refuses cannot be inspected (skipped as root: root bypasses file permissions)",
      async () => {
        const skillDir = path.join(pluginDir, "skills", "agent-statusbar");
        const skill = path.join(skillDir, "SKILL.md");
        fs.chmodSync(skillDir, 0o600);
        try {
          await expectUnfixable(
            LINE(
              FAIL,
              `skills/agent-statusbar/SKILL.md cannot be inspected: EACCES: permission denied, lstat '${skill}'`,
            ) + BY_HAND(`check the permissions of ${pluginDir}`),
            () => (fs.statSync(skillDir).mode & 0o777) === 0o600,
          );
        } finally {
          fs.chmodSync(skillDir, 0o755);
        }
      },
    );
  });
});

async function runIn(
  runtime: MockPlatformRuntime,
  args: Array<string>,
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await new DoctorCommand().execute({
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

/** `--fix` never overwrites a foreign Antigravity status line. */
describe("DoctorCommand on a foreign or disabled Antigravity status line", () => {
  test("--fix antigravity keeps a foreign line that has no type, leaving it byte-for-byte unchanged", async () => {
    const untyped = '{"statusLine":{"command":"ccstatusline"}}';
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "/test-home";
    stageBinary(runtime);
    runtime.writeFileSync(ANTIGRAVITY_SETTINGS_PATH, untyped);

    const { code, err } = await runIn(runtime, ["--fix", "antigravity"]);

    expect(err).toContain("✗ Repair kept a foreign status line for antigravity: statusLine runs");
    expect(runtime.readFileSync(ANTIGRAVITY_SETTINGS_PATH)).toBe(untyped);
    expect(runtime.statSync(`${ANTIGRAVITY_SETTINGS_PATH}.bak`)).toBeNull();
    expect(code).toBe(1);
  });
});

const entry = (command: string, extra: Record<string, unknown> = {}) => ({
  type: "command",
  command,
  ...extra,
});

const json = (value: unknown) => JSON.stringify(value);

/** A compiled agent-statusbar with an empty home, so `setup` stages as it does from `dist/agent-statusbar`. */
function home(env: Record<string, string | undefined> = {}): MockPlatformRuntime {
  return compiledMockRuntime("/test-home", mockBuild("A"), { env });
}

async function runCommand(
  command: CliCommand,
  runtime: PlatformRuntime,
  args: Array<string>,
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await command.execute({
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

const setup = (runtime: PlatformRuntime, args: Array<string>) =>
  runCommand(new SetupCommand(), runtime, args);

/**
 * Each provider installs through one adapter, and doctor's settings check is a dry
 * run of that adapter's own repair plan, so what doctor reports is what `--fix` does.
 */
describe("DoctorCommand dry-runs each install adapter's plan", () => {
  const OWN_AGY = OWN_AGY_COMMAND;
  const CLAUDE_MAIN = OWN_CLAUDE_MAIN;
  const AGY_CHECK = "Antigravity CLI Settings";
  const CLAUDE_CHECK = "Claude Code Status Lines";

  interface PrintedCheck {
    status: string;
    details: string;
    remedy?: string;
  }

  /** Each check one doctor run printed, by name, with its status, details and remedy. */
  function checksOf(out: string): Map<string, PrintedCheck> {
    const checks = new Map<string, PrintedCheck>();
    let last: PrintedCheck | undefined;
    for (const line of out.split("\n")) {
      const check = /^\x1b\[\d+m\[(OK|WARN|FAIL)\]\x1b\[0m\s+([^:]+): (.*)$/.exec(line);
      if (check) {
        last = { status: check[1]!.toLowerCase(), details: check[3]! };
        checks.set(check[2]!, last);
        continue;
      }
      const remedy = /^\s+💡 Remedy: (.*)$/.exec(line);
      if (remedy && last) {
        last.remedy = remedy[1];
      }
    }
    return checks;
  }

  const PROVIDERS = {
    antigravity: {
      check: AGY_CHECK,
      file: ANTIGRAVITY_SETTINGS_PATH,
      staged: "/test-home/.gemini/antigravity-cli/plugins/agent-statusbar/plugin.json",
    },
    claude: {
      check: CLAUDE_CHECK,
      file: CLAUDE_SETTINGS_PATH,
      staged: `${CLAUDE_MOD_DIR}/hooks/register.ts`,
    },
  } as const;

  interface Row {
    readonly provider: keyof typeof PROVIDERS;
    readonly state: string;
    readonly body: string | undefined;
    readonly status: "ok" | "warn" | "fail";
    readonly fixable: boolean;
    /**
     * A stale file where `setup` stages one of the provider's files, which alone makes agent-statusbar
     * set up for it.
     */
    readonly staged?: true;
    /** What the provider's settings hold after a bare `--fix`, when that is worth pinning. */
    readonly after?: (settings: Record<string, unknown>) => void;
  }
  const ROOT_REFUSAL =
    "Refusing to overwrite invalid settings: settings root must be a JSON object";
  const claudeMainEntry = (settings: Record<string, unknown>) => {
    expect(settings.statusLine).toMatchObject(entry(CLAUDE_MAIN, { refreshInterval: 10 }));
    expect(settings).not.toHaveProperty("subagentStatusLine");
  };
  const rows: Array<Row> = [
    // agent-statusbar is not set up for the provider, so only setup writes its entry.
    {
      provider: "antigravity",
      state: "absent file",
      body: undefined,
      status: "warn",
      fixable: false,
    },
    { provider: "antigravity", state: "{}", body: "{}", status: "warn", fixable: false },
    {
      provider: "antigravity",
      state: "{} beside a staged plugin file",
      body: "{}",
      staged: true,
      status: "warn",
      fixable: true,
      after: (settings) => expect(settings.statusLine).toEqual(entry(OWN_AGY, { enabled: true })),
    },
    {
      provider: "antigravity",
      state: "owned and current",
      body: json({ statusLine: entry(OWN_AGY, { enabled: true }) }),
      status: "ok",
      fixable: false,
    },
    {
      // Antigravity's documented off switch, kept as the user's choice.
      provider: "antigravity",
      state: "owned and disabled",
      body: json({ statusLine: entry(OWN_AGY, { enabled: false }) }),
      status: "ok",
      fixable: false,
      after: (settings) => expect(settings.statusLine).toEqual(entry(OWN_AGY, { enabled: false })),
    },
    {
      provider: "antigravity",
      state: "owned without enabled",
      body: json({ statusLine: entry(OWN_AGY) }),
      status: "warn",
      fixable: true,
      after: (settings) => expect(settings.statusLine).toEqual(entry(OWN_AGY, { enabled: true })),
    },
    {
      provider: "antigravity",
      state: "owned with a non-boolean enabled",
      body: json({ statusLine: entry(OWN_AGY, { enabled: "false" }) }),
      status: "warn",
      fixable: true,
      after: (settings) => expect(settings.statusLine).toEqual(entry(OWN_AGY, { enabled: true })),
    },
    {
      provider: "antigravity",
      state: "foreign main entry",
      body: json({ statusLine: entry("ccstatusline") }),
      status: "warn",
      fixable: false,
    },
    { provider: "antigravity", state: "invalid JSON", body: "{", status: "fail", fixable: false },
    { provider: "antigravity", state: "null root", body: "null", status: "fail", fixable: false },
    { provider: "antigravity", state: "array root", body: "[]", status: "fail", fixable: false },
    { provider: "claude", state: "absent file", body: undefined, status: "warn", fixable: false },
    { provider: "claude", state: "{}", body: "{}", status: "warn", fixable: false },
    {
      provider: "claude",
      state: "{} beside a staged mod file",
      body: "{}",
      staged: true,
      status: "warn",
      fixable: true,
      after: claudeMainEntry,
    },
    {
      provider: "claude",
      state: "owned and current",
      body: json({ statusLine: entry(CLAUDE_MAIN) }),
      status: "ok",
      fixable: false,
    },
    {
      provider: "claude",
      state: "foreign main entry",
      body: json({ statusLine: entry("my-statusline") }),
      status: "warn",
      fixable: false,
    },
    {
      // agent-statusbar does not write `subagentStatusLine`, so another tool's is not its concern.
      provider: "claude",
      state: "foreign subagent entry",
      body: json({ statusLine: entry(CLAUDE_MAIN), subagentStatusLine: entry("my-subagent-line") }),
      status: "ok",
      fixable: false,
    },
    { provider: "claude", state: "invalid JSON", body: "{", status: "fail", fixable: false },
    { provider: "claude", state: "null root", body: "null", status: "fail", fixable: false },
    { provider: "claude", state: "array root", body: "[]", status: "fail", fixable: false },
  ];

  test.each(rows.map((row) => [row.provider, row.state, row] as const))(
    "%s settings, %s: the dry run's status and fixable, and what bare --fix does",
    async (_provider, _state, row) => {
      const { check, file, staged } = PROVIDERS[row.provider];
      const runtime = home();
      if (row.body !== undefined) {
        runtime.writeFileSync(file, row.body);
      }
      if (row.staged) {
        runtime.writeFileSync(staged, "stale\n");
      }

      const diagnosed = checksOf((await doctor(runtime)).out).get(check);
      const fix = await doctor(runtime, ["--fix"]);
      // Under --fix the remedy of a fixable check is dropped, since --fix is that remedy.
      const underFix = checksOf(fix.out).get(check);
      const fixable = diagnosed?.remedy !== undefined && underFix?.remedy === undefined;
      expect({ status: diagnosed?.status, fixable }).toEqual({
        status: row.status,
        fixable: row.fixable,
      });
      expect(fix.code).toBe(0);

      if (row.fixable) {
        expect(fix.out).toContain(`✓ Configured statusLine for ${row.provider} in ${file}\n`);
        expect(checksOf((await doctor(runtime)).out).get(check)?.status).toBe("ok");
      } else {
        expect(fix.out).not.toContain(`for ${row.provider}`);
        expect(fix.err).not.toContain(row.provider);
        expect(runtime.statSync(file) !== null ? runtime.readFileSync(file) : undefined).toBe(
          row.body,
        );
        expect(runtime.statSync(`${file}.bak`)).toBeNull();
      }
      if (row.after) {
        row.after(JSON.parse(runtime.readFileSync(file)));
      }
      if (row.state === "null root" || row.state === "array root") {
        expect(diagnosed?.details).toBe(ROOT_REFUSAL);
        expect(diagnosed?.remedy).toBe(
          `Repair or remove ${file} by hand, then rerun 'agent-statusbar doctor'`,
        );
      }
    },
  );

  test("an own Antigravity line switched off: doctor and --fix keep it, setup antigravity turns it on", async () => {
    const runtime = home();
    expect((await setup(runtime, ["antigravity"])).code).toBe(0);
    const off = json({ statusLine: entry(OWN_AGY, { enabled: false }) });
    runtime.writeFileSync(ANTIGRAVITY_SETTINGS_PATH, off);

    const check = checksOf((await doctor(runtime)).out).get(AGY_CHECK);
    expect(check).toEqual({
      status: "ok",
      details: `Found statusLine: ${OWN_AGY} (enabled = false: Antigravity shows its built-in status line; 'agent-statusbar setup antigravity' turns it back on)`,
    });
    expect((await doctor(runtime, ["--fix", "antigravity"])).code).toBe(0);
    expect(runtime.readFileSync(ANTIGRAVITY_SETTINGS_PATH)).toBe(off);

    expect((await setup(runtime, ["antigravity"])).code).toBe(0);
    expect(JSON.parse(runtime.readFileSync(ANTIGRAVITY_SETTINGS_PATH)).statusLine).toEqual(
      entry(OWN_AGY, { enabled: true }),
    );
    expect(checksOf((await doctor(runtime)).out).get(AGY_CHECK)).toEqual({
      status: "ok",
      details: `Found statusLine: ${OWN_AGY}`,
    });
  });

  test("a foreign Antigravity line: setup refuses it, --replace-existing takes it over, doctor and --fix leave it", async () => {
    const FOREIGN = '{"statusLine":{"type":"command","command":"ccstatusline"}}';

    const preserved = home();
    preserved.writeFileSync(ANTIGRAVITY_SETTINGS_PATH, FOREIGN);
    const kept = await setup(preserved, ["antigravity"]);
    expect(kept.code).toBe(1);
    expect(kept.out).toBe("");
    expect(preserved.readFileSync(ANTIGRAVITY_SETTINGS_PATH)).toBe(FOREIGN);
    expect(preserved.statSync(`${ANTIGRAVITY_SETTINGS_PATH}.bak`)).toBeNull();

    expect(checksOf((await doctor(preserved)).out).get(AGY_CHECK)).toEqual({
      status: "warn",
      details: "statusLine runs ccstatusline, a command agent-statusbar's setup does not write",
      remedy:
        "Run 'agent-statusbar setup antigravity --replace-existing' (this replaces that status-line command and keeps settings.json.bak)",
    });
    for (const args of [["--fix"], ["--fix", "antigravity"]]) {
      await doctor(preserved, args);
      expect({ args, bytes: preserved.readFileSync(ANTIGRAVITY_SETTINGS_PATH) }).toEqual({
        args,
        bytes: FOREIGN,
      });
      expect(preserved.statSync(`${ANTIGRAVITY_SETTINGS_PATH}.bak`)).toBeNull();
    }

    const replaced = home();
    replaced.writeFileSync(ANTIGRAVITY_SETTINGS_PATH, FOREIGN);
    expect((await setup(replaced, ["antigravity", "--replace-existing"])).code).toBe(0);
    expect(JSON.parse(replaced.readFileSync(ANTIGRAVITY_SETTINGS_PATH)).statusLine).toEqual(
      entry(OWN_AGY, { enabled: true }),
    );
    expect(replaced.readFileSync(`${ANTIGRAVITY_SETTINGS_PATH}.bak`)).toBe(FOREIGN);
  });

  test("named --fix on a foreign main line keeps it, applies the rest, prints the takeover, and exits 1", async () => {
    const antigravity = home();
    const agyBody = json({ statusLine: entry("ccstatusline", { enabled: false }) });
    antigravity.writeFileSync(ANTIGRAVITY_SETTINGS_PATH, agyBody);
    const agyFix = await doctor(antigravity, ["--fix", "antigravity"]);
    expect(agyFix.code).toBe(1);
    expect(agyFix.err).toContain(
      "✗ Repair kept a foreign status line for antigravity: statusLine runs ccstatusline, a command agent-statusbar's setup does not write. Run 'agent-statusbar setup antigravity --replace-existing' (this replaces that status-line command and keeps settings.json.bak)\n",
    );
    expect(antigravity.readFileSync(ANTIGRAVITY_SETTINGS_PATH)).toBe(agyBody);
    expect(antigravity.statSync(`${ANTIGRAVITY_SETTINGS_PATH}.bak`)).toBeNull();

    const claude = home();
    const foreignMain = entry("my-statusline", { padding: 1 });
    claude.writeFileSync(CLAUDE_SETTINGS_PATH, json({ statusLine: foreignMain }));
    const claudeFix = await doctor(claude, ["--fix", "claude"]);
    expect(claudeFix.code).toBe(1);
    expect(claudeFix.err).toContain(
      "✗ Repair kept a foreign status line for claude: statusLine runs my-statusline, a command agent-statusbar's setup does not write. Run 'agent-statusbar setup claude --replace-existing' (this replaces that status-line command and keeps settings.json.bak)\n",
    );
    expect(claudeFix.out).not.toContain("✓ Configured statusLine for claude");
    const settings = JSON.parse(claude.readFileSync(CLAUDE_SETTINGS_PATH));
    expect(settings.statusLine).toEqual(foreignMain);
    expect(claudeFix.out).not.toContain("✓ Mod:");
  });

  test("a typeless foreign Claude status line is refused by setup and reported by doctor", async () => {
    const runtime = home();
    const body = json({ statusLine: { command: "my-statusline" } });
    runtime.writeFileSync(CLAUDE_SETTINGS_PATH, body);

    const result = await setup(runtime, ["claude"]);

    // Refused whole: no mod is staged beside another tool's main line.
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(runtime.readFileSync(CLAUDE_SETTINGS_PATH)).toBe(body);
    expect(runtime.statSync(CLAUDE_MOD_DIR)).toBeNull();
    const check = checksOf((await doctor(runtime)).out).get(CLAUDE_CHECK);
    expect(check?.status).toBe("warn");
    expect(check?.details).toContain("main=custom (my-statusline)");
    expect(check?.remedy).toBe(REPLACE_EXISTING_REMEDY);
  });

  /** Antigravity's or Claude's settings with agent-statusbar's own entry drifted, foreign or healthy. */
  const STATES = {
    antigravity: {
      drifted: json({ statusLine: entry(OWN_AGY) }),
      foreign: json({ statusLine: entry("ccstatusline") }),
      healthy: json({ statusLine: entry(OWN_AGY, { enabled: true }) }),
    },
    claude: {
      drifted: json({ statusLine: entry(CLAUDE_MAIN, { type: "static" }) }),
      foreign: json({ statusLine: entry("my-statusline") }),
      healthy: json({ statusLine: entry(CLAUDE_MAIN) }),
    },
  } as const;

  test.each([
    ["antigravity", "claude", "foreign"],
    ["antigravity", "claude", "healthy"],
    ["claude", "antigravity", "foreign"],
    ["claude", "antigravity", "healthy"],
  ] as const)(
    "with %s drifted and %s %s, bare --fix reconfigures only the drifted one",
    async (drifted, other, otherState) => {
      const runtime = home();
      runtime.writeFileSync(PROVIDERS[drifted].file, STATES[drifted].drifted);
      runtime.writeFileSync(PROVIDERS[other].file, STATES[other][otherState]);

      const { code, out } = await doctor(runtime, ["--fix"]);

      expect(code).toBe(0);
      expect(out).toContain(
        `✓ Configured statusLine for ${drifted} in ${PROVIDERS[drifted].file}\n`,
      );
      expect(out).not.toContain(`✓ Configured statusLine for ${other}`);
      expect(out).toContain(`✓ Repaired: ${drifted}\n`);
      expect(runtime.readFileSync(PROVIDERS[drifted].file)).not.toBe(STATES[drifted].drifted);
      expect(runtime.readFileSync(PROVIDERS[other].file)).toBe(STATES[other][otherState]);
    },
  );

  test("after setup claude --no-refresh, doctor is ok and neither setup nor --fix brings the interval back", async () => {
    const runtime = home();
    expect((await setup(runtime, ["claude", "--no-refresh"])).code).toBe(0);
    const refresh = (): unknown =>
      JSON.parse(runtime.readFileSync(CLAUDE_SETTINGS_PATH)).statusLine.refreshInterval;
    expect(refresh()).toBeUndefined();
    expect(checksOf((await doctor(runtime)).out).get(CLAUDE_CHECK)?.status).toBe("ok");

    expect((await setup(runtime, ["claude"])).code).toBe(0);
    expect(refresh()).toBeUndefined();

    expect((await doctor(runtime, ["--fix", "claude"])).code).toBe(0);
    expect(refresh()).toBeUndefined();
    expect(checksOf((await doctor(runtime)).out).get(CLAUDE_CHECK)?.status).toBe("ok");
  });

  test("a custom padding, and Antigravity's stack_with_default, survive setup and --fix, and doctor is ok", async () => {
    const runtime = home();
    runtime.writeFileSync(
      ANTIGRAVITY_SETTINGS_PATH,
      json({ statusLine: entry(OWN_AGY, { enabled: true, padding: 3, stack_with_default: true }) }),
    );
    runtime.writeFileSync(
      CLAUDE_SETTINGS_PATH,
      json({
        statusLine: entry(CLAUDE_MAIN, { padding: 4, hideVimModeIndicator: true }),
      }),
    );

    for (const [label, step] of [
      ["setup antigravity", () => setup(runtime, ["antigravity"])],
      ["setup claude", () => setup(runtime, ["claude"])],
      ["doctor --fix antigravity", () => doctor(runtime, ["--fix", "antigravity"])],
      ["doctor --fix claude", () => doctor(runtime, ["--fix", "claude"])],
      ["doctor --fix", () => doctor(runtime, ["--fix"])],
    ] as const) {
      expect({ label, code: (await step()).code }).toEqual({ label, code: 0 });
      const checks = checksOf((await doctor(runtime)).out);
      expect({
        label,
        statuses: [checks.get(AGY_CHECK)?.status, checks.get(CLAUDE_CHECK)?.status],
      }).toEqual({ label, statuses: ["ok", "ok"] });
      expect(JSON.parse(runtime.readFileSync(ANTIGRAVITY_SETTINGS_PATH)).statusLine).toMatchObject({
        padding: 3,
        stack_with_default: true,
      });
      expect(JSON.parse(runtime.readFileSync(CLAUDE_SETTINGS_PATH)).statusLine.padding).toBe(4);
    }
  });

  test("a fresh Claude install refreshes every 10 s, and so does a takeover of a foreign entry with no interval", async () => {
    const fresh = home();
    expect((await setup(fresh, ["claude"])).code).toBe(0);
    expect(JSON.parse(fresh.readFileSync(CLAUDE_SETTINGS_PATH)).statusLine.refreshInterval).toBe(
      10,
    );

    const taken = home();
    taken.writeFileSync(CLAUDE_SETTINGS_PATH, json({ statusLine: entry("my-statusline") }));
    expect((await setup(taken, ["claude", "--replace-existing"])).code).toBe(0);
    const statusLine = JSON.parse(taken.readFileSync(CLAUDE_SETTINGS_PATH)).statusLine;
    expect(statusLine.command).toBe(CLAUDE_MAIN);
    expect(statusLine.refreshInterval).toBe(10);
  });

  test("a layout change that flips the Vim policy is not drift, and plain setup still rewrites it", async () => {
    const config = "/test-home/config.toml";
    const runtime = home({ AGENT_STATUSBAR_CONFIG: config });
    runtime.writeFileSync(config, '[layout]\nlines = [["model", "vim"]]\n');
    expect((await setup(runtime, ["claude"])).code).toBe(0);
    const hideVim = (): unknown =>
      JSON.parse(runtime.readFileSync(CLAUDE_SETTINGS_PATH)).statusLine.hideVimModeIndicator;
    expect(hideVim()).toBe(true);

    // `flags` does not draw the Vim mode, so setup would now show Claude's native indicator.
    runtime.writeFileSync(config, '[layout]\nlines = [["model", "flags"]]\n');
    const check = checksOf((await doctor(runtime)).out).get(CLAUDE_CHECK);
    expect(check?.status).toBe("ok");
    expect(check?.details).toContain("native-vim=hidden");

    expect((await setup(runtime, ["claude"])).code).toBe(0);
    expect(hideVim()).toBe(false);
  });
});

describe("DoctorCommand's Config check names the file its first error comes from", () => {
  const CONFIG_PATH = "/test-home/config.toml";
  const PRESET_PATH = "/test-home/presets/mine.toml";

  async function configLine(files: Record<string, string>): Promise<string> {
    const runtime = new MockPlatformRuntime({
      env: {
        AGENT_STATUSBAR_CONFIG: CONFIG_PATH,
        AGENT_STATUSBAR_PRESETS_DIR: "/test-home/presets",
      },
    });
    runtime.homedir = () => "/test-home";
    for (const [file, content] of Object.entries(files)) {
      runtime.writeFileSync(file, content);
    }
    let output = "";
    await new DoctorCommand().execute({
      args: [],
      runtime,
      stdout: (chunk) => {
        output += chunk;
      },
      stderr: () => {},
    });
    return output.split("\n").find((line) => line.includes(" Config:")) ?? "";
  }

  test("an error in a custom preset file names the preset file", async () => {
    const line = await configLine({
      [CONFIG_PATH]: '[layout]\npreset = "mine"\n',
      [PRESET_PATH]: '[layout]\nlines = [["model"]]\n\n[theme]\nname = "nrod"\n',
    });

    expect(line).toEndWith(
      `1 error(s), first: [config.theme.unknown] ${PRESET_PATH} $.theme.name: Unknown theme 'nrod'. Did you mean 'nord'?`,
    );
  });

  test("quotes its first error with an authored control character's escape, not the character", async () => {
    // TOML decodes each `\uXXXX`, so each document holds raw ESC and BEL characters.
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        '[theme]\n"k\\u001b[5mey" = 1\n',
        "first: [presentation.theme.key.unknown] $.theme.k\\u001b[5mey: Unknown theme key 'k\\u001b[5mey'.",
      ],
      [
        '[layout]\nlines = [[{ type = "mo\\u001b]0;pwned\\u0007del" }]]\n',
        "first: [presentation.widget.unknown] $.layout.lines[0][0].type: Unknown widget 'mo\\u001b]0;pwned\\u0007del'.",
      ],
    ];

    for (const [content, first] of cases) {
      const line = await configLine({ [CONFIG_PATH]: content });
      // Doctor's own status marker is the only SGR on the line; the check's text has no control.
      const details = line.slice(line.indexOf(" Config:"));
      expect(details).toEndWith(first);
      expect(details).not.toMatch(/[\u001b\u0007]/u);
      expect(line).not.toContain("\u0007");
    }
  });

  /**
   * Runs doctor on `files` and answers its Config line, the whole output and exit status. The
   * configuration path is {@link CONFIG_PATH} unless `env` says otherwise, and the home directory
   * is `/test-home` unless `home` names another, or none with `""`.
   */
  async function configCheck(
    files: Record<string, string>,
    env: Record<string, string> = { AGENT_STATUSBAR_CONFIG: CONFIG_PATH },
    home = "/test-home",
  ): Promise<{ line: string; output: string; exit: number }> {
    const runtime = new MockPlatformRuntime({ env: { ...env, NO_COLOR: "1" } });
    runtime.homedir = () => home;
    for (const [file, content] of Object.entries(files)) {
      runtime.writeFileSync(file, content);
    }
    let output = "";
    const exit = await new DoctorCommand().execute({
      args: [],
      runtime,
      stdout: (chunk) => {
        output += chunk;
      },
      stderr: () => {},
    });
    const line = output.split("\n").find((entry) => entry.includes(" Config:")) ?? "";
    return { line, output, exit };
  }

  // A TOML date is a `Temporal` object, which the descriptor copy could not clone.
  // Validation threw, and the catch-all reported the unusable file as no file at all.
  test("a date in a widget table is a document with errors, not a missing one", async () => {
    const { line, exit } = await configCheck({
      [CONFIG_PATH]:
        '[layout]\nlines = [[{ type = "model" }, { type = "time", format = 1979-05-27 }]]\n',
    });

    expect(line).toContain(
      `[FAIL] Config: ${CONFIG_PATH} has errors: the built-in defaults are used for antigravity and ` +
        "claude — 1 error(s), first: [presentation.widget.key.unread] " +
        "$.layout.lines[0][1].format: Widget 'time' does not read 'format'.",
    );
    expect(exit).toBe(1);
  });

  test("an error only in the claude table sends only claude back to the built-in defaults", async () => {
    const { line } = await configCheck({
      [CONFIG_PATH]: '[agents.claude.layout]\nlines = [["model","nosuchwidget"]]\n',
    });

    expect(line).toBe(
      `[FAIL] Config: ${CONFIG_PATH} has errors: the built-in defaults are used for claude; the document is still used for antigravity — 1 error(s), first: [presentation.widget.unknown] $.agents.claude.layout.lines[0][1]: Unknown widget 'nosuchwidget'.`,
    );
  });

  test("an error only in the antigravity table sends only antigravity back to the built-in defaults", async () => {
    const { line } = await configCheck({
      [CONFIG_PATH]: '[agents.antigravity.layout]\nlines = [["model","nosuchwidget"]]\n',
    });

    expect(line).toBe(
      `[FAIL] Config: ${CONFIG_PATH} has errors: the built-in defaults are used for antigravity; the document is still used for claude — 1 error(s), first: [presentation.widget.unknown] $.agents.antigravity.layout.lines[0][1]: Unknown widget 'nosuchwidget'.`,
    );
  });

  test("an error in the root scope sends every agent back to the built-in defaults", async () => {
    const { line } = await configCheck({
      [CONFIG_PATH]: '[layout]\nlines = [["model","nosuchwidget"]]\n',
    });

    expect(line).toBe(
      `[FAIL] Config: ${CONFIG_PATH} has errors: the built-in defaults are used for antigravity and claude — 1 error(s), first: [presentation.widget.unknown] $.layout.lines[0][1]: Unknown widget 'nosuchwidget'.`,
    );
  });

  test("one broken preset file named by both agent tables sends both agents back, though it is reported once", async () => {
    const { line } = await configCheck(
      {
        [CONFIG_PATH]:
          '[agents.claude.layout]\npreset = "broken"\n\n[agents.antigravity.layout]\npreset = "broken"\n',
        "/presets/broken.toml": '[layout]\nlines = [["model","nosuchwidget"]]\n',
      },
      { AGENT_STATUSBAR_CONFIG: CONFIG_PATH, AGENT_STATUSBAR_PRESETS_DIR: "/presets" },
    );

    expect(line).toBe(
      `[FAIL] Config: ${CONFIG_PATH} has errors: the built-in defaults are used for antigravity and claude — 1 error(s), first: [presentation.widget.unknown] /presets/broken.toml $.layout.lines[0][1]: Unknown widget 'nosuchwidget'.`,
    );
  });

  test("a thrown validation is a failure naming the file and the error, never [OK]", async () => {
    const validate = spyOn(ConfigEngine.prototype, "validate").mockImplementation(() =>
      Promise.reject(new Error("The object can not be cloned.")),
    );
    try {
      const { line, output, exit } = await configCheck({ [CONFIG_PATH]: "color = false\n" });

      expect(line).toContain(
        `[FAIL] Config: ${CONFIG_PATH} could not be validated — The object can not be cloned.`,
      );
      expect(output).toContain(
        `${line}\n               💡 Remedy: Run 'agent-statusbar config validate' to see the error\n`,
      );
      expect(line).not.toContain("[OK]");
      expect(line).not.toContain("No authored config found");
      expect(exit).toBe(1);
    } finally {
      validate.mockRestore();
    }
  });

  test("a config with errors has its Config line followed by the remedy to run config validate", async () => {
    const { line, output, exit } = await configCheck({
      [CONFIG_PATH]: '[layout]\nlines = [["model","nosuchwidget"]]\n',
    });

    expect(line).toStartWith(`[FAIL] Config: ${CONFIG_PATH} has errors: `);
    expect(output).toContain(
      `${line}\n               💡 Remedy: Run 'agent-statusbar config validate' for the full list\n`,
    );
    expect(exit).toBe(1);
  });

  test("a warning ahead of an error is neither counted nor shown as the first finding", async () => {
    // An unrecognised icon pack is a warning, and the theme is checked before the layout, so the
    // warning is the first diagnostic the document produces.
    const { line, exit } = await configCheck({
      [CONFIG_PATH]:
        '[theme]\nicons = "nosuchpack"\n\n[layout]\nlines = [["model","nosuchwidget"]]\n',
    });

    expect(line).toEndWith(
      "1 error(s), first: [presentation.widget.unknown] $.layout.lines[0][1]: Unknown widget 'nosuchwidget'.",
    );
    expect(line).not.toContain("presentation.theme.icons.unknown");
    expect(exit).toBe(1);
  });

  test("a valid authored config's Config line names the file it loaded", async () => {
    const { line } = await configCheck({ [CONFIG_PATH]: "color = false\n" });

    expect(line).toBe(`[OK]   Config: ${CONFIG_PATH} loads cleanly`);
  });

  test("with nothing at the configuration path, the Config line says the built-in defaults are in use", async () => {
    const valid = await configCheck({ [CONFIG_PATH]: "color = false\n" });
    const { line, exit } = await configCheck({});

    expect(line).toBe(
      `[OK]   Config: no configuration document at ${CONFIG_PATH}; the built-in defaults are in use`,
    );
    expect(exit).toBe(valid.exit);
  });

  test("with an empty file at the configuration path, the Config line says the built-in defaults are in use", async () => {
    const { line } = await configCheck({ [CONFIG_PATH]: " \n\t\n" });

    expect(line).toBe(
      `[OK]   Config: no configuration document at ${CONFIG_PATH}; the built-in defaults are in use`,
    );
  });

  test("with no configuration path at all, the Config line names no path", async () => {
    const { line } = await configCheck({}, {}, "");

    expect(line).toBe("[OK]   Config: no configuration document; the built-in defaults are in use");
  });
});
