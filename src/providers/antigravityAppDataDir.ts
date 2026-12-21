/**
 * Where Antigravity CLI keeps its application data (`~/.gemini/antigravity-cli`) and shared
 * configuration (`~/.gemini/config`).
 *
 * The transcript scanner, the workspace context, the preview and the installer all need these
 * paths, and some of them are on the status-line render path, so this imports nothing but
 * `node:path` and the runtime type.
 */

import path from "node:path";
import type { PlatformRuntime } from "../platform/platformRuntime";

function trimmedHome(runtime: PlatformRuntime): string | null {
  const home = runtime.homedir().trim();
  return home ? home : null;
}

/**
 * Antigravity CLI's application data directory (`~/.gemini/antigravity-cli`), or `null` when the
 * runtime has no home directory.
 */
export function antigravityAppDataDir(runtime: PlatformRuntime): string | null {
  const home = trimmedHome(runtime);
  return home ? path.join(home, ".gemini", "antigravity-cli") : null;
}

/**
 * Antigravity's shared configuration directory (`~/.gemini/config`), where Antigravity CLI and
 * App discover global plugins (`plugins/`) and global MCP servers (`mcp_config.json`), or `null`
 * when the runtime has no home directory.
 */
export function antigravityConfigDir(runtime: PlatformRuntime): string | null {
  const home = trimmedHome(runtime);
  return home ? path.join(home, ".gemini", "config") : null;
}
