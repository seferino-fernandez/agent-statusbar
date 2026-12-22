import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runCli } from "../../src/commands";
import { claudeInstall, diagnoseInstallation } from "../../src/install/installer";
import { stagedBinaryPath } from "../../src/install/staging";
import type { DiagnosticCheck } from "../../src/install/types";
import { withRuntime } from "../../src/platform/platformRuntime";
import type { PlatformRuntime } from "../../src/platform/platformRuntime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import {
  compiled,
  compiledMockRuntime,
  hooksCheckOf,
  hostRuntime,
  mockBuild,
  settingsCheckOf,
} from "../helpers/installFixtures";

async function shadowCheckOf(runtime: PlatformRuntime): Promise<DiagnosticCheck | null> {
  const checks = (await diagnoseInstallation(runtime)).checks;
  return checks.find(({ name }) => name === "Claude Code Project Status Line") ?? null;
}

/**
 * `runtime` with agent-statusbar's own `statusLine`, and `extra`, in its home's user settings, since
 * the hooks check warns only about agent-statusbar's own status line.
 */
function withOwnEntry(
  runtime: PlatformRuntime,
  extra: Readonly<Record<string, unknown>> = {},
): PlatformRuntime {
  const settings = path.join(runtime.homedir(), ".claude", "settings.json");
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  const statusLine = { command: `'${stagedBinaryPath(runtime)}' statusline claude` };
  fs.writeFileSync(settings, JSON.stringify({ statusLine, ...extra }));
  return runtime;
}

function writeLocal(directory: string, disableAllHooks: boolean): string {
  const file = path.join(directory, ".claude", "settings.local.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ disableAllHooks }));
  return file;
}

const CLAUDE_SETTINGS = "/test-home/.claude/settings.json";
const STAGED = "/test-home/.local/share/agent-statusbar/bin/agent-statusbar";
const OWN_CLAUDE_MAIN = `'${STAGED}' statusline claude`;

/** Doctor run in `/work/project` with `home` and only `user` as the user settings. */
function userRuntime(
  user: Readonly<Record<string, unknown>>,
  home = "/test-home",
): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime({ cwd: "/work/project" });
  runtime.homedir = () => home;
  runtime.writeFileSync(CLAUDE_SETTINGS, JSON.stringify(user));
  return runtime;
}

