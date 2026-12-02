/**
 * One repository identity, one bounded walk, one choice per render.
 */

import { describe, expect, test } from "bun:test";
import path from "node:path";
import { resolveBranch } from "../../src/workspace/gitInfo";
import { gitStatusInput } from "../../src/workspace/gitStatus";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import {
  chooseRepository,
  discoverRepository,
  memoizeChosenRepository,
  sameRepository,
} from "../../src/workspace/repository";

/** A `MockPlatformRuntime` holding a Git repository at `root`, with `HEAD` naming `branch`. */
function gitRepositoryAt(root: string, branch = "main"): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime();
  runtime.mkdirSync(root, { recursive: true });
  runtime.mkdirSync(path.join(root, ".git"), { recursive: true });
  runtime.writeFileSync(path.join(root, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
  return runtime;
}

/** `root/a/b/.../n`, `depth` components below `root`. */
function descend(root: string, depth: number): string {
  return path.join(root, ...Array.from({ length: depth }, (_, index) => `d${index}`));
}

describe("discoverRepository", () => {
  test("finds a repository at the deepest ancestor the cap admits, and not one past it", () => {
    // The walk examines eight directories, the starting one first, so it reaches seven ancestors
    // above it.
    const near = gitRepositoryAt("/repo");
    expect(discoverRepository(descend("/repo", 7), near)?.worktreeRoot).toBe("/repo");

    const far = gitRepositoryAt("/repo");
    expect(discoverRepository(descend("/repo", 8), far)).toBeNull();
  });

  test("a `.git` file is followed to its Git directory, and its common directory resolved", () => {
    const runtime = new MockPlatformRuntime();
    runtime.mkdirSync("/main/.git/worktrees/wt", { recursive: true });
    runtime.writeFileSync("/main/.git/worktrees/wt/commondir", "../..\n");
    runtime.writeFileSync("/wt/.git", "gitdir: /main/.git/worktrees/wt\n");

    expect(discoverRepository("/wt", runtime)).toEqual({
      kind: "git",
      worktreeRoot: "/wt",
      gitDir: "/main/.git/worktrees/wt",
      commonDir: "/main/.git",
      entry: "/wt/.git",
    });
  });

  test("a Jujutsu workspace is a repository, and Git is preferred where both are present", () => {
    const jj = new MockPlatformRuntime();
    jj.mkdirSync("/jj/.jj", { recursive: true });
    jj.mkdirSync("/jj/src", { recursive: true });
    expect(discoverRepository("/jj/src", jj)).toMatchObject({ kind: "jj", worktreeRoot: "/jj" });
    // The branch reading names it; the Git-status reading refuses it, because there is no
    // `git status` to run in a workspace with no colocated Git repository.
    expect(resolveBranch({ cwd: "/jj/src" }, jj)).toBe("jj");
    expect(gitStatusInput(chooseRepository("/jj/src", jj))).toBeNull();

    const colocated = gitRepositoryAt("/both", "trunk");
    colocated.mkdirSync("/both/.jj", { recursive: true });
    expect(discoverRepository("/both", colocated)?.kind).toBe("git");
    expect(resolveBranch({ cwd: "/both" }, colocated)).toBe("trunk");
  });

  test("a malformed `.git` file identifies nothing and the walk continues", () => {
    const runtime = gitRepositoryAt("/repo");
    runtime.writeFileSync("/repo/nested/.git", "not-a-gitdir-line");
    expect(discoverRepository("/repo/nested", runtime)?.worktreeRoot).toBe("/repo");
  });

  test("a relative directory is relative to runtime.cwd(), never the host's directory", () => {
    // The mock filesystem holds nothing at the host's directory, so only a walk that starts from
    // the injected runtime's cwd can find this repository.
    const runtime = gitRepositoryAt("/repo");
    runtime.mkdirSync("/repo/src", { recursive: true });
    runtime.setCwd("/repo");

    expect(discoverRepository(".", runtime)?.worktreeRoot).toBe("/repo");
    expect(discoverRepository("src", runtime)?.worktreeRoot).toBe("/repo");
    // The chosen repository, and so the Git-status input, carries the resolved directory, which
    // is what a detached refresh is handed and what `git -C` runs in.
    expect(chooseRepository("src", runtime)?.cwd).toBe("/repo/src");
    expect(gitStatusInput(chooseRepository("src", runtime))?.cwd).toBe("/repo/src");
    expect(chooseRepository({ cwd: "." }, runtime)).toEqual({
      cwd: "/repo",
      ...discoverRepository(".", runtime)!,
    });
  });
});

describe("chooseRepository", () => {
  test("the first candidate inside a repository wins, in current, cwd, project order", () => {
    const runtime = gitRepositoryAt("/project", "project-branch");
    runtime.mkdirSync("/a", { recursive: true });
    runtime.mkdirSync(path.join("/a", ".git"), { recursive: true });
    runtime.mkdirSync("/outside", { recursive: true });

    // Outside any repository, the project directory is the render's repository.
    expect(
      chooseRepository(
        { cwd: "/outside", workspace: { currentDir: "/outside", projectDir: "/project" } },
        runtime,
      )?.worktreeRoot,
    ).toBe("/project");
    // Inside one, the current directory's repository wins over the project's.
    expect(
      chooseRepository({ workspace: { currentDir: "/a", projectDir: "/project" } }, runtime)
        ?.worktreeRoot,
    ).toBe("/a");
    // `cwd` comes before the project directory.
    expect(
      chooseRepository({ cwd: "/a", workspace: { projectDir: "/project" } }, runtime)?.worktreeRoot,
    ).toBe("/a");
    // No candidate inside a repository is no repository, never the process directory's.
    runtime.setCwd("/project");
    expect(chooseRepository({ cwd: "/outside" }, runtime)).toBeNull();
    expect(chooseRepository({}, runtime)).toBeNull();
  });

  test("the render's memo chooses on first call, once, and not before", () => {
    const runtime = gitRepositoryAt("/repo");
    const statted: Array<string> = [];
    const statSync = runtime.statSync.bind(runtime);
    runtime.statSync = (filePath) => {
      statted.push(filePath);
      return statSync(filePath);
    };

    const repository = memoizeChosenRepository({ cwd: "/repo" }, runtime);
    expect(statted).toEqual([]);
    const first = repository();
    expect(first?.worktreeRoot).toBe("/repo");
    const afterFirst = statted.length;
    expect(repository()).toBe(first);
    expect(statted).toHaveLength(afterFirst);

    // A render with no repository remembers that too.
    const none = memoizeChosenRepository({ cwd: "/nowhere" }, runtime);
    expect(none()).toBeNull();
    const afterNone = statted.length;
    expect(none()).toBeNull();
    expect(statted).toHaveLength(afterNone);
  });
});

describe("sameRepository", () => {
  test("every field participates, because it backs the forged-handoff guard", () => {
    const base = {
      kind: "git" as const,
      worktreeRoot: "/repo",
      gitDir: "/repo/.git",
      commonDir: "/repo/.git",
      entry: "/repo/.git",
    };
    expect(sameRepository(base, { ...base })).toBe(true);
    for (const field of ["kind", "worktreeRoot", "gitDir", "commonDir", "entry"] as const) {
      expect(sameRepository(base, { ...base, [field]: "other" })).toBe(false);
    }
  });
});
