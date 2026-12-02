/**
 * Verifies the isolation floor laid by `test/preload/sandbox.ts`: nothing in the test process
 * resolves the developer's real home or cache, and the timezone is pinned to UTC. Every assertion
 * reads only; nothing here writes.
 *
 * Each value is checked on its own terms, never against `process.env.HOME`: without the preload
 * that is the real home, and a comparison with it would pass.
 */

import { describe, expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";

import { claudeInstall } from "../../src/install/installer";
import { BunRuntimeAdapter } from "../../src/platform/platformRuntime";

const PRINT_HOME = ["/bin/sh", "-c", 'printf %s "$HOME"'];
const REAL_HOME = os.userInfo().homedir;

function inSandbox(candidate: string): boolean {
  const fromReal = path.relative(REAL_HOME, candidate);
  const underReal = fromReal === "" || (!fromReal.startsWith("..") && !path.isAbsolute(fromReal));
  if (underReal) {
    return false;
  }
  for (const base of [os.tmpdir(), "/tmp"]) {
    const fromTemp = path.relative(base, candidate);
    if (
      !path.isAbsolute(fromTemp) &&
      fromTemp.split(path.sep)[0]?.startsWith("agent-statusbar-test-home-")
    ) {
      return true;
    }
  }
  return false;
}

describe("the test preload sandbox", () => {
  test("HOME and AGENT_STATUSBAR_CACHE_DIR point inside the temporary sandbox, and TZ is UTC", () => {
    expect({ HOME: process.env.HOME, inSandbox: inSandbox(process.env.HOME ?? "") }).toEqual({
      HOME: expect.any(String),
      inSandbox: true,
    });
    expect(inSandbox(process.env.AGENT_STATUSBAR_CACHE_DIR ?? "")).toBe(true);
    expect(process.env.TZ).toBe("UTC");
  });

  test("CLAUDE_CONFIG_DIR is unset", () => {
    expect(process.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  test("the real PlatformRuntime answers the sandbox with HOME deleted", () => {
    const saved = process.env.HOME;
    delete process.env.HOME;
    try {
      const answer = new BunRuntimeAdapter().homedir();
      expect({ answer, inSandbox: inSandbox(answer) }).toEqual({
        answer: expect.any(String),
        inSandbox: true,
      });
    } finally {
      process.env.HOME = saved;
    }
  });

  test("the installer resolves Claude's settings file inside the sandbox", () => {
    const settings = claudeInstall.settingsPath(new BunRuntimeAdapter());
    expect({ settings, inSandbox: inSandbox(settings ?? "") }).toEqual({
      settings: expect.stringMatching(/\/\.claude\/settings\.json$/),
      inSandbox: true,
    });
  });

  test("a child the real PlatformRuntime runs sees the sandbox HOME", () => {
    const seen = new BunRuntimeAdapter().execFileSync("/bin/sh", PRINT_HOME.slice(1)) ?? "";
    expect({ seen, inSandbox: inSandbox(seen) }).toEqual({
      seen: expect.any(String),
      inSandbox: true,
    });
  });

  const noEnvSpawns: Array<[string, () => Promise<string>]> = [
    [
      "Bun.spawnSync(cmd, options)",
      async () => Bun.spawnSync(PRINT_HOME, { stdout: "pipe" }).stdout.toString(),
    ],
    [
      "Bun.spawnSync({ cmd })",
      async () => Bun.spawnSync({ cmd: PRINT_HOME, stdout: "pipe" }).stdout.toString(),
    ],
    ["Bun.spawn(cmd)", () => new Response(Bun.spawn(PRINT_HOME).stdout).text()],
    ["Bun.spawn({ cmd })", () => new Response(Bun.spawn({ cmd: PRINT_HOME }).stdout).text()],
  ];
  test.each(noEnvSpawns)(
    "a child started by %s with no env sees the sandbox HOME",
    async (_, run) => {
      const seen = await run();
      expect({ seen, inSandbox: inSandbox(seen) }).toEqual({
        seen: expect.any(String),
        inSandbox: true,
      });
    },
  );

  test("an explicit env still reaches the child unchanged", () => {
    const explicit = path.join(os.tmpdir(), "explicit-home");
    const child = Bun.spawnSync(PRINT_HOME, {
      env: { ...process.env, HOME: explicit },
      stdout: "pipe",
    });
    expect(child.stdout.toString()).toBe(explicit);
  });
});