describe("Claude's hooks check", () => {
  const PROJECT = "/work/project/.claude/settings.json";
  const PROJECT_LOCAL = "/work/project/.claude/settings.local.json";
  const OWN = { type: "command", command: OWN_CLAUDE_MAIN };
  const FOREIGN = { type: "command", command: "ccstatusline" };

  /**
   * Doctor run in `/work/project` with `files`, the user file always holding agent-statusbar's own
   * `statusLine` beside what `files` gives it, since only that entry's skip is warned about.
   */
  function projectRuntime(files: Record<string, unknown>): MockPlatformRuntime {
    const runtime = new MockPlatformRuntime({ cwd: "/work/project" });
    runtime.homedir = () => "/test-home";
    for (const [file, body] of Object.entries({ [CLAUDE_SETTINGS]: {}, ...files })) {
      const settings = file === CLAUDE_SETTINGS ? { statusLine: OWN, ...body } : body;
      runtime.writeFileSync(
        file,
        typeof settings === "string" ? settings : JSON.stringify(settings),
      );
    }
    return runtime;
  }

  for (const [held, user] of [
    ["no entry of agent-statusbar's", { disableAllHooks: true }],
    ["another tool's statusLine", { statusLine: FOREIGN, disableAllHooks: true }],
  ] as const) {
    test(`returns no check when the user settings hold ${held}`, async () => {
      expect(await hooksCheckOf(userRuntime(user))).toBeNull();
      // A project-local true is no different: agent-statusbar has no status line for Claude to skip.
      const runtime = userRuntime(user);
      runtime.writeFileSync(PROJECT_LOCAL, JSON.stringify({ disableAllHooks: true }));
      expect(await hooksCheckOf(runtime)).toBeNull();
    });
  }

  test("returns no check without a home directory, where there is no staged binary", async () => {
    const runtime = userRuntime({ statusLine: OWN }, "");
    runtime.writeFileSync(PROJECT_LOCAL, JSON.stringify({ disableAllHooks: true }));
    expect(await hooksCheckOf(runtime)).toBeNull();
  });

  for (const [layer, file] of [
    ["user", CLAUDE_SETTINGS],
    ["project", PROJECT],
    ["project-local", PROJECT_LOCAL],
  ] as const) {
    test(`disableAllHooks: true in ${layer} settings warns, naming the layer and file`, async () => {
      const runtime = projectRuntime({ [file]: { disableAllHooks: true } });
      expect(await hooksCheckOf(runtime)).toEqual({
        name: "Claude Code Hooks",
        status: "warn",
        details: `disableAllHooks is true in ${layer} settings (${file}), so Claude Code skips agent-statusbar's status line`,
        remedy: `Remove disableAllHooks from ${file}, or set it to false`,
      });
    });
  }

  test("returns no check when no layer sets disableAllHooks", async () => {
    const runtime = projectRuntime({ [CLAUDE_SETTINGS]: {}, [PROJECT]: {} });
    expect(await hooksCheckOf(runtime)).toBeNull();
  });

  test("a project-local false overrides a true in user or project settings", async () => {
    for (const file of [CLAUDE_SETTINGS, PROJECT]) {
      const runtime = projectRuntime({
        [file]: { disableAllHooks: true },
        [PROJECT_LOCAL]: { disableAllHooks: false },
      });
      expect(await hooksCheckOf(runtime), file).toBeNull();
    }
  });

  // Observed on Claude Code 2.1.354: neither file's false brings hooks back past the other's true.
  test("between user and project settings a true wins, whichever of the two holds it", async () => {
    for (const [layer, on, off] of [
      ["user", CLAUDE_SETTINGS, PROJECT],
      ["project", PROJECT, CLAUDE_SETTINGS],
    ] as const) {
      const runtime = projectRuntime({
        [on]: { disableAllHooks: true },
        [off]: { disableAllHooks: false },
      });
      expect((await hooksCheckOf(runtime))?.details).toContain(`${layer} settings (${on})`);
    }
  });

  test("a true in a higher layer is named over a false in a lower one", async () => {
    const runtime = projectRuntime({
      [CLAUDE_SETTINGS]: { disableAllHooks: false },
      [PROJECT_LOCAL]: { disableAllHooks: true },
    });
    expect((await hooksCheckOf(runtime))?.details).toContain(
      `project-local settings (${PROJECT_LOCAL})`,
    );
  });

  test("an unparseable or non-boolean layer leaves the decision to the next layer", async () => {
    const runtime = projectRuntime({
      [PROJECT_LOCAL]: "{",
      [PROJECT]: { disableAllHooks: "false" },
      [CLAUDE_SETTINGS]: { disableAllHooks: true },
    });
    expect((await hooksCheckOf(runtime))?.details).toContain(`user settings (${CLAUDE_SETTINGS})`);
  });

  test("allowManagedHooksOnly outside managed settings has no effect in Claude, so it is not a check", async () => {
    const runtime = projectRuntime({
      [CLAUDE_SETTINGS]: { allowManagedHooksOnly: true },
      [PROJECT]: { allowManagedHooksOnly: true },
      [PROJECT_LOCAL]: { allowManagedHooksOnly: true },
    });
    expect(await hooksCheckOf(runtime)).toBeNull();
  });

  test("run from the home directory, the user file is read once and named as the user layer", async () => {
    const runtime = new MockPlatformRuntime({ cwd: "/test-home" });
    runtime.homedir = () => "/test-home";
    runtime.writeFileSync(
      CLAUDE_SETTINGS,
      JSON.stringify({ statusLine: OWN, disableAllHooks: true }),
    );
    expect((await hooksCheckOf(runtime))?.details).toContain(`user settings (${CLAUDE_SETTINGS})`);
  });

  test("the in-memory runtime's realpathSync resolves a link in an intermediate component, as the layer dedupe needs", () => {
    // Pins the mock beneath the mock-backed tests above; the behaviour through a linked HOME is
    // pinned on a real filesystem below, because the mock's reads follow only a final link.
    const runtime = new MockPlatformRuntime();
    runtime.writeFileSync("/real-home/.claude/settings.json", "{}");
    runtime.symlinkSync("/real-home", "/linked-home");
    runtime.symlinkSync("loop-b", "/loops/loop-a");
    runtime.symlinkSync("loop-a", "/loops/loop-b");

    expect(runtime.realpathSync("/linked-home/.claude/settings.json")).toBe(
      "/real-home/.claude/settings.json",
    );
    expect(runtime.realpathSync("/linked-home")).toBe("/real-home");
    expect(runtime.realpathSync("/linked-home/.claude/missing.json")).toBeNull();
    expect(runtime.realpathSync("/loops/loop-a")).toBeNull();
  });
});

