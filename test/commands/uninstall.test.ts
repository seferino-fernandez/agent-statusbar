import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DoctorCommand } from "../../src/commands/doctor";
import { SetupCommand } from "../../src/commands/setup";
import type { CliCommand } from "../../src/commands/types";
import { UninstallCommand } from "../../src/commands/uninstall";
import { BunRuntimeAdapter, withRuntime } from "../../src/platform/platformRuntime";
import type { PlatformRuntime } from "../../src/platform/platformRuntime";

/** Environment variables a test runtime answers for itself, by name; `undefined` reads as unset. */
interface EnvironmentOverrides {
  readonly [name: string]: string | undefined;
}

const REPOSITORY = path.join(import.meta.dir, "..", "..");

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

function bytes(filePath: string): string {
  return fs.readFileSync(filePath).toString("hex");
}

function json(filePath: string): Record<string, unknown> {
  const parsed: Record<string, unknown> = JSON.parse(fs.readFileSync(filePath, "utf8"));
  return parsed;
}

/** A victim directory's every path with its bytes, so a test can prove it is untouched. */
function tree(root: string) {
  const entries: Record<string, string> = {};
  const walk = (directory: string): void => {
    for (const name of fs.readdirSync(directory).sort()) {
      const entry = path.join(directory, name);
      const stat = fs.lstatSync(entry);
      entries[path.relative(root, entry)] = stat.isDirectory()
        ? "directory"
        : fs.readFileSync(entry).toString("hex");
      if (stat.isDirectory()) {
        walk(entry);
      }
    }
  };
  walk(root);
  return entries;
}

/** `lines`, each ended by a newline, as a command prints them. */
const text = (lines: Array<string>) => lines.map((line) => `${line}\n`).join("");

const BY_HAND = (file: string) =>
  `Repair or remove ${file} by hand, then rerun 'agent-statusbar doctor'\n`;

/**
 * `agent-statusbar uninstall` reverses every install adapter's plan and removes the staged
 * binary, the staged plugin files and the default cache root, on a real temporary filesystem.
 *
 * Every runtime here is the real adapter with HOME, XDG_CACHE_HOME, XDG_CONFIG_HOME,
 * AGENT_STATUSBAR_CONFIG and AGENT_STATUSBAR_CACHE_DIR all inside the temporary directory: the machine's shell
 * may export XDG_CACHE_HOME and XDG_CONFIG_HOME pointing at the real home, and they win over HOME.
 */
