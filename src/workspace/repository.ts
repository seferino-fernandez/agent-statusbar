/**
 * `GitResolver`'s foundation: the render's one repository, and the one bounded walk that finds it.
 *
 * One walk, one cap, one `RepositoryIdentity`, and one place that knows what a `.git` file, a
 * `commondir`, or a `.jj` directory means. `chooseRepository` decides which repository a render is
 * about, once, from the payload's candidate directories; the registry hands that one answer to
 * every collector, so the branch (`src/workspace/gitInfo.ts`), the Git status
 * (`src/workspace/gitStatus.ts`) and the workspace's hook count describe the same repository by
 * construction. None of them walks or chooses a directory of its own.
 *
 * The cap is the starting directory and seven of its ancestors (`MAX_DISCOVERY_DEPTH`). Past it
 * neither reading resolves. Raising the bound would be a cost every render pays for a gain nobody
 * asked for; lowering it would drop repositories that resolve today.
 */

import path from "node:path";
import { safeRead, safeStat } from "../platform/fsHelpers";
import type { PlatformRuntime } from "../platform/platformRuntime";

/** How many ancestors of the starting directory are examined, the starting directory included. */
const MAX_DISCOVERY_DEPTH = 8;

/** Which version-control system claims the worktree root. */
type RepositoryKind = "git" | "jj";

/**
 * The identity of one repository working tree.
 *
 * `gitDir` and `commonDir` are empty for a `jj` workspace with no colocated Git repository: there
 * is a root and a branch name, but nothing for `git status` to read. Callers that need Git
 * specifically check `kind` rather than probing the emptiness of a path.
 */
export interface RepositoryIdentity {
  readonly kind: RepositoryKind;
  /** The directory holding the `.git` or `.jj` entry. */
  readonly worktreeRoot: string;
  /** The resolved Git directory: `<root>/.git`, or the target of a `.git` file. */
  readonly gitDir: string;
  /** `gitDir`, or what its `commondir` file points at for a linked worktree. */
  readonly commonDir: string;
  /** The `.git` or `.jj` entry that identified `worktreeRoot`. */
  readonly entry: string;
}

/**
 * A chosen repository: its identity, and the absolute candidate directory it was found from.
 *
 * `cwd` is where `git -C` runs and what a detached Git-status refresh is handed. It may be a
 * subdirectory of `worktreeRoot`; every directory of one worktree is one repository.
 */
export interface ChosenRepository extends RepositoryIdentity {
  readonly cwd: string;
}

/** The payload directories a repository is chosen from. `HudSnapshot` is one. */
export interface RepositoryCandidates {
  readonly workspace?: {
    readonly currentDir?: string;
    readonly projectDir?: string;
  };
  readonly cwd?: string;
}

/**
 * The directory `directory` names: a relative one means relative to `runtime.cwd()`, never the
 * host process's directory, so an injected runtime decides what it names.
 *
 * This is the one place that rule is spelled. Within a render it is only `chooseRepository` that
 * meets a relative payload directory; every reading downstream of it receives an absolute one.
 */
export function resolveDirectory(directory: string, runtime: PlatformRuntime): string {
  return path.resolve(runtime.cwd(), directory);
}

/**
 * The repository a render is about, or null when no candidate is inside one.
 *
 * The candidates are tried in order: `workspace.currentDir`, then `cwd`, then
 * `workspace.projectDir` (a string is one candidate on its own). The first that resolves to an
 * existing directory inside a repository wins, and the walk stops there: the branch, the Git
 * status and the hook count all read it, so they cannot describe two repositories. A candidate
 * that is not a directory is skipped, because discovery from a file would walk up to whatever
 * repository holds the file. Nothing falls back to the process working directory: a directory
 * whose basename matches the payload's could belong to a different repository.
 *
 * Each candidate costs one `statSync` for the directory check before any discovery.
 */
export function chooseRepository(
  candidates: RepositoryCandidates | string | null | undefined,
  runtime: PlatformRuntime,
): ChosenRepository | null {
  const ordered =
    typeof candidates === "string"
      ? [candidates]
      : [candidates?.workspace?.currentDir, candidates?.cwd, candidates?.workspace?.projectDir];

  const seen = new Set<string>();
  for (const candidate of ordered) {
    if (typeof candidate !== "string") {
      continue;
    }
    const trimmed = candidate.trim();
    if (trimmed === "") {
      continue;
    }
    const directory = resolveDirectory(trimmed, runtime);
    if (seen.has(directory)) {
      continue;
    }
    seen.add(directory);
    if (!(runtime.statSync(directory)?.isDirectory() ?? false)) {
      continue;
    }
    const identity = discoverRepository(directory, runtime);
    if (identity) {
      return { cwd: directory, ...identity };
    }
  }
  return null;
}

