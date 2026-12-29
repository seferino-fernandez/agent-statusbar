/**
 * Test-process sandbox preload: isolate the home directory, XDG directories, cache root,
 * `AGENT_STATUSBAR_*` environment, git author identity, and timezone (`UTC`) before any test runs.
 *
 * `PlatformRuntime.homedir()` answers `process.env.HOME`, else `os.homedir()`, and `ReadingStore`
 * falls back to `$XDG_CACHE_HOME/agent-statusbar` and `~/.cache/agent-statusbar`. Pinning all of them into one
 * fresh temporary directory keeps every test from reading or writing the developer's real home,
 * settings, or cache, and leaves one directory to remove when the run ends.
 *
 * Without it, any test that reaches the installer, uninstaller or a settings writer without a mock
 * runtime would write the real `~/.claude/settings.json`, `~/.claude.json` and
 * `~/.config/agent-statusbar`. Setting the variables here, in the bunfig preload, covers `bun run test`,
 * `bun run test:aot` and `bun run test:tooling` alike.
 */

import { afterAll } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The account's real home, taken before anything here changes. In Bun 1.4.5 `os.userInfo()`
 * answers from the `HOME` the process started with (`HOME=/tmp/x` at launch makes it `/tmp/x`)
 * and ignores in-process assignments, so it is still the launch home after the setup below.
 */
const realHome = os.userInfo().homedir;

const resolvePath = (value: string) => {
  const absolute = path.resolve(value);
  return fs.existsSync(absolute) ? fs.realpathSync(absolute) : absolute;
};

/** Whether `candidate` is `root` itself or a path inside it, compared after resolving links. */
function within(root: string, candidate: string): boolean {
  const relative = path.relative(resolvePath(root), resolvePath(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

// Every `AGENT_STATUSBAR_*` variable the launching shell exported is deleted, so a developer's
// `AGENT_STATUSBAR_GIT_BRANCH`, `AGENT_STATUSBAR_CONFIG` or `AGENT_STATUSBAR_COLUMNS` cannot change a test's outcome.
// The match is by prefix, so a variable `src/` starts reading later is covered without an edit
// here. `AGENT_STATUSBAR_CACHE_DIR` is set again below, to a directory inside the sandbox. A test that
// needs one of these variables sets it on its own runtime or child environment.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("AGENT_STATUSBAR_")) {
    delete process.env[name];
  }
}

// If the host's TMPDIR happens to sit inside the account's real home (e.g. `TMPDIR=~/tmp`), fall
// back to `/tmp` so the sandbox directory stays strictly outside `realHome`.
const tempBase = within(realHome, os.tmpdir()) ? "/tmp" : os.tmpdir();
const sandboxHome = fs.mkdtempSync(path.join(tempBase, "agent-statusbar-test-home-"));

// Assignment is unconditional: the point is to override whatever the developer's shell exported.
process.env.HOME = sandboxHome;
process.env.XDG_CONFIG_HOME = path.join(sandboxHome, ".config");
process.env.XDG_CACHE_HOME = path.join(sandboxHome, ".cache");
process.env.XDG_DATA_HOME = path.join(sandboxHome, ".local", "share");
process.env.XDG_STATE_HOME = path.join(sandboxHome, ".local", "state");
process.env.AGENT_STATUSBAR_CACHE_DIR = path.join(sandboxHome, ".cache", "agent-statusbar");
// Pin the process timezone to UTC so wall-clock assertions (`usage`, `time`) are host-independent.
process.env.TZ = "UTC";
// A developer running the suite inside Claude Code may have this pointing at their real config.
delete process.env.CLAUDE_CONFIG_DIR;

// Git run by a test now finds no global config, so no identity: give every commit a fixed one.
process.env.GIT_AUTHOR_NAME = "agent-statusbar test";
process.env.GIT_AUTHOR_EMAIL = "test@agent-statusbar.invalid";
process.env.GIT_COMMITTER_NAME = "agent-statusbar test";
process.env.GIT_COMMITTER_EMAIL = "test@agent-statusbar.invalid";

/**
 * Give every child the environment set up above unless the caller passes its own.
 *
 * In Bun 1.4.5 `Bun.spawn` and `Bun.spawnSync` called without an `env` option give the child the
 * environment the process started with, not the current `process.env`, so without this a child
 * would see the launch `HOME`, `XDG_*` and `AGENT_STATUSBAR_CACHE_DIR`. Callers, `src/` modules
 * included, look `Bun.spawn` up at call time, so reassigning it here reaches every later call.
 * Both overloads are covered: `(cmd, options?)` and `({ cmd, ...options })`. The caller's options
 * are spread after the default, so an explicit `env` still wins. `process.env` is read per call,
 * so a test that changes a variable before spawning hands the change on.
 */
function withDefaultEnv<Args extends Array<unknown>>(args: Args): Args {
  const [first, ...rest] = args;
  if (Array.isArray(first)) {
    const [options, ...more] = rest;
    return [first, { env: process.env, ...(options as object | undefined) }, ...more] as Args;
  }
  return [{ env: process.env, ...(first as object) }, ...rest] as Args;
}
const launchEnvSpawn = Bun.spawn;
const launchEnvSpawnSync = Bun.spawnSync;
Object.assign(Bun, {
  spawn: (...args: Parameters<typeof Bun.spawn>) => launchEnvSpawn.apply(Bun, withDefaultEnv(args)),
  spawnSync: (...args: Parameters<typeof Bun.spawnSync>) =>
    launchEnvSpawnSync.apply(Bun, withDefaultEnv(args)),
});

/**
 * Make `os.homedir()` answer the sandbox too.
 *
 * In Bun 1.4.5 `require("node:os").homedir()` ignores an in-process `process.env.HOME` assignment
 * and returns the home the process started with. So `systemHomedir()`
 * (`src/platform/systemInfo.ts`), the fallback `homedir()` takes when `HOME` is empty, would
 * still reach the real home. Assigning `homedir` on the module object is seen by
 * `require("node:os")` and by default imports, though not by `import * as` namespaces. It returns
 * a constant rather than `process.env.HOME` because tests delete `HOME` to exercise exactly that
 * fallback.
 */
// oxlint-disable-next-line typescript/no-require-imports -- the patch has to land on the module object require("node:os") returns, which systemHomedir reads
(require("node:os") as typeof os).homedir = () => sandboxHome;

/**
 * Remove the sandbox once every file has run. A global `afterAll` rather than
 * `process.on("exit")`, because under `bun test` 1.4.5 the `exit` event never fires. Neither
 * hook runs when a `--bail` run stops early on a failure, or when a process is killed on a
 * timeout, so such a run leaks its directory.
 */
afterAll(() => {
  fs.rmSync(sandboxHome, { recursive: true, force: true });
});

for (const [name, value] of [
  ["process.env.HOME", process.env.HOME ?? ""],
  // oxlint-disable-next-line typescript/no-require-imports -- the premise check reads homedir through require("node:os"), the way systemHomedir does
  ['require("node:os").homedir()', (require("node:os") as typeof os).homedir()],
] as const) {
  if (within(realHome, value)) {
    throw new Error(
      `Test suite premise violated: ${name} is ${JSON.stringify(value)}, which is the account's ` +
        `real home (${realHome}) or inside it. test/preload/sandbox.ts must point it at a ` +
        "temporary directory before any test runs.",
    );
  }
}
