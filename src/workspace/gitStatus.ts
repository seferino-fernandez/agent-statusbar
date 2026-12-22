/**
 * Working-tree status via one `git` subprocess.
 *
 * Neither Claude Code nor Antigravity reports dirtiness on its payload, so this collected status
 * is the only dirty source on both providers. Callers gate collection on whether a widget that
 * needs it is actually in the resolved layout.
 *
 * `src/workspace/gitInfo.ts` already resolves the branch name (including worktree redirection and
 * env overrides) without a subprocess; this module deliberately does not duplicate that. Nor does
 * it find or choose the repository: a render's one repository is `chooseRepository`'s
 * (`src/workspace/repository.ts`), and this module reads the one it is handed, as the branch does,
 * so a Git status and a branch name always describe the same repository.
 *
 * Persistence is not this module's job. The entry, its claims, its publication and its modes all
 * belong to `ReadingStore` (declared in `src/readings/registry.ts`, implemented in
 * `src/readings/store.ts`); what stays here is the `ReadingDefinition` that says which repository
 * an entry describes, what makes it stale, and how to collect it.
 */

import path from "node:path";
import { safeRead, safeStat } from "../platform/fsHelpers";
import { isPlainObject } from "../platform/primitives";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { READINGS } from "../readings/registry";
import type { FencedReadingDefinition, ReadingStore } from "../readings/registry";
import { chooseRepository, resolveDirectory, sameRepository } from "./repository";
import type { ChosenRepository, RepositoryIdentity } from "./repository";

interface GitFileStats {
  modified: number;
  added: number;
  deleted: number;
  untracked: number;
}

export interface GitStatus {
  isDirty: boolean;
  ahead: number;
  behind: number;
  stats: GitFileStats;
}

const EMPTY_STATS: GitFileStats = { modified: 0, added: 0, deleted: 0, untracked: 0 };
const DEFAULT_CACHE_TTL_MS = 1000;
const MAX_STALE_MS = 30_000;
/** How long a detached refresh, or a TTL-zero render, lets `git status` run. */
const EXACT_LIMIT_MS = 5000;
/** How long a render lets `git status` run before leaving it to a detached refresh. */
const INLINE_LIMIT_MS = 100;
/**
 * A render runs Git itself only when the repository's last `git status` took no longer than this.
 *
 * Most repositories answer in 20 to 40 ms; one with tens of thousands of files, or a stale index,
 * takes over 100 ms every time. The gap below the limit is for a repository near it, which would
 * otherwise wait out the limit again and again.
 */
const INLINE_ATTEMPT_WITHIN_MS = 75;

interface StatMarker {
  kind: "file" | "directory" | "other";
  mtimeMs: number;
  size: number;
}

interface RepositoryFingerprint {
  headContent: string | null;
  targetRef: string | null;
  targetRefFiles: Array<{
    path: string;
    content: string | null;
    stat: StatMarker | null;
  }>;
  markers: {
    index: StatMarker | null;
    head: StatMarker | null;
    packedRefs: StatMarker | null;
    fetchHead: StatMarker | null;
    commondir: StatMarker | null;
    configWorktree: StatMarker | null;
    entry: StatMarker | null;
  };
}

/**
 * Classify `git status --porcelain=v2 --branch` output.
 *
 * Tracked entries begin `1 <XY>`, `2 <XY>`, or `u <XY>`. X is the index status and Y is the
 * worktree status. A file is counted once using the v1 precedence: addition (`A` on either
 * side) outranks deletion (`D` on either side), which outranks modification (`M` or `T` on
 * either side, or a rename or copy). So an intent-to-add `.A` counts as added and a typechange
 * counts as modified.
 */
function parsePorcelainV2(output: string): GitFileStats {
  const stats: GitFileStats = { ...EMPTY_STATS };

  for (const line of output.split("\n")) {
    if (line.startsWith("? ")) {
      stats.untracked++;
      continue;
    }

    const recordType = line[0];
    // Every other line this command emits is a `# branch.` header, which the column-four check
    // below skips anyway; this guard stays because it states the record grammar the docblock
    // describes.
    if ((recordType !== "1" && recordType !== "2" && recordType !== "u") || line[1] !== " ") {
      continue;
    }

    const index = line[2];
    const worktree = line[3];
    if (!index || !worktree || line[4] !== " ") {
      continue;
    }

    if (recordType === "u") {
      // V1 represents conflicts with two-letter unmerged codes. The public shape has no
      // conflict counter, so count the closest equivalent as a tracked modification.
      stats.modified++;
    } else if (index === "A" || worktree === "A") {
      stats.added++;
    } else if (index === "D" || worktree === "D") {
      stats.deleted++;
    } else if (
      index === "M" ||
      worktree === "M" ||
      index === "T" ||
      worktree === "T" ||
      recordType === "2"
    ) {
      stats.modified++;
    }
  }

  return stats;
}

