import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCli } from "../src/commands";
import { VersionCommand, version } from "../src/commands/version";
import { defaultConfig } from "../src/config/cascade";
import { claudeModFiles } from "../src/install/claudeModFiles";
import { INSTALL_ADAPTERS, claudeInstall } from "../src/install/installer";
import { pluginFiles } from "../src/install/pluginFiles";
import { MockPlatformRuntime } from "../src/platform/mockPlatformRuntime";
import { BunRuntimeAdapter, withRuntime } from "../src/platform/platformRuntime";
import { strip } from "../src/text/ansi";
import { documentedPayload } from "./helpers/fixtures";
import { renderHud } from "./helpers/providerRegistry";

/** Environment variables a test runtime answers for itself, by name; `undefined` reads as unset. */
interface EnvironmentOverrides {
  readonly [name: string]: string | undefined;
}

const BINARY_PATH = path.resolve(import.meta.dir, "..", "dist", "agent-statusbar");
// Child-process presentation tests pin layer zero so their contract does not depend on the shell
// that invoked Bun. Empty values mean Classic with colour enabled.
const CLASSIC_CLI_ENV = { ...process.env, COLORTERM: "", NO_COLOR: "" };

/** Temp directories created in the current test; removed after each. */
const tempDirs: Array<string> = [];

function trackTempDir(prefix = "agent-statusbar-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function worktreeFixture() {
  const root = trackTempDir();
  const repo = path.join(root, "repo");
  const worktree = path.join(root, "wt");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "agent-statusbar@example.invalid"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "agent-statusbar"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "file.txt"), "x\n");
  execFileSync("git", ["add", "file.txt"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
  execFileSync("git", ["branch", "-m", "main"], { cwd: repo });
  execFileSync("git", ["branch", "wt-branch"], { cwd: repo });
  execFileSync("git", ["worktree", "add", "-q", worktree, "wt-branch"], { cwd: repo });
  return { repo, worktree };
}

test("renderHud uses the AGENT_STATUSBAR_GIT_BRANCH branch when no payload directory names a repository", async () => {
  const payload = `{
    "cwd": "agent-statusbar",
    "model": {"display_name": "Gemini 3.5 Flash (High)"},
    "context_window": {"used_percentage": 12},
    "agent_state": "idle",
    "plan_tier": "Google AI Pro",
    "terminal_width": 120,
    "vcs": {"type": "git"}
  }`;

  const out = await renderHud(payload, defaultConfig(), {
    runtime: new BunRuntimeAdapter(),
    branch: "main",
  });
  const git = defaultConfig().theme.icons.git;
  expect(strip(out)).toContain(`${git}main`);
  expect(out).toContain(`\x1b[35m${git}main`);
});

test("renderHud prefers workspace current dir over project dir for worktrees", async () => {
  const { repo, worktree } = worktreeFixture();
  const payload = JSON.stringify({
    cwd: worktree,
    workspace: { project_dir: repo, current_dir: worktree },
    model: { display_name: "Gemini 3.5 Flash (High)" },
    context_window: { used_percentage: 12 },
    agent_state: "idle",
    plan_tier: "Google AI Pro",
    terminal_width: 120,
    vcs: { type: "git" },
  });

  expect(
    strip(await renderHud(payload, defaultConfig(), { runtime: new BunRuntimeAdapter() })),
  ).toContain(`${defaultConfig().theme.icons.git}wt-branch`);
});

test("the staged Antigravity plugin.json carries the version `agent-statusbar version` prints", () => {
  const pluginJson = pluginFiles("").find((file) => file.path === "plugin.json");
  let printed = "";

  const code = new VersionCommand().execute({
    args: [],
    runtime: new MockPlatformRuntime(),
    stdout: (chunk) => (printed += chunk),
    stderr: () => {},
  });

  expect(code).toBe(0);
  expect(printed).toBe(`${JSON.parse(pluginJson!.text).version}\n`);
});

test("the staged Claude plugin.json carries the version `agent-statusbar version` prints", () => {
  const pluginJson = claudeModFiles("/staged/agent-statusbar").find(
    (file) => file.path === ".claude-plugin/plugin.json",
  );
  let printed = "";

  const code = new VersionCommand().execute({
    args: [],
    runtime: new MockPlatformRuntime(),
    stdout: (chunk) => (printed += chunk),
    stderr: () => {},
  });

  expect(code).toBe(0);
  expect(printed).toBe(`${JSON.parse(pluginJson!.text).version}\n`);
});

/** Whether any reading under `readingDirectory` has a published result. */
function hasPublishedResult(readingDirectory: string): boolean {
  if (!fs.existsSync(readingDirectory)) {
    return false;
  }
  return fs
    .readdirSync(readingDirectory, { recursive: true, encoding: "utf8" })
    .some((name) => name.endsWith(".result.json"));
}

// The entrypoint gate on `spawnSelfBackground` declines every process that is not this program,
// and a gate that also declined this program would fail silently: a render would keep answering
// with stale or missing readings and nothing would say why. So both shapes this program is launched
// in are run for real here, against an empty cache, and each has to leave behind a published git
// status reading. Only the detached `__refresh` child writes one.
describe("a statusline render hands its git status refresh to a detached copy of this program", () => {
  const launches = [
    ["bun src/main.ts", [process.execPath, path.resolve(import.meta.dir, "..", "src", "main.ts")]],
    ["dist/agent-statusbar", [BINARY_PATH]],
  ] as const;

  for (const [shape, [executable, ...entrypoint]] of launches) {
    test(
      shape,
      async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-self-relaunch-"));
        try {
          const repo = path.join(root, "repo");
          const cache = path.join(root, "cache");
          fs.mkdirSync(repo);
          execFileSync("git", ["init", "-q"], { cwd: repo });
          const payload = {
            cwd: repo,
            workspace: { current_dir: repo, project_dir: repo },
            model: { id: "claude-haiku-4-5", display_name: "Claude Haiku 4.5" },
          };

          const render = spawnSync(executable, [...entrypoint, "statusline", "claude"], {
            cwd: repo,
            input: JSON.stringify(payload),
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              HOME: root,
              COLUMNS: "120",
              AGENT_STATUSBAR_CONFIG: "/dev/null",
              AGENT_STATUSBAR_CACHE_DIR: cache,
            },
          });
          expect(render.status).toBe(0);

          const readings = path.join(cache, "git-status");
          for (let attempt = 0; attempt < 500 && !hasPublishedResult(readings); attempt++) {
            await Bun.sleep(20);
          }
          expect(hasPublishedResult(readings)).toBe(true);
        } finally {
          // The detached child may still be finishing its sweep of the cache it just published to.
          fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      },
      20_000,
    );
  }
});

