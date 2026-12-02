import path from "node:path";
import { safeRead } from "../platform/fsHelpers";
import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { chooseRepository } from "./repository";
import type { RepositoryCandidates, RepositoryIdentity } from "./repository";
import { sanitizeDisplayText } from "../text/sanitize";

/** Most columns a branch name may take once sanitized */
export const BRANCH_NAME_MAX_COLUMNS = 80;

/** Standard Git abbreviated commit SHA length */
const SHORT_COMMIT_SHA_LENGTH = 7;

/**
 * The payload fields a branch is resolved from. Only the `RepositoryCandidates` choose anything;
 * `gitWorktree` is Claude's display name for a worktree, not a path, and is never probed.
 */
export interface GitPayloadCandidate extends RepositoryCandidates {
  readonly workspace?: {
    readonly currentDir?: string;
    readonly projectDir?: string;
    readonly gitWorktree?: string;
  };
}

/**
 * The branch for a payload: {@link branchOf} the repository {@link chooseRepository} picks from it,
 * so this is the branch of the repository the render is about.
 */
export function resolveBranch(
  input: GitPayloadCandidate,
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): string {
  return branchOf(chooseRepository(input, runtime), runtime);
}

/**
 * The branch the render shows for its chosen repository: the repository's own branch, sanitized,
 * else the `AGENT_STATUSBAR_GIT_BRANCH` override.
 *
 * A branch that sanitizes to empty does not send the search to another candidate's repository:
 * the render has one repository, and the status beside this branch describes it.
 */
export function branchOf(
  repository: RepositoryIdentity | null,
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): string {
  const branch = repository ? sanitizeBranch(branchFromRepository(repository, runtime)) : "";
  return branch !== "" ? branch : resolveEnvBranch(runtime);
}

function resolveEnvBranch(runtime: PlatformRuntime): string {
  return sanitizeBranch(runtime.env("AGENT_STATUSBAR_GIT_BRANCH") ?? "");
}

/**
 * A branch name made safe to print: terminal escape sequences, C0/C1 controls and bidi controls
 * removed, trimmed, and capped at {@link BRANCH_NAME_MAX_COLUMNS} columns. Any other character
 * git allows in a ref name is kept.
 */
function sanitizeBranch(raw: string): string {
  return sanitizeDisplayText(raw, {
    mode: "strip",
    maxLength: BRANCH_NAME_MAX_COLUMNS,
  });
}

/**
 * The branch `HEAD` names in this repository, or the empty string.
 *
 * Finding the repository is `src/workspace/repository.ts`'s job, not this module's: once a working
 * tree is identified there is exactly one HEAD to read, and a Jujutsu workspace names itself.
 */
function branchFromRepository(identity: RepositoryIdentity, runtime: PlatformRuntime): string {
  if (identity.kind === "jj") {
    return "jj";
  }
  const raw = safeRead(path.join(identity.gitDir, "HEAD"), runtime);
  return raw === null ? "" : parseHEAD(raw.trim());
}

function parseHEAD(head: string): string {
  if (head.startsWith("ref:")) {
    const ref = head.slice("ref:".length).trim();
    if (ref.startsWith("refs/heads/")) {
      return ref.slice("refs/heads/".length);
    }
    return path.basename(ref);
  }
  if (head.length > SHORT_COMMIT_SHA_LENGTH) {
    return head.slice(0, SHORT_COMMIT_SHA_LENGTH);
  }
  return head;
}