/** Parse the `# branch.ab +<ahead> -<behind>` porcelain-v2 header. */
function parseAheadBehindV2(output: string): Pick<GitStatus, "ahead" | "behind"> {
  const match = output.match(/^# branch\.ab \+(\d+) -(\d+)/m);
  const ahead = match?.[1];
  const behind = match?.[2];
  if (ahead === undefined || behind === undefined) {
    return { ahead: 0, behind: 0 };
  }

  return {
    ahead: Number.parseInt(ahead, 10) || 0,
    behind: Number.parseInt(behind, 10) || 0,
  };
}

/**
 * The identity of one Git-status reading, plus the directory to run `git` in.
 *
 * Everything but `cwd` is what makes two reads the same reading: the entry is keyed on the
 * worktree and its Git directory, so every subdirectory of one worktree shares one entry, and a
 * linked worktree keeps its own.
 */
type GitStatusInput = ChosenRepository;

/**
 * The reading input for a chosen repository, or null when there is none or it is not Git.
 *
 * Choosing the repository belongs to `src/workspace/repository.ts`; what this function adds is the
 * one Git-specific refusal: a Jujutsu workspace has a root and a branch but no `git status` to
 * read, so it is not a Git-status reading at all. The chosen repository's `cwd` is already
 * absolute, so the input carries, and a detached refresh is handed, an absolute directory.
 */
export function gitStatusInput(repository: ChosenRepository | null): GitStatusInput | null {
  return repository?.kind === "git" ? repository : null;
}

/**
 * Working-tree status as a fenced `ReadingDefinition`.
 *
 * The store owns claims, publication, pruning, paths and modes; what is left here is the part
 * that is actually about Git: which repository an entry describes, what makes it stale, and how
 * to collect it. `AGENT_STATUSBAR_GIT_CACHE_TTL_MS` is read through `cacheTtlMs`, the one function that
 * decides freshness, and the 30 s `staleMs` is the bound on how old a reading may be and
 * still render at all. Its name and owner TTL are its declaration in the store's `READINGS`.
 */
export function gitStatusReading(
  runtime: PlatformRuntime,
): FencedReadingDefinition<GitStatus, GitStatusInput> {
  const { name, ownerTtlMs } = READINGS.gitStatus;
  return {
    name,
    ownerTtlMs,
    version: 1,
    key: (input) => JSON.stringify([input.worktreeRoot, input.gitDir]),
    decode: (raw) => (isGitStatus(raw) ? raw : null),
    freshness: {
      ttlMs: cacheTtlMs(runtime),
      staleMs: MAX_STALE_MS,
      fingerprint: (input) => JSON.stringify(repositoryFingerprint(input, runtime)),
    },
    collect: (input, collectRuntime) => {
      // A handed-off input is argv, not evidence. Re-choose the repository from its `cwd` and
      // refuse when the answer is not the repository whose entry this collection would publish
      // into. The store's own claim check cannot see that far.
      const rediscovered = gitStatusInput(chooseRepository(input.cwd, collectRuntime));
      if (!rediscovered || !sameRepository(rediscovered, input)) {
        return null;
      }
      return collectGitStatusExactly(rediscovered.cwd, collectRuntime);
    },
    inline: {
      attemptWithinMs: INLINE_ATTEMPT_WITHIN_MS,
      // The input is this render's own chosen repository, so there is no handoff to re-check.
      collect: (input, collectRuntime) =>
        collectGitStatusExactly(input.cwd, collectRuntime, INLINE_LIMIT_MS),
    },
  };
}

/**
 * Read status for the render's repository: the cached one while it is fresh, else one collected now
 * within `INLINE_LIMIT_MS`. In a repository too slow for that, the store starts a detached refresh
 * and this answers with the last status, or with none on a cold entry.
 *
 * `repository` is the render's chosen repository (`CollectorContext.repository`): no repository,
 * or a Jujutsu workspace with no Git, is no status. `readingStore` is the render's store accessor
 * (`CollectorContext.readingStore`). It is called only once a cached read is certain, so the
 * TTL-zero escape and a render with no Git repository build no store and resolve no cache root.
 */
export function readGitStatus(
  repository: ChosenRepository | null,
  runtime: PlatformRuntime,
  readingStore: () => ReadingStore,
): GitStatus | null {
  const input = gitStatusInput(repository);
  if (!input) {
    return null;
  }

  // The escape hatch is read where freshness is decided, and means exactly what it says: collect
  // in this process, touching no store, no claim, no child, and no disk. Everything below this
  // line is the cached path, so nothing below it can run when the TTL is zero.
  const ttlMs = cacheTtlMs(runtime);
  if (ttlMs === 0) {
    return collectGitStatusExactly(input.cwd, runtime);
  }

  return readingStore().open(gitStatusReading(runtime)).current(input) ?? null;
}

/**
 * Exact status, collected now, with no cache of any kind between the caller and `git`.
 *
 * This is the path `AGENT_STATUSBAR_GIT_CACHE_TTL_MS=0` takes and the collection a detached refresh
 * performs, and with `INLINE_LIMIT_MS` the one a render performs; it is exported so a diagnostic can
 * measure Git itself without a reading in the way.
 * Fail-soft: a git failure or a run past `limitMs` is null, never a throw. A relative `cwd` is resolved by
 * `resolveDirectory`, so `git -C` is never left to the host process's directory.
 */
export function collectGitStatusExactly(
  cwd: string,
  runtime: PlatformRuntime,
  limitMs = EXACT_LIMIT_MS,
): GitStatus | null {
  try {
    return collectGitStatus(resolveDirectory(cwd, runtime), runtime, limitMs);
  } catch {
    return null;
  }
}

function collectGitStatus(
  cwd: string,
  runtime: PlatformRuntime,
  limitMs: number,
): GitStatus | null {
  // `--no-optional-locks` keeps a HUD refresh from contending with an interactive git command.
  // The store fingerprints before collecting, so it is also what keeps that fingerprint valid:
  // without it `git status` may refresh `index`, the stored fingerprint would never match, and
  // every render would read stale.
  // `core.quotePath=false` stops non-ASCII paths coming back as escapes.
  const porcelain = runtime.execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "core.quotePath=false",
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "--branch",
    ],
    { timeoutMs: limitMs },
  );

  // null means timeout or non-zero exit (process killed or error); don't cache partial output.
  if (porcelain === null) {
    return null;
  }

  // V2 always includes branch.oid inside a repository, including for a clean tree. An empty
  // or incomplete result therefore means not-a-repository (or a swallowed git failure).
  if (!porcelain.match(/^# branch\.oid /m)) {
    return null;
  }

  const stats = parsePorcelainV2(porcelain);
  const isDirty = porcelain.split("\n").some((line) => line.length > 0 && !line.startsWith("# "));

  // No upstream configured is the common case on a fresh branch, and omits branch.ab.
  const { ahead, behind } = parseAheadBehindV2(porcelain);

  return { isDirty, ahead, behind, stats };
}