describe("compiled dist/agent-statusbar binary smoke tests", () => {
  const antigravityPayload = {
    cwd: "/Users/dev/project",
    terminal_width: 120,
    session_id: "test-session",
    model: { id: "gemini-3.5-pro", display_name: "Gemini 3.5 Pro" },
    workspace: { current_dir: "project", project_dir: "project" },
    context_window: {
      total_input_tokens: 50_000,
      total_output_tokens: 2000,
      context_window_size: 1_000_000,
      used_percentage: 5.2,
      remaining_percentage: 94.8,
    },
    agent_state: "working",
    cycle_mode: "accept-edits",
    vcs: { type: "git" },
    sandbox: { enabled: true },
    plan_tier: "Google AI Pro",
  };

  test("dist standalone CLI version and empty statusline", () => {
    expect(execFileSync(BINARY_PATH, ["version"], { encoding: "utf8" })).toBe(`${version}\n`);
    expect(execFileSync(BINARY_PATH, ["statusline"], { input: "", encoding: "utf8" })).toBe(
      "agent-statusbar\n",
    );
  }, 15_000);

  // `antigravityPayload` is detected as Antigravity (it carries `agent_state` and `plan_tier`; see
  // `antigravityProvider.metadata.matches` in src/providers/antigravity.ts), so the documented
  // Claude payload is rendered beside it. The compiled binary must run `runCli` under `--bytecode`,
  // where `import.meta.path` keeps the original source path while `Bun.main` points at the bunfs
  // path, so an entry guard comparing the two would exit 0 with no output for every command.
  // Rendering both payloads catches a regression in either provider's dispatch path.
  test("compiled statusline renders Antigravity and Claude payloads cleanly", () => {
    expect(fs.existsSync(BINARY_PATH)).toBe(true);

    const antigravity = spawnSync(BINARY_PATH, ["statusline"], {
      input: JSON.stringify(antigravityPayload),
      encoding: "utf8",
      env: { ...CLASSIC_CLI_ENV, AGENT_STATUSBAR_GIT_BRANCH: "feature/theme" },
    });
    expect(antigravity.status).toBe(0);
    expect(antigravity.stdout.length).toBeGreaterThan(0);
    expect(antigravity.stdout).not.toContain("undefined");

    const claude = spawnSync(BINARY_PATH, ["statusline"], {
      input: JSON.stringify(documentedPayload("claude")),
      encoding: "utf8",
      env: CLASSIC_CLI_ENV,
    });
    expect(claude.status).toBe(0);
    expect(claude.stdout.length).toBeGreaterThan(0);
    expect(claude.stdout).not.toContain("undefined");
  }, 15_000);

  test("compiled preview renders cleanly across widths", () => {
    for (const width of [60, 80, 100, 120]) {
      const proc = spawnSync(BINARY_PATH, ["preview", `--width=${width}`], {
        encoding: "utf8",
        env: CLASSIC_CLI_ENV,
      });

      expect(proc.status).toBe(0);
      expect(proc.stdout).toContain("=== agent-statusbar Preview ===");
      expect(proc.stdout).toContain(`--- Antigravity (${width} columns) ---`);
      expect(proc.stdout).not.toContain("undefined");
    }
  }, 15_000);

  test("compiled statusline resolves a custom TOML theme via AGENT_STATUSBAR_THEMES_DIR", () => {
    const tmpDir = trackTempDir("agent-statusbar-cli-theme-");
    const tmpConfigDir = trackTempDir("agent-statusbar-cli-config-");
    fs.writeFileSync(
      path.join(tmpDir, "cyber-solar.toml"),
      [
        'icons = "emoji"',
        'accent = "#ff007f"',
        'muted = "#555555"',
        'success = "#00ff88"',
        'warning = "#ffaa00"',
        'danger = "#ff0033"',
        'info = "#00ddff"',
        'surface = "#111122"',
        'text = "#ffffff"',
        "",
      ].join("\n"),
      "utf8",
    );
    const configTomlPath = path.join(tmpConfigDir, "config.toml");
    fs.writeFileSync(configTomlPath, '[theme]\nname = "cyber-solar"\n', "utf8");

    const proc = spawnSync(BINARY_PATH, ["statusline"], {
      input: JSON.stringify(antigravityPayload),
      encoding: "utf8",
      env: {
        ...CLASSIC_CLI_ENV,
        AGENT_STATUSBAR_THEMES_DIR: tmpDir,
        AGENT_STATUSBAR_CONFIG: configTomlPath,
      },
    });

    expect(proc.status).toBe(0);
    expect(proc.stdout).toContain("📁");
  }, 15_000);

  // A compiled Bun binary autoloads `.env` and `bunfig.toml` from its cwd unless the build turns
  // that off, and a render's cwd is the user's project. The project's `.env` must not reach the
  // HUD's environment, and its `bunfig.toml` preload must not run.
  test("dist binary ignores a .env and bunfig.toml in its working directory", () => {
    const payload = JSON.stringify(documentedPayload("claude"));
    const root = trackTempDir("agent-statusbar-autoload-");
    const plain = path.join(root, "plain");
    const project = path.join(root, "project");
    fs.mkdirSync(plain);
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, ".env"), "AGENT_STATUSBAR_COLUMNS=30\n");
    fs.writeFileSync(path.join(project, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    fs.writeFileSync(
      path.join(project, "preload.ts"),
      'require("node:fs").writeFileSync(require("node:path").join(__dirname, "preloaded"), "");\n',
    );
    const render = (cwd: string) =>
      execFileSync(BINARY_PATH, ["statusline"], {
        cwd,
        input: payload,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: root,
          COLUMNS: "120",
          AGENT_STATUSBAR_CONFIG: "/dev/null",
          AGENT_STATUSBAR_CACHE_DIR: path.join(root, "cache"),
        },
      });
    const baseline = render(plain);
    expect(render(project)).toBe(baseline);
    expect(fs.existsSync(path.join(project, "preloaded"))).toBe(false);
  }, 15_000);
});

