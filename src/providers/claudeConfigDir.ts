/**
 * Where Claude Code keeps its configuration when `CLAUDE_CONFIG_DIR` names the directory.
 *
 * It sits apart from `getConfigPath` (`src/providers/auth.ts`) and `claudeConfigDir`
 * (`src/install/claude.ts`) because both need the same rule and `auth.ts` is on the status-line
 * render path, so it imports nothing but `node:path` and the runtime type.
 */

import path from "node:path";
import type { PlatformRuntime } from "../platform/platformRuntime";

/**
 * The directory `CLAUDE_CONFIG_DIR` names, trimmed and resolved against the runtime's working
 * directory, as Claude Code 2.1.325 resolves it; `null` when the variable is unset or blank, where
 * each caller falls back to its own path under the home directory.
 *
 * A `~` is not expanded, as Claude Code does not expand it: `~/alt` is a directory named `~` under
 * the working directory. No home directory is needed, so a set variable resolves without one.
 * Claude Code's legacy `<dir>/.config.json` account file is deliberately not read.
 */
export function configuredClaudeConfigDir(runtime: PlatformRuntime): string | null {
  const value = runtime.env("CLAUDE_CONFIG_DIR")?.trim();
  return value ? path.resolve(runtime.cwd(), value) : null;
}
