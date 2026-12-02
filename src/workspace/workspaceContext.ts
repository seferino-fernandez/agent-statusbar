/**
 * `WorkspaceContextEngine`: what the working directory says about itself, in one bounded pass.
 *
 * The settings read is this module's own, so no process-global memo shared with other subsystems
 * sits between the workspace scan and its data. Every directory listing is capped at
 * `WORKSPACE_SCAN.MAX_ENTRIES_PER_LISTING`, so one pathological directory cannot cost a status
 * line an unbounded number of syscalls.
 */

import path from "node:path";
import { antigravityAppDataDir } from "../providers/antigravityAppDataDir";
import { isPlainObject } from "../platform/primitives";
import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import type { AgentType } from "../providers/types";
import { discoverRepository, resolveDirectory } from "./repository";
import type { RepositoryIdentity } from "./repository";

export const WORKSPACE_SCAN = {
  /**
   * Upper bound on the entries any one workspace-scan directory listing contributes.
   *
   * A repository root, a rules directory, or a hooks directory with more than this many entries is
   * pathological, and a status line has no business paying for it: past the bound the scan reports
   * what it saw rather than what is there.
   */
  MAX_ENTRIES_PER_LISTING: 512,
} as const;

/**
 * Each provider's root memory-file candidates, in precedence order. A provider-specific name
 * (`CLAUDE.md`, `GEMINI.md`, `AGENTS.md`) appears only in the list of the provider that loads it;
 * `MEMORY.md` is last in both.
 */
const MEMORY_FILE_CANDIDATES: Record<AgentType, ReadonlyArray<string>> = {
  antigravity: ["GEMINI.md", "AGENTS.md", "MEMORY.md"],
  claude: ["CLAUDE.md", "MEMORY.md"],
};

/**
 * Workspace metadata derived from bounded filesystem listings and the provider's MCP settings.
 *
 * The memory file is the first root file in the provider's own list. A missing or unreadable
 * workspace yields `null` for the memory file and zero filesystem counts.
 * The MCP count is Antigravity's settings file on Antigravity only; on Claude, and when that file
 * yields nothing, it is zero.
 */
export interface WorkspaceInfo {
  memoryFile: string | null;
  rulesCount: number;
  mcpCount: number;
  hooksCount: number;
}

/**
 * Derives one {@link WorkspaceInfo} reading from a bounded workspace scan and MCP configuration.
 *
 * The memory file is the first root file in the provider's own list.
 * An empty or unreadable workspace degrades filesystem-derived fields to `null` or zero. An
 * Antigravity inspection reads Antigravity's own settings for the MCP count and degrades to zero
 * when that file, its home directory, or a supported server map is absent; a Claude inspection
 * counts zero and reads no file. Every call scans: one render inspects once, so a reading kept
 * between calls would never be read again, and an engine both providers share holds no state
 * that could hand one provider's count to the other.
 */
export class WorkspaceContextEngine {
  private runtime: PlatformRuntime;

  constructor(runtime: PlatformRuntime = getDefaultPlatformRuntime()) {
    this.runtime = runtime;
  }

  /**
   * Read workspace metadata for this provider and cwd, scanning the workspace afresh.
   *
   * `repository` names the repository whose hooks are counted. A render passes its chosen
   * repository (null when it has none), so branch, status and hooks describe one repository even
   * when it was chosen from the project directory rather than `cwd`; a standalone caller omits it
   * and the repository owning `cwd` is discovered.
   */
  public inspect(
    cwd: string,
    provider: AgentType,
    repository?: RepositoryIdentity | null,
  ): WorkspaceInfo {
    const directory = cwd ? resolveDirectory(cwd, this.runtime) : "";
    const owner =
      repository !== undefined
        ? repository
        : directory
          ? discoverRepository(directory, this.runtime)
          : null;

    if (!directory) {
      return {
        memoryFile: null,
        rulesCount: 0,
        mcpCount: this.resolveMcpCount(provider),
        hooksCount: this.countGitHooks(owner),
      };
    }

    return this.singlePassInspect(directory, provider, owner);
  }

  private singlePassInspect(
    cwd: string,
    provider: AgentType,
    repository: RepositoryIdentity | null,
  ): WorkspaceInfo {
    const rootSet = new Set(this.boundedListing(cwd));

    const memoryFile = this.resolveMemoryFileFromSet(cwd, rootSet, provider);

    const rulesCount = this.countRulesFromSet(cwd, rootSet);

    const hooksCount = this.countGitHooks(repository);

    const mcpCount = this.resolveMcpCount(provider);

    return {
      memoryFile,
      rulesCount,
      mcpCount,
      hooksCount,
    };
  }

