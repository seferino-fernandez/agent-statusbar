/**
 * Where Antigravity CLI keeps its application data.
 *
 * The transcript scanner, the workspace context, the preview and the installer all need the same
 * path, and some of them are on the status-line render path, so this imports nothing but
 * `node:path` and the runtime type.
 */

import path from "node:path";
import type { PlatformRuntime } from "../platform/platformRuntime";

/**
 * Antigravity CLI's application data directory (`~/.gemini/antigravity-cli`), or `null` when the
 * runtime has no home directory.
 */
export function antigravityAppDataDir(runtime: PlatformRuntime): string | null {
  const home = runtime.homedir();
  return home ? path.join(home, ".gemini", "antigravity-cli") : null;
}