test("install adapters' settings paths are null when homedir is unavailable", () => {
  const origHomedir = os.homedir;
  const origHome = process.env.HOME;
  const origClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  try {
    (os as unknown as { homedir: () => string }).homedir = () => "";
    delete process.env.HOME;
    delete process.env.CLAUDE_CONFIG_DIR;
    expect(INSTALL_ADAPTERS).toHaveLength(2);
    for (const adapter of INSTALL_ADAPTERS) {
      expect(adapter.settingsPath()).toBeNull();
    }
  } finally {
    os.homedir = origHomedir;
    if (origHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = origHome;
    }
    if (origClaudeConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = origClaudeConfigDir;
    }
  }
});

test("runCli version and help flags", async () => {
  let stdout1 = "";
  const code1 = await runCli(["--version"], {
    stdout: (m) => {
      stdout1 += m;
    },
  });
  expect(code1).toBe(0);
  expect(stdout1).toContain(version);

  let stdout2 = "";
  const code2 = await runCli(["-v"], {
    stdout: (m) => {
      stdout2 += m;
    },
  });
  expect(code2).toBe(0);
  expect(stdout2).toContain(version);

  // Requested help is the command's output, so it goes to stdout and nothing goes to stderr.
  for (const flag of ["--help", "-h", "help"]) {
    let stdout = "";
    let stderr = "";
    const code = await runCli([flag], {
      stdout: (m) => {
        stdout += m;
      },
      stderr: (m) => {
        stderr += m;
      },
    });
    expect(code).toBe(0);
    expect(stdout).toContain("usage: agent-statusbar [");
    expect(stderr).toBe("");
  }
});

