/**
 * Validate the Claude Code mod and run its tests with Claude Code's own tools.
 *
 * `claude plugin validate --strict` reads `plugins/claude/` the way the engine loads a mod,
 * refuses what the engine would refuse, and typechecks the hooks module and `plugins/claude/tests`
 * against Claude Code's own types, which only the engine has: the repository's `tsc` and
 * type-aware lint never read `plugins/claude/`. `claude plugin test` runs `plugins/claude/tests`
 * in the engine's hooks sandbox.
 *
 * Both read the repository's copy, never the staged one, and run with `HOME` and
 * `CLAUDE_CONFIG_DIR` in a throwaway directory, so nothing touches a real `~/.claude`. CI installs
 * a pinned Claude Code, so with `CI` set a missing `claude` fails the check; elsewhere it says it
 * skipped them and exits 0.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

function runClaude(args: ReadonlyArray<string>, env: Record<string, string | undefined>): number {
  const result = Bun.spawnSync(["claude", ...args], {
    cwd: REPO_ROOT,
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return result.exitCode ?? 1;
}

function main(): number {
  if (Bun.which("claude") === null) {
    if (process.env.CI) {
      console.error(
        "bun run mod: no claude on PATH, and CI is set: CI installs Claude Code, so 'claude plugin validate' and 'claude plugin test' must run",
      );
      return 1;
    }
    console.error(
      "bun run mod: no claude on PATH; skipped 'claude plugin validate' and 'claude plugin test'",
    );
    return 0;
  }

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-mod-"));
  try {
    const env = {
      ...process.env,
      HOME: scratch,
      CLAUDE_CONFIG_DIR: path.join(scratch, ".claude"),
    };
    const validateStatus = runClaude(["plugin", "validate", "--strict", "plugins/claude"], env);
    if (validateStatus !== 0) {
      return validateStatus;
    }
    return runClaude(["plugin", "test", "plugins/claude"], env);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.exit(main());
}
