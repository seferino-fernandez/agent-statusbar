/**
 * The MCP servers an Antigravity session has configured, from the two `mcp_config.json` files it
 * documents (https://antigravity.google/docs/mcp). Shared by the `mcp` count
 * (`src/workspace/workspaceContext.ts`) and the transcript scan, which needs the names to read a
 * server out of a tool name (`src/session/antigravityTranscript.ts`).
 */

import path from "node:path";
import { isPlainObject } from "../platform/primitives";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { antigravityConfigDir } from "../providers/antigravityAppDataDir";

/**
 * Each configured server's name, and whether it is enabled.
 *
 * Merges `~/.gemini/config/mcp_config.json` with `<cwd>/.agents/mcp_config.json`, whose entries
 * override global ones of the same name. A missing or unreadable file contributes no servers, and an
 * empty `cwd` has no workspace file. Servers that plugins add are not in either.
 */
export function antigravityMcpServers(
  cwd: string,
  runtime: PlatformRuntime,
): ReadonlyMap<string, boolean> {
  const servers = new Map<string, boolean>();
  const readServers = (configPath: string) => {
    try {
      // Antigravity accepts comments and trailing commas here.
      const parsed: unknown = Bun.JSONC.parse(runtime.readFileSync(configPath));
      const mcps = isPlainObject(parsed) ? parsed.mcpServers : undefined;
      if (!isPlainObject(mcps)) {
        return;
      }
      for (const [name, entry] of Object.entries(mcps)) {
        servers.set(name, !(isPlainObject(entry) && entry.disabled === true));
      }
    } catch {
      // Missing or unreadable config contributes no servers.
    }
  };

  const configDir = antigravityConfigDir(runtime);
  if (configDir) {
    readServers(path.join(configDir, "mcp_config.json"));
  }
  if (cwd) {
    readServers(path.join(cwd, ".agents", "mcp_config.json"));
  }
  return servers;
}
