/**
 * `WorkspaceContextEngine`: what the working directory says about itself, in one bounded pass.
 *
 * Every directory listing is capped at
 * `WORKSPACE_SCAN.MAX_ENTRIES_PER_LISTING`, so one pathological directory cannot cost a status
 * line an unbounded number of syscalls.
 */

import path from "node:path";
import { safeStat } from "../platform/fsHelpers";
import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { configuredClaudeConfigDir } from "../providers/claudeConfigDir";
import type { AgentType } from "../providers/types";
import { antigravityMcpServers } from "./antigravityMcp";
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
 * The instruction files each provider loads at launch, relative to one directory, in the order that
 * picks a name when a directory has several. A later group is loaded only when no directory on the
 * walk has a file of an earlier one.
 *
 * Claude reads the `CLAUDE.md` group from the working directory and every directory above it, and
 * `AGENTS.md` only in place of that whole group (https://code.claude.com/docs/en/memory, "When
 * Claude Code reads AGENTS.md"). That is its default "Project instructions" setting; another value
 * is not read here. Antigravity reads its four from the working directory up to the repository root
 * (https://antigravity.google/docs/rules, "Directory-scoped rules").
 */
const MEMORY_FILES: Record<AgentType, ReadonlyArray<ReadonlyArray<string>>> = {
  antigravity: [["GEMINI.md", ".agents/GEMINI.md", "AGENTS.md", ".agents/AGENTS.md"]],
  claude: [
    ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"],
    ["AGENTS.md", ".claude/AGENTS.md"],
  ],
};

/**
 * Where each provider loads workspace rules from, under the working directory and each of its parents
 * up to the repository root. Claude finds `.md` files at any depth below its directory
 * (https://code.claude.com/docs/en/memory, "Organize rules with `.claude/rules/`"); Antigravity reads
 * only the files directly inside, and `.agent` is its legacy spelling
 * (https://antigravity.google/docs/rules, "Directory-scoped rules"). The customization guide built
 * into `agy` 1.6.1 gives `_agents` and `_agent` as further spellings of the same directory.
 */
const RULE_DIRECTORIES: Record<
  AgentType,
  { readonly paths: ReadonlyArray<string>; readonly recursive: boolean }
> = {
  antigravity: {
    paths: [".agents/rules", ".agent/rules", "_agents/rules", "_agent/rules"],
    recursive: false,
  },
  claude: { paths: [".claude/rules"], recursive: true },
};

/** Whether `directory` is `root` or below it. Both are absolute. */
function isWithin(directory: string, root: string): boolean {
  return directory === root || directory.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/** `directory` and each of its parents, nearest first, ending with `top` or the filesystem root. */
function walkUp(directory: string, top?: string): Array<string> {
  const directories = [directory];
  for (let next = directory; next !== top && next !== path.dirname(next);) {
    next = path.dirname(next);
    directories.push(next);
  }
  return directories;
}

/**
 * Workspace metadata derived from bounded filesystem listings and Antigravity's MCP config files.
 *
 * The memory file is the name of the nearest instruction file the provider loads for this directory
 * ({@link MEMORY_FILES}). A missing or unreadable workspace yields `null` for it and zero filesystem
 * counts.
 * The MCP count merges distinct server names from `~/.gemini/config/mcp_config.json` and
 * `<workspace>/.agents/mcp_config.json` on Antigravity only; on Claude, and when neither file
 * yields a server map, it is zero.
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
 * An empty or unreadable workspace degrades filesystem-derived fields to `null` or zero. An
 * Antigravity inspection merges distinct MCP server names across
 * `~/.gemini/config/mcp_config.json` and `<workspace>/.agents/mcp_config.json` and degrades to
 * zero when those files, the home directory, or a supported server map are absent; a Claude
 * inspection counts zero and reads no MCP config file. Every call scans: one render inspects once,
 * so a reading kept between calls would never be read again, and an engine both providers share
 * holds no state that could hand one provider's count to the other.
 */
export class WorkspaceContextEngine {
  private runtime: PlatformRuntime;

  constructor(runtime: PlatformRuntime = getDefaultPlatformRuntime()) {
    this.runtime = runtime;
  }

  /**
   * Read workspace metadata for this provider and cwd, scanning the workspace afresh.
   *
   * `repository` names the repository whose hooks are counted, and whose root ends the walk up for
   * rules and for Antigravity's memory file. A render passes its chosen repository (null when it has none), so branch, status and hooks
   * describe one repository even when it was chosen from the project directory rather than `cwd`; a
   * standalone caller omits it and the repository owning `cwd` is discovered.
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
        mcpCount: this.resolveMcpCount(provider, ""),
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
    // Outside a repository, or when the chosen one does not hold `cwd`, only `cwd` itself is read.
    const root = repository?.worktreeRoot;
    const upToRoot = walkUp(cwd, root !== undefined && isWithin(cwd, root) ? root : cwd);

    const memoryFile = this.findMemoryFile(cwd, provider, upToRoot);

    const rulesCount = this.countRules(provider, upToRoot);

    const hooksCount = this.countGitHooks(repository);

    const mcpCount = this.resolveMcpCount(provider, cwd);

    return {
      memoryFile,
      rulesCount,
      mcpCount,
      hooksCount,
    };
  }

  /**
   * The name of the nearest instruction file `provider` loads for `cwd` ({@link MEMORY_FILES}).
   *
   * Claude's walk does not stop at the repository root but skips the filesystem root, as Claude Code
   * does for parents. The files in Claude's own config directory are the user's instructions for
   * every project, not this one's, and Claude Code does not count them when it decides whether to
   * read `AGENTS.md`, so they are passed over when the walk meets them.
   */
  private findMemoryFile(
    cwd: string,
    provider: AgentType,
    upToRoot: ReadonlyArray<string>,
  ): string | null {
    const isClaude = provider === "claude";
    const directories = isClaude
      ? walkUp(cwd).filter(
          (directory) => directory === cwd || directory !== path.dirname(directory),
        )
      : upToRoot;
    const userDirectory = isClaude
      ? (configuredClaudeConfigDir(this.runtime) ?? path.join(this.runtime.homedir(), ".claude"))
      : null;
    for (const names of MEMORY_FILES[provider]) {
      for (const directory of directories) {
        for (const name of names) {
          const candidate = path.join(directory, name);
          if (
            path.dirname(candidate) !== userDirectory &&
            safeStat(candidate, this.runtime)?.isFile()
          ) {
            return path.basename(name);
          }
        }
      }
    }
    return null;
  }

  /** Rule files this provider loads from its own directories ({@link RULE_DIRECTORIES}). */
  private countRules(provider: AgentType, directories: ReadonlyArray<string>): number {
    const { paths, recursive } = RULE_DIRECTORIES[provider];
    let count = 0;
    for (const directory of directories) {
      for (const rules of paths) {
        count += this.countRuleFiles(path.join(directory, rules), recursive);
      }
    }
    return count;
  }

  /**
   * `.md` files in one rules directory, and below it when `recursive`.
   *
   * An absent directory lists as empty, so nothing is probed first, and only an entry that is not a
   * rule file costs a stat. Subdirectories may be symbolic links, which Claude Code follows, so
   * each is entered once by real path: a link back to a parent adds nothing. All the listings
   * together are held to one listing's bound.
   */
  private countRuleFiles(rulesDirectory: string, recursive: boolean): number {
    const pending = [rulesDirectory];
    const entered = new Set<string | null>();
    let remaining: number = WORKSPACE_SCAN.MAX_ENTRIES_PER_LISTING;
    let count = 0;
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const entries = this.boundedListing(next).slice(0, remaining);
      remaining -= entries.length;
      for (const entry of entries) {
        if (entry.endsWith(".md")) {
          count++;
          continue;
        }
        const child = path.join(next, entry);
        if (!recursive || !safeStat(child, this.runtime)?.isDirectory()) {
          continue;
        }
        if (entered.size === 0) {
          entered.add(this.runtime.realpathSync(rulesDirectory));
        }
        const real = this.runtime.realpathSync(child);
        if (!entered.has(real)) {
          entered.add(real);
          pending.push(child);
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
   * How many enabled MCP servers this provider's session has configured: on Antigravity, the
   * merged enabled `mcpServers` entries across `~/.gemini/config/mcp_config.json` and
   * `<workspace>/.agents/mcp_config.json` (workspace entries override global entries of the same
   * name, and entries with `disabled: true` are excluded); on Claude, zero, without reading any
   * file.
   */
  private resolveMcpCount(provider: AgentType, cwd: string): number {
    if (provider !== "antigravity") {
      return 0;
    }

    let enabled = 0;
    for (const isEnabled of antigravityMcpServers(cwd, this.runtime).values()) {
      if (isEnabled) {
        enabled += 1;
      }
    }
    return enabled;
  }
}