function cacheTtlMs(runtime: PlatformRuntime): number {
  const configured = runtime.env("AGENT_STATUSBAR_GIT_CACHE_TTL_MS");
  if (configured === undefined) {
    return DEFAULT_CACHE_TTL_MS;
  }
  if (!/^\d+$/.test(configured)) {
    return DEFAULT_CACHE_TTL_MS;
  }
  const parsed = Number(configured);
  return Number.isSafeInteger(parsed) ? parsed : DEFAULT_CACHE_TTL_MS;
}

function repositoryFingerprint(
  identity: RepositoryIdentity,
  runtime: PlatformRuntime,
): RepositoryFingerprint {
  const headPath = path.join(identity.gitDir, "HEAD");
  const headContent = safeRead(headPath, runtime);
  const targetRef = safeTargetRef(headContent);
  const targetRefPaths = targetRef
    ? identity.gitDir === identity.commonDir
      ? [path.join(identity.gitDir, targetRef)]
      : [path.join(identity.gitDir, targetRef), path.join(identity.commonDir, targetRef)]
    : [];

  return {
    headContent,
    targetRef,
    targetRefFiles: targetRefPaths.map((refPath) => ({
      path: refPath,
      content: safeRead(refPath, runtime),
      stat: statMarker(refPath, runtime),
    })),
    markers: {
      index: statMarker(path.join(identity.gitDir, "index"), runtime),
      head: statMarker(headPath, runtime),
      packedRefs: statMarker(path.join(identity.commonDir, "packed-refs"), runtime),
      fetchHead: statMarker(path.join(identity.commonDir, "FETCH_HEAD"), runtime),
      commondir: statMarker(path.join(identity.gitDir, "commondir"), runtime),
      // Per-worktree config lives in `$GIT_DIR/config.worktree`: a linked worktree's own gitdir,
      // which for the main worktree is the common dir.
      configWorktree: statMarker(path.join(identity.gitDir, "config.worktree"), runtime),
      entry: statMarker(identity.entry, runtime),
    },
  };
}

function safeTargetRef(headContent: string | null): string | null {
  const match = headContent?.match(/^ref:\s*(\S+)\s*$/);
  const target = match?.[1];
  if (!target || !target.startsWith("refs/") || target.includes("\\")) {
    return null;
  }
  // The one traversal guard. An empty, `.` or `..` component is refused, which also refuses the
  // trailing slash `path.posix.normalize` would keep; a dotted name like `release-1.2` is fine.
  const components = target.split("/");
  if (components.some((component) => !component || component === "." || component === "..")) {
    return null;
  }
  return target;
}

function isGitStatus(value: unknown): value is GitStatus {
  if (!isPlainObject(value) || typeof value.isDirty !== "boolean") {
    return false;
  }
  if (!nonnegativeInteger(value.ahead) || !nonnegativeInteger(value.behind)) {
    return false;
  }
  const stats = value.stats;
  return (
    isPlainObject(stats) &&
    nonnegativeInteger(stats.modified) &&
    nonnegativeInteger(stats.added) &&
    nonnegativeInteger(stats.deleted) &&
    nonnegativeInteger(stats.untracked)
  );
}

function nonnegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function statMarker(filePath: string, runtime: PlatformRuntime): StatMarker | null {
  const stat = safeStat(filePath, runtime);
  if (!stat) {
    return null;
  }
  return {
    kind: stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other",
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  };
}