describe("Claude's shadowed status-line check", () => {
  const PROJECT = "/work/project/.claude/settings.json";
  const PROJECT_LOCAL = "/work/project/.claude/settings.local.json";
  const OWN = { type: "command", command: OWN_CLAUDE_MAIN };

  /** agent-statusbar's own entry in the user file, doctor run in `/work/project`, and `files`. */
  function projectRuntime(files: Record<string, unknown>): MockPlatformRuntime {
    const runtime = compiledMockRuntime("/test-home", mockBuild("A"), { cwd: "/work/project" });
    runtime.writeFileSync(CLAUDE_SETTINGS, JSON.stringify({ statusLine: OWN }));
    for (const [file, body] of Object.entries(files)) {
      runtime.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
    }
    return runtime;
  }

  for (const [layer, file] of [
    ["project", PROJECT],
    ["project-local", PROJECT_LOCAL],
  ] as const) {
    test(`a foreign statusLine in ${layer} settings warns, naming the layer, file and command`, async () => {
      const runtime = projectRuntime({ [file]: { statusLine: { command: "other-hud" } } });
      expect(await settingsCheckOf(claudeInstall, runtime)).toMatchObject({ status: "ok" });
      expect(await shadowCheckOf(runtime)).toEqual({
        name: "Claude Code Project Status Line",
        status: "warn",
        details: `statusLine in ${layer} settings (${file}) runs other-hud, and outranks the user settings' statusLine in this project`,
        remedy: `Remove statusLine from ${file}`,
      });
    });
  }

  test("with a foreign statusLine in both project layers, the project-local one is named", async () => {
    const runtime = projectRuntime({
      [PROJECT]: { statusLine: { command: "project-hud" } },
      [PROJECT_LOCAL]: { statusLine: { command: "local-hud" } },
    });
    expect((await shadowCheckOf(runtime))?.details).toBe(
      `statusLine in project-local settings (${PROJECT_LOCAL}) runs local-hud, and outranks the user settings' statusLine in this project`,
    );
  });

  for (const [held, user, warns] of [
    ["no statusLine", {}, false],
    [
      "another tool's statusLine",
      { statusLine: { type: "command", command: "starship prompt" } },
      false,
    ],
    ["agent-statusbar's own statusLine", { statusLine: OWN }, true],
  ] as const) {
    test(`with ${held} in the user settings, a foreign project statusLine ${warns ? "warns" : "gives no check"}`, async () => {
      const runtime = projectRuntime({
        [CLAUDE_SETTINGS]: user,
        [PROJECT]: { statusLine: { type: "command", command: "echo hi" } },
      });
      expect(await shadowCheckOf(runtime)).toEqual(
        warns
          ? {
              name: "Claude Code Project Status Line",
              status: "warn",
              details: `statusLine in project settings (${PROJECT}) runs echo hi, and outranks the user settings' statusLine in this project`,
              remedy: `Remove statusLine from ${PROJECT}`,
            }
          : null,
      );
    });
  }

  test("agent-statusbar's own command in the project layer shadows nothing", async () => {
    expect(await shadowCheckOf(projectRuntime({ [PROJECT]: { statusLine: OWN } }))).toBeNull();
  });

  test("agent-statusbar's own command in the project-local layer decides over a foreign project one", async () => {
    const runtime = projectRuntime({
      [PROJECT_LOCAL]: { statusLine: OWN },
      [PROJECT]: { statusLine: { command: "other-hud" } },
    });
    expect(await shadowCheckOf(runtime)).toBeNull();
  });

  test("no statusLine in either project layer gives no check", async () => {
    const runtime = projectRuntime({ [PROJECT]: { model: "opus" }, [PROJECT_LOCAL]: {} });
    expect(await shadowCheckOf(runtime)).toBeNull();
  });

  test("an unparseable project file gives no check", async () => {
    expect(await shadowCheckOf(projectRuntime({ [PROJECT]: "{" }))).toBeNull();
  });

  test("an unparseable layer or one whose statusLine is no entry leaves the decision to the next", async () => {
    for (const local of ["{", { statusLine: { type: "command" } }]) {
      const runtime = projectRuntime({
        [PROJECT_LOCAL]: local,
        [PROJECT]: { statusLine: { command: "other-hud" } },
      });
      expect((await shadowCheckOf(runtime))?.details).toContain(`project settings (${PROJECT})`);
    }
  });
});

