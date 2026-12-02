/**
 * Validate the Antigravity plugin with Antigravity's own validator.
 *
 * Runs `agy plugin validate plugins/antigravity --strict` with `HOME` in a throwaway directory, so
 * any config it writes never reaches a real home directory. Any warning or error fails the script
 * unless `--advisory` is passed (which `bun run verify` passes so findings remain advisory).
 * Without `agy` on PATH it says it skipped and exits 0, even in CI.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

function main(): number {
  const advisory = process.argv.includes("--advisory");
  if (Bun.which("agy") === null) {
    console.error("bun run agy-plugin: no agy on PATH; skipped 'agy plugin validate'");
    return 0;
  }

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-agy-"));
  try {
    const result = Bun.spawnSync(["agy", "plugin", "validate", "plugins/antigravity", "--strict"], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: scratch },
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    if (result.exitCode !== 0 && advisory) {
      console.error("bun run agy-plugin: the findings above are advisory and do not fail verify");
      return 0;
    }
    return result.exitCode;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.exit(main());
}