test("runCli setup from source refuses with the build step before touching the settings path", async () => {
  // `bun test` runs the source, so the production runtime has no compiled binary to stage. The
  // settings file is the preload sandbox's default Claude path, never the real home's.
  const settingsPath = claudeInstall.settingsPath(new BunRuntimeAdapter())!;
  const read = () => (fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, "utf8") : null);
  const before = read();
  let stderr = "";
  const code = await runCli(["setup", "claude"], {
    stderr: (m) => {
      stderr += m;
    },
  });
  expect(code).toBe(1);
  expect(stderr).toContain("this is running from source");
  expect(stderr).toContain("'bun run build' then 'dist/agent-statusbar setup claude'");
  expect(read()).toBe(before);
});

test("runCli dispatches uninstall as its own command, not an alias of setup", async () => {
  // Every location the command could reach is inside a fresh directory: HOME, both XDG roots, the
  // config file and no cache override, so nothing outside it is read or removed.
  const temporary = trackTempDir("agent-statusbar-home-");
  const home = path.join(temporary, "home");
  fs.mkdirSync(home);
  const base = new BunRuntimeAdapter();
  const env: EnvironmentOverrides = {
    HOME: home,
    XDG_CACHE_HOME: path.join(temporary, "xdg-cache"),
    XDG_CONFIG_HOME: path.join(temporary, "xdg-config"),
    AGENT_STATUSBAR_CONFIG: path.join(temporary, "xdg-config", "agent-statusbar", "config.toml"),
    AGENT_STATUSBAR_CACHE_DIR: undefined,
    CLAUDE_CONFIG_DIR: undefined,
  };
  const runtime = withRuntime(base, {
    homedir: () => home,
    env: (name) => (Object.hasOwn(env, name) ? env[name] : base.env(name)),
    compiledExecutablePath: () => null,
  });

  const settingsPath = path.join(home, ".claude", "settings.json");
  const staged = path.join(home, ".local", "share", "agent-statusbar", "bin", "agent-statusbar");
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({
      model: "opus",
      statusLine: { type: "command", command: `'${staged}' statusline claude` },
    }),
  );

  let stdout = "";
  let stderr = "";
  const code = await runCli(["uninstall"], {
    runtime,
    stdout: (m) => {
      stdout += m;
    },
    stderr: (m) => {
      stderr += m;
    },
  });
  expect(code).toBe(0);
  expect(stderr).toBe("");
  expect(stdout).toContain(`Removed: statusLine from ${settingsPath}`);
  expect(JSON.parse(fs.readFileSync(settingsPath, "utf8"))).toEqual({ model: "opus" });
  expect(fs.existsSync(`${settingsPath}.bak`)).toBe(false);

  // It takes no provider: the staged binary is shared by both.
  let argErr = "";
  const argCode = await runCli(["uninstall", "claude"], {
    runtime,
    stdout: () => {},
    stderr: (m) => {
      argErr += m;
    },
  });
  expect(argCode).toBe(1);
  expect(argErr).toContain("usage: agent-statusbar uninstall");
});

test("renderHud renders a legal branch name containing punctuation", async () => {
  const payload = JSON.stringify({ cwd: "not-a-repo" });
  const out = await renderHud(payload, defaultConfig(), {
    runtime: new BunRuntimeAdapter(),
    branch: "feature/test$legal!branch",
  });
  expect(strip(out)).toContain("feature/test$legal!branch");
});

test("runCli uses the default output sinks when deps omitted", async () => {
  // The defaults write descriptors 1 and 2 directly, so this output is intercepted at
  // `fs.writeSync` rather than at `process.stdout`. Omitting `deps` still routes a command's
  // output to this process's own stdout, and a usage error to its stderr.
  const originalWriteSync = fs.writeSync;
  let stdoutWritten = "";
  let stderrWritten = "";
  (fs as unknown as { writeSync: (descriptor: number, buffer: Buffer) => number }).writeSync = (
    descriptor: number,
    buffer: Buffer,
  ) => {
    const text = Buffer.from(buffer).toString("utf8");
    if (descriptor === 1) {
      stdoutWritten += text;
    }
    if (descriptor === 2) {
      stderrWritten += text;
    }
    return buffer.length;
  };
  try {
    const code = await runCli(["version"]);
    expect(code).toBe(0);
    expect(stdoutWritten).toContain(version);

    const errCode = await runCli(["unknown-command"]);
    expect(errCode).toBe(2);
    expect(stderrWritten).toContain("usage:");
  } finally {
    fs.writeSync = originalWriteSync;
  }
});
