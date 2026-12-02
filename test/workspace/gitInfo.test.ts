import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { columns } from "../../src/text/ansi";
import { BRANCH_NAME_MAX_COLUMNS, resolveBranch } from "../../src/workspace/gitInfo";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";

const tempDirs: Array<string> = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("branch from HEAD ref", () => {
  const repo = tempDir();
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");

  expect(resolveBranch({ cwd: repo })).toBe("main");
});

test("branch from HEAD ref with subdirectories (slash)", () => {
  const repo = tempDir();
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/feature/cool-stuff\n");

  expect(resolveBranch({ cwd: repo })).toBe("feature/cool-stuff");
});

test("detached HEAD and parent traversal", () => {
  const repo = tempDir();
  const child = path.join(repo, "a", "b");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(child, { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "abcdef1234567890\n");

  expect(resolveBranch({ cwd: child })).toBe("abcdef1");
});

test("branch from gitdir file", () => {
  const repo = tempDir();
  const gitDir = path.join(tempDir(), "actual-git-dir");
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(repo, ".git"), `gitdir: ${gitDir}\n`);
  fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/worktree-main\n");

  expect(resolveBranch({ cwd: repo })).toBe("worktree-main");
});

test("missing git dir returns empty branch", () => {
  expect(resolveBranch({ cwd: tempDir() })).toBe("");
});

test("branch returns empty string when .git directory has no HEAD file", () => {
  const repo = tempDir();
  fs.mkdirSync(path.join(repo, ".git"));
  expect(resolveBranch({ cwd: repo })).toBe("");
});

test("branch parses non-heads refs", () => {
  const repo = tempDir();
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/tags/v1.0.0\n");
  expect(resolveBranch({ cwd: repo })).toBe("v1.0.0");
});

