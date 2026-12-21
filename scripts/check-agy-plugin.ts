/**
 * Validate the Antigravity plugin with Antigravity's own validator.
 *
 * Runs `agy plugin validate --strict` against both the repository source (`plugins/antigravity`)
 * and the staged form written by `pluginFiles()` (`src/install/pluginFiles.ts`), with `HOME` in a
 * throwaway directory so any config it writes never reaches a real home directory. Any warning or
 * error fails the script unless `--advisory` is passed (which `bun run verify` passes so findings
 * remain advisory). Without `agy` on PATH it says it skipped and exits 0, even in CI.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pluginFiles } from "../src/install/pluginFiles";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

function validateTarget(target: string, home: string): number {
  const result = Bun.spawnSync(["agy", "plugin", "validate", target, "--strict"], {
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: home },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return result.exitCode ?? 1;
}

function main(): number {
  const advisory = process.argv.includes("--advisory");
  if (Bun.which("agy") === null) {
    console.error("bun run agy-plugin: no agy on PATH; skipped 'agy plugin validate'");
    return 0;
  }

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-agy-"));
  try {
    const sourceExit = validateTarget("plugins/antigravity", scratch);
    const stagedDir = path.join(scratch, "staged-plugin");
    for (const file of pluginFiles(path.join(scratch, "bin", "agent-statusbar"))) {
      const target = path.join(stagedDir, file.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.text, "utf8");
    }
    const stagedExit = validateTarget(stagedDir, scratch);
    const exitCode = sourceExit !== 0 ? sourceExit : stagedExit;
    if (exitCode !== 0 && advisory) {
      console.error("bun run agy-plugin: the findings above are advisory and do not fail verify");
      return 0;
    }
    return exitCode;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.exit(main());
}