/**
 * One render's repository, chosen on first call and then reused.
 *
 * A function rather than an answer so that a render whose layout reads nothing from a repository
 * never stats a candidate. ProviderRegistry creates one per render and hands the same accessor to
 * both collector passes; nothing outlives the render.
 */
export function memoizeChosenRepository(
  candidates: RepositoryCandidates,
  runtime: PlatformRuntime,
): () => ChosenRepository | null {
  let chosen: { readonly repository: ChosenRepository | null } | undefined;
  return () => {
    chosen ??= { repository: chooseRepository(candidates, runtime) };
    return chosen.repository;
  };
}

/**
 * Walk upward from `cwd` to the nearest repository working tree, or null within the cap.
 *
 * Git is checked before Jujutsu at each level, which is what a colocated repository expects: it
 * has both entries and Git is the one carrying the branch ref. The walk stops at the first level
 * that identifies as either, so a `.jj` workspace nested inside a Git repository resolves as the
 * Jujutsu workspace it is rather than as its unrelated Git ancestor.
 *
 * A relative `cwd` is resolved by {@link resolveDirectory}, for a standalone caller; a render's
 * discovery is always handed an absolute directory by {@link chooseRepository}.
 */
export function discoverRepository(
  cwd: string,
  runtime: PlatformRuntime,
): RepositoryIdentity | null {
  let candidate: string;
  try {
    candidate = resolveDirectory(cwd, runtime);
  } catch {
    candidate = cwd;
  }

  for (let depth = 0; depth < MAX_DISCOVERY_DEPTH; depth++) {
    const identity = identify(candidate, runtime);
    if (identity) {
      return identity;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      return null;
    }
    candidate = parent;
  }
  return null;
}

/**
 * Are these the same working tree?
 *
 * Every field participates, because this backs the forged-handoff guard: a detached refresh
 * re-discovers from its handed-off `cwd` and must refuse to publish into an entry describing a
 * repository it did not find.
 */
export function sameRepository(left: RepositoryIdentity, right: RepositoryIdentity): boolean {
  return (
    left.kind === right.kind &&
    left.worktreeRoot === right.worktreeRoot &&
    left.gitDir === right.gitDir &&
    left.commonDir === right.commonDir &&
    left.entry === right.entry
  );
}

/** Does this exact directory hold a repository entry? One stat per candidate entry, no more. */
function identify(directory: string, runtime: PlatformRuntime): RepositoryIdentity | null {
  const gitEntry = path.join(directory, ".git");
  const gitStat = safeStat(gitEntry, runtime);
  if (gitStat?.isDirectory()) {
    const gitDir = path.resolve(gitEntry);
    return {
      kind: "git",
      worktreeRoot: directory,
      gitDir,
      commonDir: resolveCommonDir(gitDir, runtime),
      entry: gitEntry,
    };
  }
  if (gitStat?.isFile()) {
    const gitDir = resolveGitDirFile(gitEntry, runtime);
    if (gitDir) {
      return {
        kind: "git",
        worktreeRoot: directory,
        gitDir,
        commonDir: resolveCommonDir(gitDir, runtime),
        entry: gitEntry,
      };
    }
  }

  const jjEntry = path.join(directory, ".jj");
  if (safeStat(jjEntry, runtime)?.isDirectory()) {
    return {
      kind: "jj",
      worktreeRoot: directory,
      gitDir: "",
      commonDir: "",
      entry: jjEntry,
    };
  }
  return null;
}

/** `gitdir: <path>`, resolved against the directory holding the `.git` file. */
function resolveGitDirFile(gitEntry: string, runtime: PlatformRuntime): string | null {
  const content = safeRead(gitEntry, runtime);
  if (content === null) {
    return null;
  }
  const match = /^gitdir:\s*(.+?)\s*$/i.exec(content);
  if (!match?.[1]) {
    return null;
  }
  return path.resolve(path.dirname(gitEntry), match[1]);
}

/** A linked worktree's `commondir` names the shared object store; a normal repository has none. */
function resolveCommonDir(gitDir: string, runtime: PlatformRuntime): string {
  const content = safeRead(path.join(gitDir, "commondir"), runtime)?.trim();
  return content ? path.resolve(gitDir, content) : gitDir;
}