/**
 * Where `settings.local.json` is read, on a real filesystem: repositories are real directories
 * with a `.git` directory, or a `.git` file plus a `commondir` for a linked worktree, and the
 * runtime's working and home directories are pointed into the temporary tree.
 */
describe("Claude's hooks check finds settings.local.json where Claude Code does", () => {
  let temporary: string;
  let home: string;

  beforeEach(() => {
    temporary = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-local-settings-"));
    home = path.join(temporary, "home");
    fs.mkdirSync(home, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(temporary, { recursive: true, force: true });
  });

  function runtimeAt(cwd: string) {
    fs.mkdirSync(cwd, { recursive: true });
    return withOwnEntry(withRuntime(hostRuntime(), { cwd: () => cwd, homedir: () => home }));
  }

  test("from a subdirectory of a repository, the root's local file is read", async () => {
    const repo = path.join(temporary, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const rootLocal = writeLocal(repo, true);

    const check = await hooksCheckOf(runtimeAt(path.join(repo, "src", "deep")));

    expect(check?.status).toBe("warn");
    expect(check?.details).toContain(`project-local settings (${rootLocal})`);
  });

  test("from a subdirectory of a repository, a foreign statusLine in the root's local file is named by the shadowed status-line check", async () => {
    const repo = path.join(temporary, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const rootLocal = path.join(repo, ".claude", "settings.local.json");
    fs.mkdirSync(path.dirname(rootLocal), { recursive: true });
    fs.writeFileSync(rootLocal, JSON.stringify({ statusLine: { command: "other-hud" } }));
    // Only agent-statusbar's own user entry can be shadowed, so the user file holds it.
    const runtime = runtimeAt(path.join(repo, "src", "deep"));
    const userSettings = path.join(home, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(userSettings), { recursive: true });
    fs.writeFileSync(
      userSettings,
      JSON.stringify({
        statusLine: { command: `'${stagedBinaryPath(runtime)}' statusline claude` },
      }),
    );

    const checks = (await diagnoseInstallation(runtime)).checks;

    expect(checks.find(({ name }) => name === "Claude Code Project Status Line")?.details).toBe(
      `statusLine in project-local settings (${rootLocal}) runs other-hud, and outranks the user settings' statusLine in this project`,
    );
  });

  test("from a linked worktree, the main checkout's local file is read", async () => {
    const main = path.join(temporary, "main");
    const worktree = path.join(temporary, "linked");
    const worktreeGitDir = path.join(main, ".git", "worktrees", "linked");
    fs.mkdirSync(worktreeGitDir, { recursive: true });
    fs.writeFileSync(path.join(worktreeGitDir, "commondir"), "../..\n");
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);
    const mainLocal = writeLocal(main, true);
    // The worktree's own local file would clear the warning if it were the one read.
    writeLocal(worktree, false);

    const check = await hooksCheckOf(runtimeAt(worktree));

    expect(check?.details).toContain(`project-local settings (${mainLocal})`);
  });

  test("a local file in a starting directory that is not the root is ignored", async () => {
    const repo = path.join(temporary, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const sub = path.join(repo, "packages", "app");
    writeLocal(sub, true);

    expect(await hooksCheckOf(runtimeAt(sub))).toBeNull();
  });

  test("outside any repository, the working directory's local file is read", async () => {
    const plain = path.join(temporary, "plain");
    const local = writeLocal(plain, true);

    expect((await hooksCheckOf(runtimeAt(plain)))?.details).toContain(
      `project-local settings (${local})`,
    );
  });

  test("when the repository root is the home directory, the working directory's local file is read", async () => {
    fs.mkdirSync(path.join(home, ".git"), { recursive: true });
    writeLocal(home, false);
    const project = path.join(home, "project");
    const local = writeLocal(project, true);

    expect((await hooksCheckOf(runtimeAt(project)))?.details).toContain(
      `project-local settings (${local})`,
    );
  });

  test("in a Jujutsu workspace with no colocated Git directory, the working directory's local file is read", async () => {
    const workspace = path.join(temporary, "jj-workspace");
    fs.mkdirSync(path.join(workspace, ".jj"), { recursive: true });
    // The workspace root's file would clear the warning if jj counted as a git repository.
    writeLocal(workspace, false);
    const sub = path.join(workspace, "sub");
    const local = writeLocal(sub, true);

    expect((await hooksCheckOf(runtimeAt(sub)))?.details).toContain(
      `project-local settings (${local})`,
    );
  });

  test("from a linked worktree of a bare repository, the worktree's own local file is read", async () => {
    const store = path.join(temporary, "store");
    const bare = path.join(store, "project.git");
    const worktree = path.join(temporary, "wt");
    const worktreeGitDir = path.join(bare, "worktrees", "wt");
    fs.mkdirSync(worktreeGitDir, { recursive: true });
    fs.writeFileSync(path.join(worktreeGitDir, "commondir"), "../..\n");
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);
    // A bare common dir has no main checkout; its parent directory is not one either.
    writeLocal(store, false);
    const local = writeLocal(worktree, true);

    expect((await hooksCheckOf(runtimeAt(worktree)))?.details).toContain(
      `project-local settings (${local})`,
    );
  });

  /**
   * A real home directory that is a git repository root, and a link to it, so HOME and the
   * working directory can each spell it the other way.
   */
  function linkedRepositoryHome() {
    const real = path.join(temporary, "real-home");
    const link = path.join(temporary, "linked-home");
    fs.mkdirSync(path.join(real, ".git"), { recursive: true });
    fs.symlinkSync(real, link);
    // The root's file would clear the warning if the home exception missed.
    writeLocal(real, false);
    return { real, link };
  }

  test("with HOME given through a link to a repository root, the working directory's local file is read", async () => {
    const { real, link } = linkedRepositoryHome();
    const project = path.join(real, "project");
    const local = writeLocal(project, true);
    const runtime = withOwnEntry(
      withRuntime(hostRuntime(), {
        cwd: () => project,
        homedir: () => link,
      }),
    );

    expect((await hooksCheckOf(runtime))?.details).toContain(`project-local settings (${local})`);
  });

  test("with the working directory reached through a link to a home repository root, its own local file is read", async () => {
    const { real, link } = linkedRepositoryHome();
    const project = path.join(link, "project");
    const local = writeLocal(project, true);
    const runtime = withOwnEntry(
      withRuntime(hostRuntime(), {
        cwd: () => project,
        homedir: () => real,
      }),
    );

    expect((await hooksCheckOf(runtime))?.details).toContain(`project-local settings (${local})`);
  });

  test("run from the home directory spelled through a link, the user file is read once, as the user layer", async () => {
    const real = path.join(temporary, "real-home");
    const link = path.join(temporary, "linked-home");
    fs.mkdirSync(path.join(real, ".claude"), { recursive: true });
    fs.symlinkSync(real, link);
    const runtime = withOwnEntry(
      withRuntime(hostRuntime(), {
        cwd: () => real,
        homedir: () => link,
      }),
      { disableAllHooks: true },
    );

    expect((await hooksCheckOf(runtime))?.details).toContain(
      `user settings (${path.join(link, ".claude", "settings.json")})`,
    );
  });
});

describe("Claude setup derives the native Vim indicator from the layout", () => {
  const configPath = "/mock/config.toml";
  const settingsPath = "/mock/home/.claude/settings.json";

  /** Run `setup claude` against an in-memory home, with `config` as the agent-statusbar config. */
  async function setupClaude(
    config: string | undefined,
    flags: Array<string> = [],
    existing?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const runtime = compiled(
      new MockPlatformRuntime({ env: { AGENT_STATUSBAR_CONFIG: configPath } }),
    );
    if (config !== undefined) {
      runtime.writeFileSync(configPath, config);
    }
    if (existing !== undefined) {
      runtime.writeFileSync(settingsPath, JSON.stringify(existing));
    }
    let stderr = "";
    const code = await runCli(["setup", "claude", ...flags], {
      runtime,
      stdout: () => {},
      stderr: (chunk) => (stderr += chunk),
    });
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const settings: { statusLine: Record<string, unknown> } = JSON.parse(
      runtime.readFileSync(settingsPath),
    );
    return settings.statusLine;
  }

  const vimAtEveryWidth = `[layout]
lines = [["model", "vim"]]

[[layout.breakpoints]]
min_width = 80
lines = [["model"], ["vim"]]

[[layout.breakpoints]]
min_width = 120
lines = [["vim", "cwd"]]
`;

  /** A layout with no `vim` widget anywhere: `flags` does not draw the Vim mode. */
  const noVim = `[layout]
lines = [["model", "flags"]]
`;

  test("the default preset draws vim at every width, so the native indicator is hidden", async () => {
    expect((await setupClaude(undefined)).hideVimModeIndicator).toBe(true);
  });

  test("vim in the base lines and every breakpoint hides the native indicator", async () => {
    expect((await setupClaude(vimAtEveryWidth)).hideVimModeIndicator).toBe(true);
  });

  test("a layout without vim keeps the native indicator shown, even with flags", async () => {
    expect((await setupClaude(noVim)).hideVimModeIndicator).toBe(false);
  });

  test.each(["Vim", " vim "])(
    "vim spelled %p in every line set hides the native indicator, as the grid draws it as vim",
    async (spelling) => {
      const config = vimAtEveryWidth.replaceAll('"vim"', JSON.stringify(spelling));
      expect((await setupClaude(config)).hideVimModeIndicator).toBe(true);
    },
  );

  test("vim in any spelling missing from one breakpoint keeps the native indicator shown", async () => {
    const config = `[layout]
lines = [["model", "Vim"]]

[[layout.breakpoints]]
min_width = 80
lines = [["VIM"]]

[[layout.breakpoints]]
min_width = 100
lines = [[" vim "]]

[[layout.breakpoints]]
min_width = 120
lines = [["model", "cwd"]]
`;
    // A rejected config would fall back to the default preset and hide the indicator, so `false`
    // here also shows every spelling above validated.
    expect((await setupClaude(config)).hideVimModeIndicator).toBe(false);
  });

  test("vim in every breakpoint but not the base lines keeps the native indicator shown", async () => {
    const config = vimAtEveryWidth.replace('lines = [["model", "vim"]]', 'lines = [["model"]]');
    expect((await setupClaude(config)).hideVimModeIndicator).toBe(false);
  });

  test("a layout scoped to Claude alone decides, so one without vim keeps the native indicator shown", async () => {
    const config = `[agents.claude.layout]
lines = [["model"]]
`;
    expect(await setupClaude(config)).toEqual({
      type: "command",
      command: "'/mock/home/.local/share/agent-statusbar/bin/agent-statusbar' statusline claude",
      refreshInterval: 10,
      hideVimModeIndicator: false,
    });
  });

  test("a Claude layout drawing vim hides the native indicator over a global layout without it", async () => {
    const config = `[layout]
lines = [["model"]]

[agents.claude.layout]
lines = [["model", "vim"]]
`;
    expect(await setupClaude(config)).toEqual({
      type: "command",
      command: "'/mock/home/.local/share/agent-statusbar/bin/agent-statusbar' statusline claude",
      refreshInterval: 10,
      hideVimModeIndicator: true,
    });
  });

  test("a rejected config derives from the default preset the status line falls back to", async () => {
    // Valid on its own, but `preset` beside `lines` is an error, so the whole config is ignored
    // and the default preset, which draws vim at every width, decides.
    const config = noVim.replace("[layout]\n", '[layout]\npreset = "default"\n');
    expect((await setupClaude(config)).hideVimModeIndicator).toBe(true);
  });

  test("--show-vim-mode-indicator overrides a layout that shows the Vim mode", async () => {
    const statusLine = await setupClaude(vimAtEveryWidth, ["--show-vim-mode-indicator"]);
    expect(statusLine.hideVimModeIndicator).toBe(false);
  });

  test("--hide-vim-mode-indicator overrides a layout without the vim widget", async () => {
    const statusLine = await setupClaude(noVim, ["--hide-vim-mode-indicator"]);
    expect(statusLine.hideVimModeIndicator).toBe(true);
  });

  test("rerunning setup replaces a stored true when the layout has no vim widget", async () => {
    const statusLine = await setupClaude(noVim, [], {
      statusLine: {
        type: "command",
        command: "'/mock/home/.local/share/agent-statusbar/bin/agent-statusbar' statusline claude",
        hideVimModeIndicator: true,
      },
    });
    expect(statusLine.hideVimModeIndicator).toBe(false);
  });
});