describe("uninstall on a real filesystem", () => {
  let temporary: string;
  let home: string;
  let xdgCache: string;
  let xdgConfig: string;
  let build: string;

  let claudeSettings: string;
  let agySettings: string;
  let pluginDir: string;
  let staged: string;
  let cacheRoot: string;

  beforeEach(() => {
    temporary = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-uninstall-")),
    );
    xdgCache = path.join(temporary, "xdg-cache");
    xdgConfig = path.join(temporary, "xdg-config");
    build = path.join(temporary, "build", "agent-statusbar");
    fs.mkdirSync(path.dirname(build), { recursive: true });
    fs.writeFileSync(build, "#!/bin/sh\necho build\n", { mode: 0o755 });
    homeAt(path.join(temporary, "home"));
    cacheRoot = path.join(xdgCache, "agent-statusbar");
  });

  /** Make `directory` the home directory, and point every path derived from it there. */
  function homeAt(directory: string): void {
    home = directory;
    fs.mkdirSync(home, { recursive: true });
    claudeSettings = path.join(home, ".claude", "settings.json");
    agySettings = path.join(home, ".gemini", "antigravity-cli", "settings.json");
    pluginDir = path.join(home, ".gemini", "antigravity-cli", "plugins", "agent-statusbar");
    staged = path.join(home, ".local", "share", "agent-statusbar", "bin", "agent-statusbar");
  }

  afterEach(() => {
    fs.rmSync(temporary, { recursive: true, force: true });
  });

  /**
   * The `Removed:` lines for the agent-panel mod `setup claude` stages under Claude's config
   * directory, and the directories it leaves empty, in uninstall's order.
   */
  function modRemovedLines(configDir = path.join(home, ".claude")): Array<string> {
    const mod = path.join(configDir, "skills", "agent-statusbar");
    return [
      `Removed: ${path.join(mod, ".claude-plugin", "plugin.json")}`,
      `Removed: ${path.join(mod, "hooks", "hooks.json")}`,
      `Removed: ${path.join(mod, "hooks", "register.ts")}`,
      `Removed: ${path.join(mod, "hooks", "staged-binary.ts")}`,
      `Removed: ${path.join(mod, ".claude-plugin")}`,
      `Removed: ${path.join(mod, "hooks")}`,
      `Removed: ${mod}`,
    ];
  }

  /**
   * The real adapter, isolated inside {@link temporary}; `cacheOverride` sets AGENT_STATUSBAR_CACHE_DIR
   * and `claudeConfigDir` sets CLAUDE_CONFIG_DIR.
   */
  function rooted(
    options: { cacheOverride?: string; claudeConfigDir?: string; compiled?: boolean } = {},
  ): PlatformRuntime {
    const base = new BunRuntimeAdapter();
    const env: EnvironmentOverrides = {
      HOME: home,
      XDG_CACHE_HOME: xdgCache,
      XDG_CONFIG_HOME: xdgConfig,
      AGENT_STATUSBAR_CONFIG: path.join(xdgConfig, "agent-statusbar", "config.toml"),
      AGENT_STATUSBAR_CACHE_DIR: options.cacheOverride,
      CLAUDE_CONFIG_DIR: options.claudeConfigDir,
    };
    return withRuntime(base, {
      homedir: () => home,
      env: (name) => (Object.hasOwn(env, name) ? env[name] : base.env(name)),
      cwd: () => home,
      compiledExecutablePath: () => (options.compiled ? build : null),
    });
  }

  const uninstall = (runtime = rooted()) => run(new UninstallCommand(), [], runtime);

  /** Seed unrelated settings, the authored config and a cache, then run both setups compiled. */
  async function installBoth(): Promise<void> {
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
    fs.writeFileSync(claudeSettings, JSON.stringify({ model: "opus", theme: "dark" }, null, 2));
    fs.mkdirSync(path.dirname(agySettings), { recursive: true });
    fs.writeFileSync(agySettings, JSON.stringify({ model: "Gemini 3.5 Flash" }, null, 2));

    const config = path.join(xdgConfig, "agent-statusbar");
    fs.mkdirSync(path.join(config, "presets"), { recursive: true });
    fs.mkdirSync(path.join(config, "themes"), { recursive: true });
    fs.writeFileSync(path.join(config, "config.toml"), 'preset = "mine"\n');
    fs.writeFileSync(path.join(config, "presets", "mine.toml"), "# my preset\n");
    fs.writeFileSync(path.join(config, "themes", "mine.toml"), "# my theme\n");

    fs.mkdirSync(path.join(cacheRoot, "git-status"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(cacheRoot, "git-status", "entry.json"), "{}", { mode: 0o600 });

    const runtime = rooted({ compiled: true });
    for (const agent of ["claude", "antigravity"]) {
      const result = await run(new SetupCommand(), [agent], runtime);
      expect({ agent, code: result.code, err: result.err }).toEqual({ agent, code: 0, err: "" });
    }
    expect(fs.existsSync(staged)).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, "skills", "agent-statusbar", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(`${claudeSettings}.bak`)).toBe(true);
    expect(fs.existsSync(`${agySettings}.bak`)).toBe(true);
  }

  /** Every path under {@link temporary} with its kind, mode, mtime and bytes. */
  function snapshot() {
    const entries: Record<string, string> = {};
    const walk = (directory: string): void => {
      for (const name of fs.readdirSync(directory).sort()) {
        const entry = path.join(directory, name);
        const stat = fs.lstatSync(entry);
        if (stat.isSymbolicLink()) {
          entries[entry] = `link ${fs.readlinkSync(entry)}`;
        } else if (stat.isDirectory()) {
          entries[entry] = `directory ${stat.mode}`;
          walk(entry);
        } else {
          entries[entry] =
            `file ${stat.mode} ${stat.mtimeMs} ${fs.readFileSync(entry).toString("hex")}`;
        }
      }
    };
    walk(temporary);
    return entries;
  }

  test("removes both providers' entries, the binary, the plugin files and the cache root", async () => {
    await installBoth();
    const configDir = path.join(xdgConfig, "agent-statusbar");
    const before = snapshot();
    const configBefore = Object.fromEntries(
      Object.entries(before).filter(([entry]) => entry.startsWith(configDir)),
    );
    const claudeBak = bytes(`${claudeSettings}.bak`);
    const agyBak = bytes(`${agySettings}.bak`);

    const { code, out, err } = await uninstall();

    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(json(claudeSettings)).toEqual({ model: "opus", theme: "dark" });
    expect(json(agySettings)).toEqual({ model: "Gemini 3.5 Flash" });
    expect(fs.statSync(claudeSettings).mode & 0o777).toBe(0o600);
    expect(fs.statSync(agySettings).mode & 0o777).toBe(0o600);
    // Every backup byte-for-byte as it was, and no new one.
    expect(bytes(`${claudeSettings}.bak`)).toBe(claudeBak);
    expect(bytes(`${agySettings}.bak`)).toBe(agyBak);
    const backups = Object.keys(snapshot()).filter((entry) => entry.endsWith(".bak"));
    expect(backups.sort()).toEqual([`${agySettings}.bak`, `${claudeSettings}.bak`].sort());

    expect(fs.existsSync(staged)).toBe(false);
    expect(fs.existsSync(path.join(home, ".local", "share", "agent-statusbar"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".local", "share"))).toBe(true);
    expect(fs.existsSync(pluginDir)).toBe(false);
    expect(fs.existsSync(path.dirname(pluginDir))).toBe(true);
    expect(fs.existsSync(cacheRoot)).toBe(false);
    expect(fs.existsSync(xdgCache)).toBe(true);

    // The authored configuration, presets and themes are untouched.
    const configAfter = Object.fromEntries(
      Object.entries(snapshot()).filter(([entry]) => entry.startsWith(configDir)),
    );
    expect(configAfter).toEqual(configBefore);
    expect(Object.keys(configAfter).length).toBe(6);

    expect(out.split("\n").filter(Boolean)).toEqual([
      `Removed: statusLine from ${agySettings}`,
      `Removed: ${path.join(pluginDir, "plugin.json")}`,
      `Removed: ${path.join(pluginDir, "skills", "agent-statusbar", "SKILL.md")}`,
      `Removed: ${path.join(pluginDir, "skills", "agent-statusbar")}`,
      `Removed: ${path.join(pluginDir, "skills")}`,
      `Removed: ${pluginDir}`,
      `Removed: statusLine from ${claudeSettings}`,
      ...modRemovedLines(),
      `Removed: ${staged}`,
      `Removed: ${path.dirname(staged)}`,
      `Removed: ${path.dirname(path.dirname(staged))}`,
      `Removed: ${cacheRoot}`,
    ]);
  });

  test("a second uninstall changes no file and exits 0", async () => {
    await installBoth();
    expect((await uninstall()).code).toBe(0);
    const before = snapshot();

    const { code, out, err } = await uninstall();

    expect({ code, out, err }).toEqual({
      code: 0,
      out: "agent-statusbar is not installed; nothing to remove\n",
      err: "",
    });
    expect(snapshot()).toEqual(before);
  });

  test("another tool's status lines are left byte-for-byte, its main lines named as preserved", async () => {
    const foreignAgy = { type: "command", command: "other-hud agy", enabled: true, padding: 2 };
    fs.mkdirSync(path.dirname(agySettings), { recursive: true });
    fs.writeFileSync(agySettings, JSON.stringify({ statusLine: foreignAgy }, null, 2));
    await run(new SetupCommand(), ["claude"], rooted({ compiled: true }));
    await run(new SetupCommand(), ["antigravity"], rooted({ compiled: true }));
    const foreignSub = { type: "command", command: "other-hud subagents", padding: 1 };
    const claude = json(claudeSettings);
    fs.writeFileSync(claudeSettings, JSON.stringify({ ...claude, subagentStatusLine: foreignSub }));
    const agyBefore = bytes(agySettings);
    const agyBackups = fs.readdirSync(path.dirname(agySettings)).filter((n) => n.endsWith(".bak"));

    const { code, out, err } = await uninstall();

    expect({ code, err }).toEqual({ code: 0, err: "" });
    // Nothing of agent-statusbar's was in Antigravity's file, so it was not rewritten at all.
    expect(bytes(agySettings)).toBe(agyBefore);
    expect(JSON.stringify(json(claudeSettings).subagentStatusLine)).toBe(
      JSON.stringify(foreignSub),
    );
    expect(json(claudeSettings)).not.toHaveProperty("statusLine");
    expect(out).toContain(`Removed: statusLine from ${claudeSettings}\n`);
    expect(out).toContain(`Preserved: statusLine in ${agySettings} (another tool's command)\n`);
    // agent-statusbar does not write `subagentStatusLine`, so another tool's is not named at all.
    expect(out).not.toContain("subagentStatusLine");
    expect(fs.readdirSync(path.dirname(agySettings)).filter((n) => n.endsWith(".bak"))).toEqual(
      agyBackups,
    );

    // A second run still names them, still removes nothing, and still exits 0.
    const again = await uninstall();
    expect(again.code).toBe(0);
    expect(again.out).toContain(`Preserved: statusLine in ${agySettings}`);
    expect(again.out).toContain("agent-statusbar is not installed; nothing to remove\n");
  });

  test("Claude's status lines alone, with no binary, plugin or cache root, are named and are not called not installed", async () => {
    const setup = await run(new SetupCommand(), ["claude"], rooted({ compiled: true }));
    expect({ code: setup.code, err: setup.err }).toEqual({ code: 0, err: "" });
    fs.rmSync(path.dirname(path.dirname(staged)), { recursive: true });
    expect(fs.existsSync(cacheRoot)).toBe(false);
    expect(fs.existsSync(pluginDir)).toBe(false);

    const { code, out, err } = await uninstall();

    expect({ code, out, err }).toEqual({
      code: 0,
      out: `Removed: statusLine from ${claudeSettings}\n` + text(modRemovedLines()),
      err: "",
    });
  });

  test("an invalid Claude settings file is left untouched, everything else goes, and it exits 1", async () => {
    await installBoth();
    fs.writeFileSync(claudeSettings, "{ not json");
    const before = bytes(claudeSettings);

    const { code, out, err } = await uninstall();

    expect(code).toBe(1);
    expect(bytes(claudeSettings)).toBe(before);
    expect(err).toContain(`(${claudeSettings})`);
    expect(err).toContain(`Repair or remove ${claudeSettings} by hand`);
    expect(json(agySettings)).toEqual({ model: "Gemini 3.5 Flash" });
    expect(fs.existsSync(staged)).toBe(false);
    expect(fs.existsSync(pluginDir)).toBe(false);
    expect(fs.existsSync(cacheRoot)).toBe(false);
    expect(out).not.toContain("not installed");
  });

  test("an AGENT_STATUSBAR_CACHE_DIR override is left in place and named; the default root still goes", async () => {
    await installBoth();
    const override = path.join(temporary, "override-cache");
    fs.mkdirSync(path.join(override, "git-status"), { recursive: true });
    fs.writeFileSync(path.join(override, "git-status", "entry.json"), "{}");
    fs.writeFileSync(path.join(override, "notes.md"), "mine");

    const { code, out } = await uninstall(rooted({ cacheOverride: override }));

    expect(code).toBe(0);
    expect(out).toContain(`Left in place: ${override} (AGENT_STATUSBAR_CACHE_DIR)\n`);
    expect(fs.readFileSync(path.join(override, "notes.md"), "utf8")).toBe("mine");
    expect(fs.existsSync(path.join(override, "git-status", "entry.json"))).toBe(true);
    expect(fs.existsSync(cacheRoot)).toBe(false);
  });

  /** Seed the default cache root with one reading file, and return that file. */
  function seedCacheRoot(): string {
    const entry = path.join(cacheRoot, "git-status", "entry.json");
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, "{}");
    return entry;
  }

  const HELD = "(holds or is held by AGENT_STATUSBAR_CACHE_DIR)";

  test("an override nested inside the default root keeps both, and names both", async () => {
    const entry = seedCacheRoot();
    const override = path.join(cacheRoot, "custom");
    fs.mkdirSync(override, { recursive: true });
    fs.writeFileSync(path.join(override, "mine.txt"), "mine");

    const { code, out } = await uninstall(rooted({ cacheOverride: override }));

    expect(fs.readFileSync(path.join(override, "mine.txt"), "utf8")).toBe("mine");
    expect(fs.existsSync(entry)).toBe(true);
    expect(code).toBe(0);
    expect(out).toContain(`Left in place: ${override} (AGENT_STATUSBAR_CACHE_DIR)\n`);
    expect(out).toContain(`Left in place: ${cacheRoot} ${HELD}\n`);
    expect(out).not.toContain(`Removed: ${cacheRoot}`);
  });

  /**
   * Point XDG_CACHE_HOME at a link to a real directory, so the default root is reached through a
   * symlinked ancestor on every platform (on Linux the temporary directory is not itself a link).
   */
  function linkXdgCache(): void {
    const real = path.join(temporary, "real-cache");
    fs.mkdirSync(real, { recursive: true });
    xdgCache = path.join(temporary, "linked-cache");
    fs.symlinkSync(real, xdgCache);
    cacheRoot = path.join(xdgCache, "agent-statusbar");
  }

  test("an override inside a linked default root that does not exist yet keeps the root", async () => {
    linkXdgCache();
    const entry = seedCacheRoot();
    const override = path.join(cacheRoot, "newdir");

    const { code, out } = await uninstall(rooted({ cacheOverride: override }));

    expect(fs.existsSync(entry)).toBe(true);
    expect(code).toBe(0);
    expect(out).toContain(`Left in place: ${override} (AGENT_STATUSBAR_CACHE_DIR)\n`);
    expect(out).toContain(`Left in place: ${cacheRoot} ${HELD}\n`);
    expect(out).not.toContain(`Removed: ${cacheRoot}`);
  });

  test("a missing override outside a linked default root still lets the root go", async () => {
    linkXdgCache();
    seedCacheRoot();
    const override = path.join(xdgCache, "other", "new");

    const { code, out } = await uninstall(rooted({ cacheOverride: override }));

    expect(code).toBe(0);
    expect(out).toContain(`Left in place: ${override} (AGENT_STATUSBAR_CACHE_DIR)\n`);
    expect(out).toContain(`Removed: ${cacheRoot}\n`);
    expect(fs.existsSync(cacheRoot)).toBe(false);
  });

  const UNKNOWABLE = "(cannot tell where AGENT_STATUSBAR_CACHE_DIR lies)";

  test.skipIf(process.getuid?.() === 0)(
    "an override through an unreadable ancestor keeps the root (skipped as root: root bypasses directory permissions)",
    async () => {
      seedCacheRoot();
      fs.mkdirSync(path.join(cacheRoot, "x"), { recursive: true });
      fs.writeFileSync(path.join(cacheRoot, "x", "mine.txt"), "mine");
      const noexec = path.join(temporary, "noexec");
      fs.mkdirSync(noexec);
      fs.symlinkSync(cacheRoot, path.join(noexec, "lnk"));
      const override = path.join(noexec, "lnk", "x");
      const before = tree(cacheRoot);

      let result: { code: number; out: string };
      fs.chmodSync(noexec, 0o600);
      try {
        result = await uninstall(rooted({ cacheOverride: override }));
      } finally {
        fs.chmodSync(noexec, 0o700);
      }

      expect(tree(cacheRoot)).toEqual(before);
      expect(Object.keys(before)).toHaveLength(4);
      expect(result.code).toBe(0);
      expect(result.out).toContain(`Left in place: ${override} (AGENT_STATUSBAR_CACHE_DIR)\n`);
      expect(result.out).toContain(`Left in place: ${cacheRoot} ${UNKNOWABLE}\n`);
      expect(result.out).not.toContain(`Removed: ${cacheRoot}`);
    },
  );

  test.skipIf(process.getuid?.() === 0)(
    "an override that is a link through an unreadable ancestor keeps the root (skipped as root: root bypasses directory permissions)",
    async () => {
      seedCacheRoot();
      fs.mkdirSync(path.join(cacheRoot, "x"), { recursive: true });
      fs.writeFileSync(path.join(cacheRoot, "x", "mine.txt"), "mine");
      const noexec = path.join(temporary, "noexec");
      fs.mkdirSync(noexec);
      fs.symlinkSync(cacheRoot, path.join(noexec, "lnk"));
      const override = path.join(temporary, "l2");
      fs.symlinkSync(path.join(noexec, "lnk", "x"), override);
      const before = tree(cacheRoot);

      let result: { code: number; out: string };
      fs.chmodSync(noexec, 0o600);
      try {
        result = await uninstall(rooted({ cacheOverride: override }));
      } finally {
        fs.chmodSync(noexec, 0o700);
      }

      expect(tree(cacheRoot)).toEqual(before);
      expect(Object.keys(before)).toHaveLength(4);
      expect(result.code).toBe(0);
      expect(result.out).toContain(`Left in place: ${override} (AGENT_STATUSBAR_CACHE_DIR)\n`);
      expect(result.out).toContain(`Left in place: ${cacheRoot} ${UNKNOWABLE}\n`);
      expect(result.out).not.toContain(`Removed: ${cacheRoot}`);
    },
  );

  test("a plugin directory that is a link is not entered: its target is untouched, the link named", async () => {
    const victim = path.join(temporary, "plugin-victim");
    fs.mkdirSync(path.join(victim, "skills", "agent-statusbar"), { recursive: true });
    fs.writeFileSync(path.join(victim, "plugin.json"), '{"name":"someone else"}');
    fs.writeFileSync(path.join(victim, "skills", "agent-statusbar", "SKILL.md"), "# theirs\n");
    fs.mkdirSync(path.dirname(pluginDir), { recursive: true });
    fs.symlinkSync(victim, pluginDir);
    const before = tree(victim);

    const { code, out } = await uninstall();

    expect(tree(victim)).toEqual(before);
    expect(Object.keys(before)).toHaveLength(4);
    expect(fs.lstatSync(pluginDir).isSymbolicLink()).toBe(true);
    expect(code).toBe(0);
    expect(out).toContain(`Left in place: ${pluginDir} (symbolic link)\n`);
  });

  test("a staged-binary directory that is a link is not entered: its target is untouched, the link named", async () => {
    const shareDir = path.dirname(path.dirname(staged));
    const victim = path.join(temporary, "share-victim");
    fs.mkdirSync(path.join(victim, "bin"), { recursive: true });
    fs.writeFileSync(path.join(victim, "bin", "agent-statusbar"), "#!/bin/sh\necho theirs\n", {
      mode: 0o755,
    });
    fs.mkdirSync(path.dirname(shareDir), { recursive: true });
    fs.symlinkSync(victim, shareDir);
    const before = tree(victim);

    const { code, out } = await uninstall();

    expect(tree(victim)).toEqual(before);
    expect(Object.keys(before)).toHaveLength(2);
    expect(fs.lstatSync(shareDir).isSymbolicLink()).toBe(true);
    expect(code).toBe(0);
    expect(out).toContain(`Left in place: ${shareDir} (symbolic link)\n`);
  });

  test("a link inside the cache root is removed as a link, and its target survives", async () => {
    const victim = path.join(temporary, "victim");
    fs.mkdirSync(path.join(victim, "sub"), { recursive: true });
    fs.writeFileSync(path.join(victim, "important.txt"), "do not delete");
    fs.writeFileSync(path.join(victim, "sub", "nested.txt"), "nor this");
    fs.mkdirSync(path.join(cacheRoot, "git-status"), { recursive: true });
    fs.symlinkSync(victim, path.join(cacheRoot, "linked-dir"));
    fs.symlinkSync(path.join(victim, "important.txt"), path.join(cacheRoot, "git-status", "f"));

    const { code, out } = await uninstall();

    // The targets first: a walk that followed a link would empty them before failing to remove it.
    expect(fs.existsSync(path.join(victim, "important.txt"))).toBe(true);
    expect(fs.readFileSync(path.join(victim, "important.txt"), "utf8")).toBe("do not delete");
    expect(fs.readFileSync(path.join(victim, "sub", "nested.txt"), "utf8")).toBe("nor this");
    expect(code).toBe(0);
    expect(out).toContain(`Removed: ${cacheRoot}\n`);
    expect(fs.existsSync(cacheRoot)).toBe(false);
  });

  test("a cache root that is all there is to remove is named, and is not called not installed", async () => {
    seedCacheRoot();

    const { code, out, err } = await uninstall();

    expect({ code, out, err }).toEqual({ code: 0, out: `Removed: ${cacheRoot}\n`, err: "" });
    expect(fs.existsSync(cacheRoot)).toBe(false);
  });

  test.skipIf(process.getuid?.() === 0)(
    "a cache root that cannot be fully removed is named on stderr, and exits 1 (skipped as root: root bypasses directory permissions)",
    async () => {
      const entry = seedCacheRoot();
      const locked = path.dirname(entry);

      let result: { code: number; out: string; err: string };
      fs.chmodSync(locked, 0o500);
      try {
        result = await uninstall();
      } finally {
        fs.chmodSync(locked, 0o700);
      }

      expect(fs.existsSync(entry)).toBe(true);
      expect(result).toEqual({
        code: 1,
        out: "",
        err: `Failed to remove: ${cacheRoot} (some entries could not be removed)\n`,
      });
    },
  );

  /**
   * The cache paths uninstall prints come from the environment (XDG_CACHE_HOME, AGENT_STATUSBAR_CACHE_DIR),
   * and any of them may hold ESC or BEL. Each `reportCacheRoot` line prints the path as visible
   * `\u001b` text, never as a live sequence, while the removal still acts on the real path.
   * Only the cache paths hold the bytes here, so any raw ESC or BEL on either stream is one of them.
   */
  const NAMED_PARENT = "xdg\x1b]0;t\x07-cache";
  const ESCAPED_PARENT = "xdg\\u001b]0;t\\u0007-cache";
  const RAW_CONTROL = /[\x1b\x07]/;

  test("a default cache root under a parent holding ESC and BEL is removed by its real path, and named escaped", async () => {
    xdgCache = path.join(temporary, NAMED_PARENT);
    cacheRoot = path.join(xdgCache, "agent-statusbar");
    seedCacheRoot();

    const { code, out, err } = await uninstall();

    expect({ code, out, err }).toEqual({
      code: 0,
      out: `Removed: ${temporary}/${ESCAPED_PARENT}/agent-statusbar\n`,
      err: "",
    });
    expect(out + err).not.toMatch(RAW_CONTROL);
    expect(fs.existsSync(cacheRoot)).toBe(false);
    expect(fs.existsSync(xdgCache)).toBe(true);
  });

  test("an override holding ESC and BEL that contains the default root is left in place, both named escaped", async () => {
    xdgCache = path.join(temporary, NAMED_PARENT);
    cacheRoot = path.join(xdgCache, "agent-statusbar");
    const entry = seedCacheRoot();
    fs.writeFileSync(path.join(xdgCache, "other-tool.db"), "other");

    const { code, out, err } = await uninstall(rooted({ cacheOverride: xdgCache }));

    expect({ code, out, err }).toEqual({
      code: 0,
      out:
        `Left in place: ${temporary}/${ESCAPED_PARENT} (AGENT_STATUSBAR_CACHE_DIR)\n` +
        `Left in place: ${temporary}/${ESCAPED_PARENT}/agent-statusbar ${HELD}\n` +
        "agent-statusbar is not installed; nothing to remove\n",
      err: "",
    });
    expect(out + err).not.toMatch(RAW_CONTROL);
    expect(fs.readFileSync(entry, "utf8")).toBe("{}");
    expect(fs.readFileSync(path.join(xdgCache, "other-tool.db"), "utf8")).toBe("other");
  });

  test.skipIf(process.getuid?.() === 0)(
    "a default cache root under a parent holding ESC and BEL that cannot be fully removed is named escaped on stderr (skipped as root: root bypasses directory permissions)",
    async () => {
      xdgCache = path.join(temporary, NAMED_PARENT);
      cacheRoot = path.join(xdgCache, "agent-statusbar");
      const entry = seedCacheRoot();
      const locked = path.dirname(entry);

      let result: { code: number; out: string; err: string };
      fs.chmodSync(locked, 0o500);
      try {
        result = await uninstall();
      } finally {
        fs.chmodSync(locked, 0o700);
      }

      expect(result).toEqual({
        code: 1,
        out: "",
        err: `Failed to remove: ${temporary}/${ESCAPED_PARENT}/agent-statusbar (some entries could not be removed)\n`,
      });
      expect(result.out + result.err).not.toMatch(RAW_CONTROL);
      expect(fs.existsSync(entry)).toBe(true);
    },
  );

  test("a default cache root that is itself a link is left standing, and named", async () => {
    const elsewhere = path.join(temporary, "elsewhere");
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.writeFileSync(path.join(elsewhere, "keep.txt"), "keep");
    fs.mkdirSync(xdgCache, { recursive: true });
    fs.symlinkSync(elsewhere, cacheRoot);

    const { code, out } = await uninstall();

    expect(code).toBe(0);
    expect(out).toContain(`Left in place: ${cacheRoot} (symbolic link)\n`);
    expect(fs.lstatSync(cacheRoot).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(elsewhere, "keep.txt"), "utf8")).toBe("keep");
  });

  test("a plugin directory still holding other files is left in place, and named", async () => {
    await installBoth();
    fs.mkdirSync(path.join(pluginDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, "dist", "agent-statusbar"), "old install script");

    const { code, out } = await uninstall();

    expect(code).toBe(0);
    expect(fs.existsSync(path.join(pluginDir, "plugin.json"))).toBe(false);
    expect(fs.existsSync(path.join(pluginDir, "skills"))).toBe(false);
    expect(fs.readFileSync(path.join(pluginDir, "dist", "agent-statusbar"), "utf8")).toBe(
      "old install script",
    );
    expect(out).toContain(`Left in place: ${pluginDir} (not empty)\n`);
  });

  test("a staged binary that is a link is unlinked, and what it points at survives", async () => {
    fs.mkdirSync(path.dirname(staged), { recursive: true });
    fs.symlinkSync(build, staged);

    const { code } = await uninstall();

    expect(code).toBe(0);
    expect(fs.existsSync(path.dirname(path.dirname(staged)))).toBe(false);
    expect(fs.readFileSync(build, "utf8")).toBe("#!/bin/sh\necho build\n");
  });

  /** The `Removed:` lines for every staged plugin file and its directories, in uninstall's order. */
  function pluginRemovedLines(): Array<string> {
    return [
      `Removed: ${path.join(pluginDir, "plugin.json")}`,
      `Removed: ${path.join(pluginDir, "skills", "agent-statusbar", "SKILL.md")}`,
      `Removed: ${path.join(pluginDir, "skills", "agent-statusbar")}`,
      `Removed: ${path.join(pluginDir, "skills")}`,
      `Removed: ${pluginDir}`,
    ];
  }

  /** The `Removed:` lines for the staged binary and the directories it leaves empty. */
  function binaryRemovedLines(): Array<string> {
    return [
      `Removed: ${staged}`,
      `Removed: ${path.dirname(staged)}`,
      `Removed: ${path.dirname(path.dirname(staged))}`,
    ];
  }

  test("a Claude settings path that is a directory is refused and left, everything else goes, and it exits 1", async () => {
    await installBoth();
    fs.rmSync(claudeSettings);
    fs.mkdirSync(claudeSettings);

    const { code, out, err } = await uninstall();

    expect(fs.statSync(claudeSettings).isDirectory()).toBe(true);
    expect(fs.readdirSync(claudeSettings)).toEqual([]);
    expect({ code, out, err }).toEqual({
      code: 1,
      out: text([
        `Removed: statusLine from ${agySettings}`,
        ...pluginRemovedLines(),
        ...modRemovedLines(),
        ...binaryRemovedLines(),
        `Removed: ${cacheRoot}`,
      ]),
      err:
        `Refused: EISDIR: illegal operation on a directory, read (${claudeSettings})\n` +
        BY_HAND(claudeSettings),
    });
  });

  test.skipIf(process.getuid?.() === 0)(
    "a Claude settings file it cannot read is refused and left byte-for-byte, everything else goes, and it exits 1 (skipped as root: root bypasses file permissions)",
    async () => {
      await installBoth();
      const before = bytes(claudeSettings);

      let result: { code: number; out: string; err: string };
      fs.chmodSync(claudeSettings, 0o000);
      try {
        result = await uninstall();
      } finally {
        fs.chmodSync(claudeSettings, 0o600);
      }

      expect(bytes(claudeSettings)).toBe(before);
      expect(result).toEqual({
        code: 1,
        out: text([
          `Removed: statusLine from ${agySettings}`,
          ...pluginRemovedLines(),
          ...modRemovedLines(),
          ...binaryRemovedLines(),
          `Removed: ${cacheRoot}`,
        ]),
        err:
          `Refused: EACCES: permission denied, open '${claudeSettings}' (${claudeSettings})\n` +
          BY_HAND(claudeSettings),
      });
    },
  );

  test("a staged bin directory whose binary is already gone is removed with its parent, and it exits 0", async () => {
    await installBoth();
    fs.rmSync(staged);

    const { code, out, err } = await uninstall();

    expect(fs.existsSync(path.dirname(path.dirname(staged)))).toBe(false);
    expect({ code, out, err }).toEqual({
      code: 0,
      out: text([
        `Removed: statusLine from ${agySettings}`,
        ...pluginRemovedLines(),
        `Removed: statusLine from ${claudeSettings}`,
        ...modRemovedLines(),
        `Removed: ${path.dirname(staged)}`,
        `Removed: ${path.dirname(path.dirname(staged))}`,
        `Removed: ${cacheRoot}`,
      ]),
      err: "",
    });
  });

  test("a plugin directory missing one staged skill file loses the rest and its empty directories, and it exits 0", async () => {
    await installBoth();
    fs.rmSync(path.join(pluginDir, "skills", "agent-statusbar", "SKILL.md"));

    const { code, out, err } = await uninstall();

    expect(fs.existsSync(pluginDir)).toBe(false);
    expect(fs.existsSync(path.dirname(pluginDir))).toBe(true);
    expect({ code, out, err }).toEqual({
      code: 0,
      out: text([
        `Removed: statusLine from ${agySettings}`,
        ...pluginRemovedLines().filter((line) => !line.endsWith("SKILL.md")),
        `Removed: statusLine from ${claudeSettings}`,
        ...modRemovedLines(),
        ...binaryRemovedLines(),
        `Removed: ${cacheRoot}`,
      ]),
      err: "",
    });
  });

  /** `setup claude` from the compiled build, so only Claude's entries and the binary are installed. */
  async function installClaude(): Promise<void> {
    const setup = await run(new SetupCommand(), ["claude"], rooted({ compiled: true }));
    expect({ code: setup.code, err: setup.err }).toEqual({ code: 0, err: "" });
  }

  const CLAUDE_REMOVED = () => [`Removed: statusLine from ${claudeSettings}`, ...modRemovedLines()];

  test.skipIf(process.getuid?.() === 0)(
    "a staged binary in a bin directory it cannot write is named on stderr, kept, and it exits 1 (skipped as root: root bypasses directory permissions)",
    async () => {
      await installClaude();
      const bin = path.dirname(staged);

      let result: { code: number; out: string; err: string };
      fs.chmodSync(bin, 0o555);
      try {
        result = await uninstall();
      } finally {
        fs.chmodSync(bin, 0o755);
      }

      expect(fs.existsSync(staged)).toBe(true);
      expect(result).toEqual({
        code: 1,
        out: text([...CLAUDE_REMOVED(), `Left in place: ${path.dirname(bin)} (not empty)`]),
        err: `Failed to remove: ${staged}\n`,
      });
    },
  );

  test("a directory at the staged-binary path is not removed, its parent is left as not empty, and it exits 0", async () => {
    await installClaude();
    fs.rmSync(staged);
    fs.mkdirSync(staged);

    const { code, out, err } = await uninstall();

    expect(fs.statSync(staged).isDirectory()).toBe(true);
    expect({ code, out, err }).toEqual({
      code: 0,
      out: text([
        ...CLAUDE_REMOVED(),
        `Left in place: ${path.dirname(path.dirname(staged))} (not empty)`,
      ]),
      err: "",
    });
  });

  test("a regular file where the staged-binary directory belongs is left as not a directory, and it exits 0", async () => {
    await installClaude();
    const shareDir = path.dirname(path.dirname(staged));
    fs.rmSync(shareDir, { recursive: true });
    fs.writeFileSync(shareDir, "not a directory");

    const { code, out, err } = await uninstall();

    expect(fs.readFileSync(shareDir, "utf8")).toBe("not a directory");
    expect({ code, out, err }).toEqual({
      code: 0,
      out: text([...CLAUDE_REMOVED(), `Left in place: ${shareDir} (not a directory)`]),
      err: "",
    });
  });

  /**
   * The settings, plugin and staged-binary paths uninstall prints derive from CLAUDE_CONFIG_DIR and
   * the home directory, and a refusal's error can quote the settings file; any of them may hold ESC
   * or BEL. Each prints as visible `\u001b` text, never as a live sequence, while the removals
   * still act on the real paths. Only those paths and that file hold the bytes here.
   */
  const NAMED = "dir\x1b]0;t\x07";
  const ESCAPED = "dir\\u001b]0;t\\u0007";
  /** `line` as uninstall prints it: every {@link NAMED} spelled {@link ESCAPED}. */
  const shown = (line: string) => line.replaceAll(NAMED, ESCAPED);
  const FOREIGN_SUB = { type: "command", command: "other-hud subagents", padding: 1 };

  test("a CLAUDE_CONFIG_DIR holding ESC and BEL is named escaped in the Removed lines", async () => {
    const claudeConfigDir = path.join(temporary, NAMED);
    const settings = path.join(claudeConfigDir, "settings.json");
    const setup = await run(
      new SetupCommand(),
      ["claude"],
      rooted({ claudeConfigDir, compiled: true }),
    );
    expect({ code: setup.code, err: setup.err }).toEqual({ code: 0, err: "" });
    fs.writeFileSync(
      settings,
      JSON.stringify({ ...json(settings), subagentStatusLine: FOREIGN_SUB }),
    );

    const { code, out, err } = await uninstall(rooted({ claudeConfigDir }));

    const where = `${temporary}/${ESCAPED}/settings.json`;
    expect({ code, out, err }).toEqual({
      code: 0,
      out: text([
        `Removed: statusLine from ${where}`,
        ...modRemovedLines(claudeConfigDir).map(shown),
        ...binaryRemovedLines(),
      ]),
      err: "",
    });
    expect(out + err).not.toMatch(RAW_CONTROL);
    expect(json(settings)).not.toHaveProperty("statusLine");
    expect(JSON.stringify(json(settings).subagentStatusLine)).toBe(JSON.stringify(FOREIGN_SUB));
    expect(fs.existsSync(path.join(temporary, ESCAPED))).toBe(false);
  });

  test("a refused settings file under a CLAUDE_CONFIG_DIR holding ESC and BEL prints its error, path and remedy escaped", async () => {
    const claudeConfigDir = path.join(temporary, NAMED);
    const settings = path.join(claudeConfigDir, "settings.json");
    fs.mkdirSync(claudeConfigDir, { recursive: true });
    fs.writeFileSync(settings, "{ \x1b]0;t\x07 }");
    const before = bytes(settings);

    const { code, out, err } = await uninstall(rooted({ claudeConfigDir }));

    const where = `${temporary}/${ESCAPED}/settings.json`;
    expect({ code, out, err }).toEqual({
      code: 1,
      out: "",
      err:
        `Refused: Refusing to overwrite invalid settings: JSON Parse error: Unrecognized token '\\u001b' (${where})\n` +
        BY_HAND(where),
    });
    expect(out + err).not.toMatch(RAW_CONTROL);
    expect(bytes(settings)).toBe(before);
  });

  test("plugin and staged-binary paths under a home holding ESC and BEL are removed by their real paths, and named escaped", async () => {
    homeAt(path.join(temporary, NAMED, "home"));
    await installBoth();
    fs.writeFileSync(path.join(pluginDir, "notes.md"), "mine");

    const { code, out, err } = await uninstall();

    expect({ code, out, err }).toEqual({
      code: 0,
      out: text(
        [
          `Removed: statusLine from ${agySettings}`,
          ...pluginRemovedLines().filter((line) => line !== `Removed: ${pluginDir}`),
          `Left in place: ${pluginDir} (not empty)`,
          `Removed: statusLine from ${claudeSettings}`,
          ...modRemovedLines(),
          ...binaryRemovedLines(),
          `Removed: ${cacheRoot}`,
        ].map(shown),
      ),
      err: "",
    });
    expect(out + err).not.toMatch(RAW_CONTROL);
    expect(fs.existsSync(staged)).toBe(false);
    expect(fs.existsSync(path.join(home, ".local", "share", "agent-statusbar"))).toBe(false);
    expect(fs.existsSync(path.join(pluginDir, "plugin.json"))).toBe(false);
    expect(fs.readFileSync(path.join(pluginDir, "notes.md"), "utf8")).toBe("mine");
    expect(fs.existsSync(path.join(temporary, ESCAPED))).toBe(false);
  });

  test.skipIf(process.getuid?.() === 0)(
    "a staged binary under a home holding ESC and BEL that cannot be removed is named escaped on stderr (skipped as root: root bypasses directory permissions)",
    async () => {
      homeAt(path.join(temporary, NAMED, "home"));
      await installClaude();
      const bin = path.dirname(staged);

      let result: { code: number; out: string; err: string };
      fs.chmodSync(bin, 0o555);
      try {
        result = await uninstall();
      } finally {
        fs.chmodSync(bin, 0o755);
      }

      expect(fs.existsSync(staged)).toBe(true);
      expect(result).toEqual({
        code: 1,
        out: text(
          [...CLAUDE_REMOVED(), `Left in place: ${path.dirname(bin)} (not empty)`].map(shown),
        ),
        err: `Failed to remove: ${shown(staged)}\n`,
      });
      expect(result.out + result.err).not.toMatch(RAW_CONTROL);
    },
  );

  test("uninstall takes no arguments, and refuses one without removing anything", async () => {
    await installBoth();
    const before = snapshot();

    const { code, err } = await run(new UninstallCommand(), ["claude"], rooted());

    expect(code).toBe(1);
    expect(err).toContain("error: unknown uninstall argument 'claude'");
    expect(err).toContain("usage: agent-statusbar uninstall\n");
    expect(snapshot()).toEqual(before);
  });

  test("uninstall names a refused argument's control code points as visible escapes", async () => {
    await installBoth();
    const before = snapshot();

    const result = await run(new UninstallCommand(), ["x\x1b]0;PWNED\x07"], rooted());

    expect(result).toEqual({
      code: 1,
      out: "",
      err:
        "error: unknown uninstall argument 'x\\u001b]0;PWNED\\u0007'; uninstall takes no arguments and removes agent-statusbar for every agent\n" +
        "usage: agent-statusbar uninstall\n",
    });
    expect(snapshot()).toEqual(before);
  });

  test("after uninstall, doctor reports both providers as needing setup and nothing as installed", async () => {
    await installBoth();
    expect((await uninstall()).code).toBe(0);

    const { out } = await run(new DoctorCommand(), [], rooted());

    expect(out).toMatch(
      new RegExp(`\\[WARN\\]\\S*\\s+Antigravity CLI Settings: setup would write statusLine`),
    );
    expect(out).toMatch(new RegExp(`\\[WARN\\]\\S*\\s+Claude Code Status Lines: main=missing`));
    expect(out).toMatch(new RegExp(`\\[WARN\\]\\S*\\s+Claude Code Agent-Panel Mod: Not staged`));
    expect(out).not.toContain("Staged agent-statusbar Binary");
    expect(out).not.toContain("main=agent-statusbar");
  });

  test("bun src/main.ts uninstall performs the same removals as the compiled binary", async () => {
    await installBoth();
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (value === undefined) {
        continue;
      }
      if (name !== "AGENT_STATUSBAR_CACHE_DIR" && name !== "CLAUDE_CONFIG_DIR") {
        env[name] = value;
      }
    }
    Object.assign(env, {
      HOME: home,
      XDG_CACHE_HOME: xdgCache,
      XDG_CONFIG_HOME: xdgConfig,
      AGENT_STATUSBAR_CONFIG: path.join(xdgConfig, "agent-statusbar", "config.toml"),
    });

    const child = spawnSync(
      process.execPath,
      [path.join(REPOSITORY, "src", "main.ts"), "uninstall"],
      {
        cwd: home,
        env,
        encoding: "utf8",
      },
    );

    expect({ status: child.status, stderr: child.stderr }).toEqual({ status: 0, stderr: "" });
    expect(child.stdout).toContain(`Removed: ${staged}\n`);
    expect(json(claudeSettings)).toEqual({ model: "opus", theme: "dark" });
    expect(json(agySettings)).toEqual({ model: "Gemini 3.5 Flash" });
    expect(fs.existsSync(staged)).toBe(false);
    expect(fs.existsSync(pluginDir)).toBe(false);
    expect(fs.existsSync(cacheRoot)).toBe(false);
  });

  test("a settings file written after uninstall reads it is refused with no remedy, and exits 1", async () => {
    await installBoth();
    const theirs = '{ "model": "written by another tool" }\n';
    const base = rooted();
    // Another tool writes Antigravity's settings once, right after uninstall reads them.
    let fired = false;
    const runtime = withRuntime(base, {
      readFileRangeBytes: (filePath, start, length) => {
        const read = base.readFileRangeBytes(filePath, start, length);
        if (!fired && filePath === agySettings) {
          fired = true;
          fs.writeFileSync(agySettings, theirs);
        }
        return read;
      },
    });

    const { code, out, err } = await uninstall(runtime);

    expect(fired).toBe(true);
    expect(code).toBe(1);
    expect(err).toBe(
      `Refused: ${agySettings} changed after agent-statusbar read it, so agent-statusbar left it as it is; run the command again (${agySettings})\n`,
    );
    expect(fs.readFileSync(agySettings, "utf8")).toBe(theirs);
    expect(out).toContain(`Removed: statusLine from ${claudeSettings}\n`);
    expect(json(claudeSettings)).toEqual({ model: "opus", theme: "dark" });
  });
});