test("gitinfo branch handles relative gitdirs, malformed files, and short commit hashes", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-test-git-"));
  try {
    // Relative gitdir file (.git -> relative path)
    const workDir = path.join(tmpDir, "worktree");
    const realGitDir = path.join(tmpDir, "realgit");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(realGitDir, { recursive: true });
    fs.writeFileSync(path.join(realGitDir, "HEAD"), "ref: refs/heads/feature/relative-test\n");

    const relPath = path.relative(workDir, realGitDir);
    fs.writeFileSync(path.join(workDir, ".git"), `gitdir: ${relPath}\n`);

    expect(resolveBranch({ cwd: workDir })).toBe("feature/relative-test");

    // Short commit hash HEAD (< 7 characters)
    fs.writeFileSync(path.join(realGitDir, "HEAD"), "abc\n");
    expect(resolveBranch({ cwd: workDir })).toBe("abc");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("resolveBranch reads each payload directory field, and never gitWorktree", () => {
  const repo = tempDir();
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/feature/polymorphic\n");

  expect(resolveBranch({ workspace: { currentDir: repo } })).toBe("feature/polymorphic");

  // Claude documents workspace.gitWorktree as a display name, not a filesystem path.
  expect(
    resolveBranch(
      { workspace: { gitWorktree: repo } },
      new MockPlatformRuntime({ cwd: "/outside" }),
    ),
  ).toBe("");

  expect(resolveBranch({ cwd: repo })).toBe("feature/polymorphic");

  expect(resolveBranch({ workspace: { projectDir: repo } })).toBe("feature/polymorphic");
});

test("resolveBranch never takes the process directory's branch for a payload cwd sharing its basename", () => {
  // The process directory is a repository named `agent-statusbar`; the payload's directories are
  // a different `agent-statusbar` that is no repository at all. Matching by basename alone would hand
  // the payload the process directory's branch.
  const runtime = new MockPlatformRuntime({ cwd: "/process/agent-statusbar" });
  mockRepo(runtime, "/process/agent-statusbar", "process-branch");
  runtime.mkdirSync("/elsewhere/agent-statusbar", { recursive: true });

  expect(resolveBranch({ cwd: "/elsewhere/agent-statusbar" }, runtime)).toBe("");
  expect(
    resolveBranch(
      {
        cwd: "/elsewhere/agent-statusbar",
        workspace: { currentDir: "/elsewhere/agent-statusbar" },
      },
      runtime,
    ),
  ).toBe("");
  // A bare relative basename is a path under `runtime.cwd()`, which does not exist here.
  expect(resolveBranch({ cwd: "agent-statusbar" }, runtime)).toBe("");
});

test("resolveBranch checks a candidate directory with one stat", () => {
  // The stat answers both "is it there" and "is it a directory".
  const runtime = new MockPlatformRuntime({
    cwd: "/work",
    env: { AGENT_STATUSBAR_GIT_BRANCH: "env-branch" },
  });
  mockRepo(runtime, "/work/repo", "stat-only");
  runtime.writeFileSync("/work/file.txt", "not a directory");
  const statted: Array<string> = [];
  const statSync = runtime.statSync.bind(runtime);
  runtime.statSync = (filePath) => {
    statted.push(filePath);
    return statSync(filePath);
  };

  expect(resolveBranch({ cwd: "/work/repo" }, runtime)).toBe("stat-only");
  // Absent and not-a-directory candidates are skipped, so the environment fallback is what remains.
  const skipped = ["/work/missing", "/work/file.txt", "/work/file.txt/below"];
  expect(
    resolveBranch(
      {
        workspace: { currentDir: skipped[0], projectDir: skipped[1] },
        cwd: skipped[2],
      },
      runtime,
    ),
  ).toBe("env-branch");
  for (const candidate of skipped) {
    expect({ candidate, stats: statted.filter((p) => p === candidate).length }).toEqual({
      candidate,
      stats: 1,
    });
  }
});

test("resolveBranch skips a file candidate inside one repository for a directory in another", () => {
  // Discovery from a file path walks up to the repository holding it, so a check that only
  // asked "is something there" would hand back X's branch for a candidate that is not a directory.
  const runtime = new MockPlatformRuntime({ cwd: "/work" });
  mockRepo(runtime, "/work/x", "x-branch");
  runtime.writeFileSync("/work/x/file.txt", "not a directory");
  mockRepo(runtime, "/work/y", "y-branch");

  expect(
    resolveBranch({ workspace: { currentDir: "/work/x/file.txt" }, cwd: "/work/y" }, runtime),
  ).toBe("y-branch");
});

/** A mock repository at `dir` whose HEAD names `branch`. */
function mockRepo(runtime: MockPlatformRuntime, dir: string, branch: string): void {
  runtime.mkdirSync(dir);
  runtime.mkdirSync(path.join(dir, ".git"));
  runtime.writeFileSync(path.join(dir, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
}

const CONTROL_ONLY_BRANCH = "\u0001\u0007\u009b\u202E";

const LEGAL_BRANCHES = ["fix#42", "user@x", "feat/\u00FCber", "valid-feature/branch_1.0"];

test.each(LEGAL_BRANCHES)("resolveBranch renders the legal HEAD branch %p unchanged", (branch) => {
  const runtime = new MockPlatformRuntime();
  mockRepo(runtime, "/repo", branch);
  expect(resolveBranch({ cwd: "/repo" }, runtime)).toBe(branch);
});

test("resolveBranch keeps inner spaces in a branch rather than blanking it", () => {
  const runtime = new MockPlatformRuntime({
    env: { AGENT_STATUSBAR_GIT_BRANCH: "  branch with spaces  " },
  });
  expect(resolveBranch({ cwd: "/not-a-repo" }, runtime)).toBe("branch with spaces");
});

test("resolveBranch caps a branch name longer than the limit instead of rejecting it", () => {
  const long = "feature/" + "a".repeat(112);
  expect(long).toHaveLength(120);
  const runtime = new MockPlatformRuntime();
  mockRepo(runtime, "/repo", long);
  const branch = resolveBranch({ cwd: "/repo" }, runtime);
  expect(columns(branch)).toBe(BRANCH_NAME_MAX_COLUMNS);
  expect(long.startsWith(branch)).toBe(true);
});

test("resolveBranch strips escape sequences, C0/C1 controls and bidi controls from a branch", () => {
  const runtime = new MockPlatformRuntime({
    env: {
      AGENT_STATUSBAR_GIT_BRANCH: "\u001b[31mfe\u0000at\u0085/\u202Eev\u2066il\u001b]0;title\u0007",
    },
  });
  expect(resolveBranch({ cwd: "/not-a-repo" }, runtime)).toBe("feat/evil");
});

test("resolveBranch never takes another candidate's branch when the chosen repository's sanitizes to empty", () => {
  // The render has one repository, the first candidate inside one, and the status beside
  // the branch describes it. A blank branch there is the override's to fill, not the project's.
  const runtime = new MockPlatformRuntime({ cwd: "/elsewhere" });
  mockRepo(runtime, "/control", CONTROL_ONLY_BRANCH);
  mockRepo(runtime, "/project", "main");
  expect(
    resolveBranch({ workspace: { currentDir: "/control", projectDir: "/project" } }, runtime),
  ).toBe("");
});

test("resolveBranch falls through to AGENT_STATUSBAR_GIT_BRANCH when every path sanitizes to empty", () => {
  const runtime = new MockPlatformRuntime({
    cwd: "/elsewhere",
    env: { AGENT_STATUSBAR_GIT_BRANCH: "env-branch" },
  });
  mockRepo(runtime, "/control", CONTROL_ONLY_BRANCH);
  expect(resolveBranch({ workspace: { currentDir: "/control" } }, runtime)).toBe("env-branch");
});

test("resolveBranch does not fall through to the process working directory when a path sanitizes to empty", () => {
  const runtime = new MockPlatformRuntime({ cwd: "/process" });
  mockRepo(runtime, "/control", CONTROL_ONLY_BRANCH);
  mockRepo(runtime, "/process", "process-branch");
  expect(resolveBranch({ workspace: { currentDir: "/control" } }, runtime)).toBe("");
});

test("resolveBranch goes from an empty payload to AGENT_STATUSBAR_GIT_BRANCH, never the process directory", () => {
  const withEnv = new MockPlatformRuntime({
    cwd: "/process",
    env: { AGENT_STATUSBAR_GIT_BRANCH: "env-branch" },
  });
  mockRepo(withEnv, "/process", "process-branch");
  expect(resolveBranch({}, withEnv)).toBe("env-branch");

  const withoutEnv = new MockPlatformRuntime({ cwd: "/process" });
  mockRepo(withoutEnv, "/process", "process-branch");
  expect(resolveBranch({}, withoutEnv)).toBe("");
});