  private resolveMemoryFileFromSet(
    cwd: string,
    rootSet: Set<string>,
    provider: AgentType,
  ): string | null {
    for (const candidate of MEMORY_FILE_CANDIDATES[provider]) {
      if (rootSet.has(candidate)) {
        try {
          const stat = this.runtime.statSync(path.join(cwd, candidate));
          if (stat?.isFile()) {
            return candidate;
          }
        } catch {
          // A candidate that cannot be stat-ed is not offered as the memory file.
        }
      }
    }
    return null;
  }

  private countRulesFromSet(cwd: string, rootSet: Set<string>): number {
    const ruleDirs = [
      { folder: ".gemini", sub: "rules" },
      { folder: ".github", sub: "rules" },
      { folder: ".claude", sub: "rules" },
      { folder: ".cursor", sub: "rules" },
    ];

    let count = 0;
    for (const { folder, sub } of ruleDirs) {
      if (rootSet.has(folder)) {
        const rulesPath = path.join(cwd, folder, sub);
        // No `existsSync` probe: an absent rules directory lists as empty, which counts zero.
        try {
          for (const file of this.boundedListing(rulesPath)) {
            if (file.endsWith(".md")) {
              count++;
            }
          }
        } catch {
          // An unreadable rules directory counts zero, as an absent one does.
        }
      }
    }
    return count;
  }

  /**
   * Hooks in the `hooks/` directory of the repository's common Git directory.
   *
   * Git runs hooks from the common directory, so a linked worktree and a subdirectory count the
   * same hooks as the main checkout. No repository, and a Jujutsu workspace with no colocated Git,
   * count zero. A configured `core.hooksPath` is not read; the count is the common Git directory's
   * `hooks/`.
   */
  private countGitHooks(identity: RepositoryIdentity | null): number {
    if (!identity || identity.kind !== "git") {
      return 0;
    }
    const hooksDir = path.join(identity.commonDir, "hooks");
    try {
      // No `existsSync` probe: an absent hooks directory lists as empty, which counts zero.
      let count = 0;
      // The listing is bounded, so the one `statSync` per surviving entry is bounded with it.
      for (const file of this.boundedListing(hooksDir)) {
        if (file.endsWith(".sample") || file.endsWith(".disabled")) {
          continue;
        }
        try {
          const stat = this.runtime.statSync(path.join(hooksDir, file));
          if (stat?.isFile()) {
            count++;
          }
        } catch {
          // A hook that cannot be stat-ed is not counted.
        }
      }
      return count;
    } catch {
      return 0;
    }
  }

  /**
   * At most `MAX_ENTRIES_PER_LISTING` names from one directory, or none when it cannot be read.
   *
   * `readdirSync` returns entries in filesystem order rather than sorted, so a truncated listing
   * is an arbitrary subset. That is the deliberate trade: the bound exists so one pathological
   * directory cannot cost a render an unbounded walk, and no real repository root, rules directory
   * or common Git directory's `hooks/` comes near it.
   */
  private boundedListing(directory: string): Array<string> {
    try {
      const entries = this.runtime.readdirSync(directory);
      return entries.length > WORKSPACE_SCAN.MAX_ENTRIES_PER_LISTING
        ? entries.slice(0, WORKSPACE_SCAN.MAX_ENTRIES_PER_LISTING)
        : entries;
    } catch {
      return [];
    }
  }

  /**
   * How many MCP servers this provider's session has: on Antigravity, the count in Antigravity's
   * own settings file; on Claude, zero, without reading any file. That file describes Antigravity's
   * servers, not Claude's, so it is never consulted for Claude.
   *
   * The disk read is this module's own, so workspace inspection does not quietly inherit cache
   * state from an unrelated account.
   */
  private resolveMcpCount(provider: AgentType): number {
    if (provider !== "antigravity") {
      return 0;
    }

    try {
      const appDataDir = antigravityAppDataDir(this.runtime);
      if (!appDataDir) {
        return 0;
      }
      const settingsPath = path.join(appDataDir, "settings.json");
      const settings: unknown = JSON.parse(this.runtime.readFileSync(settingsPath));
      const mcps = isPlainObject(settings) ? settings.mcpServers : undefined;
      if (isPlainObject(mcps)) {
        return Object.keys(mcps).length;
      }
      return 0;
    } catch {
      return 0;
    }
  }
}