describe("uninstall with no home directory", () => {
  test("on the real filesystem, no home refuses both providers and touches nothing, with XDG_CACHE_HOME unset", async () => {
    // A fresh empty cwd, so an empty home can never resolve a path against the repository or the test process's directory.
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-uninstall-cwd-"));
    const base = new BunRuntimeAdapter();
    const env: EnvironmentOverrides = {
      HOME: "",
      XDG_CACHE_HOME: undefined,
      AGENT_STATUSBAR_CACHE_DIR: undefined,
      CLAUDE_CONFIG_DIR: undefined,
    };
    const runtime = withRuntime(base, {
      homedir: () => "",
      env: (name) => (Object.hasOwn(env, name) ? env[name] : base.env(name)),
      cwd: () => cwd,
      compiledExecutablePath: () => null,
    });
    let out = "";
    let err = "";
    try {
      const code = await new UninstallCommand().execute({
        args: [],
        runtime,
        stdout: (chunk) => (out += chunk),
        stderr: (chunk) => (err += chunk),
      });

      expect({ code, out, err }).toEqual({
        code: 1,
        out: "",
        err:
          "Refused: Home directory is unavailable; set HOME\n" +
          "Refused: Home directory is unavailable; set HOME\n",
      });
      expect(fs.readdirSync(cwd)).toEqual([]);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
