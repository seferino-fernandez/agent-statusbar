import { expect, test, describe } from "bun:test";
import { execFileSync as nodeExecFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BunRuntimeAdapter } from "../../src/platform/platformRuntime";
import type {
  ExecFileSyncOptions,
  PlatformRuntime,
  WriteFileSyncOptions,
} from "../../src/platform/platformRuntime";
import type { ReadingStore } from "../../src/readings/registry";
import { memoizeReadingStore } from "../../src/readings/store";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { collectGitStatusExactly, readGitStatus } from "../../src/workspace/gitStatus";
import type { GitStatus } from "../../src/workspace/gitStatus";
import { RefreshCommand } from "../../src/commands/refresh";
import { chooseRepository } from "../../src/workspace/repository";
import { outrunInlineGit, publishGitStatus } from "../helpers/readings";

const CWD = "/repo";

/** The accessor the registry hands a collector, on the runtime's clock at the call: one render. */
function renderStore(runtime: PlatformRuntime): () => ReadingStore {
  return memoizeReadingStore(runtime, runtime.now());
}

/** MockPlatformRuntime keys exec responses by the whole "command args..." string. */
function runtimeWith(responses: Record<string, string>): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime();
  for (const [key, value] of Object.entries(responses)) {
    runtime.setExecResponse(key, value);
  }
  return runtime;
}

const STATUS_CMD =
  "git -C /repo -c core.quotePath=false --no-optional-locks status --porcelain=v2 --branch";
const V2_HEADERS = "# branch.oid 0123456789012345678901234567890123456789\n# branch.head main";

function v2Status(
  entries: Array<string> = [],
  divergence?: { ahead: number; behind: number },
): string {
  const headers = [V2_HEADERS];
  if (divergence) {
    headers.push(
      "# branch.upstream origin/main",
      `# branch.ab +${divergence.ahead} -${divergence.behind}`,
    );
  }
  return [...headers, ...entries].join("\n") + "\n";
}

/** Exact collection over one mocked `git status` reply: the header lines, then `entries`. */
function collectFrom(entries: Array<string>, divergence?: { ahead: number; behind: number }) {
  return collectGitStatusExactly(CWD, runtimeWith({ [STATUS_CMD]: v2Status(entries, divergence) }));
}

describe("file counts from porcelain v2", () => {
  test("classifies each status code once", () => {
    expect(
      collectFrom([
        "1 .M N... 100644 100644 100644 abc abc src/a.ts", // modified in worktree
        "1 M. N... 100644 100644 100644 abc abc src/b.ts", // modified in index
        "1 A. N... 000000 100644 100644 000 abc src/c.ts", // added
        "1 .D N... 100644 100644 000000 abc abc src/d.ts", // deleted in worktree
        "1 D. N... 100644 000000 000000 abc 000 src/e.ts", // deleted in index
        "? src/f.ts", // untracked
        "1 .T N... 100644 100644 120000 abc abc src/g.ts", // typechange in worktree
        "1 T. N... 100644 120000 120000 abc abc src/h.ts", // typechange in index
        "1 .A N... 000000 000000 100644 000 000 src/i.ts", // intent to add
      ])?.stats,
    ).toEqual({ modified: 4, added: 2, deleted: 2, untracked: 1 });
  });

  test("renames and copies count as modifications", () => {
    expect(
      collectFrom([
        "2 R. N... 100644 100644 100644 abc abc R100 new name.ts\told name.ts",
        "2 C. N... 100644 100644 100644 abc abc C100 b.ts\ta.ts",
      ])?.stats,
    ).toEqual({
      modified: 2,
      added: 0,
      deleted: 0,
      untracked: 0,
    });
  });

  test("a deletion outranks a modification on the other side", () => {
    // "MD" is modified in the index and deleted in the worktree: the file is gone.
    expect(collectFrom(["1 MD N... 100644 100644 000000 abc abc gone.ts"])?.stats).toEqual({
      modified: 0,
      added: 0,
      deleted: 1,
      untracked: 0,
    });

    // V1 precedence checks index-A before deletion on either side, so "AD" remains added.
    expect(
      collectFrom(["1 AD N... 000000 100644 000000 000 abc staged-then-deleted.ts"])?.stats,
    ).toEqual({
      modified: 0,
      added: 1,
      deleted: 0,
      untracked: 0,
    });

    // "TD" is a typechange in the index and deleted in the worktree: the file is gone.
    expect(collectFrom(["1 TD N... 100644 120000 000000 abc abc gone-link.ts"])?.stats).toEqual({
      modified: 0,
      added: 0,
      deleted: 1,
      untracked: 0,
    });
  });

  test("truncated lines are ignored rather than miscounted", () => {
    // "1 .M" has both status letters but no space after them.
    expect(collectFrom(["1 M", "1 .M", "", "?"])?.stats).toEqual({
      modified: 0,
      added: 0,
      deleted: 0,
      untracked: 0,
    });
  });

  test("unmerged entries count as modified", () => {
    expect(
      collectFrom(["u UU N... 100644 100644 100644 100644 abc def ghi conflict.ts"])?.stats,
    ).toEqual({
      modified: 1,
      added: 0,
      deleted: 0,
      untracked: 0,
    });
  });
});

describe("ahead and behind from porcelain v2", () => {
  test("reads counts of more than one digit", () => {
    expect(collectFrom([], { ahead: 12, behind: 34 })).toMatchObject({ ahead: 12, behind: 34 });
  });

  test("an untracked path containing the header text is not the header", () => {
    expect(collectFrom(["? x # branch.ab +1 -2"])).toMatchObject({ ahead: 0, behind: 0 });
  });

  test("no upstream produces zeroes rather than NaN", () => {
    expect(collectFrom([])).toMatchObject({ ahead: 0, behind: 0 });
    expect(collectFrom(["# branch.ab +a -b"])).toMatchObject({ ahead: 0, behind: 0 });
    expect(collectFrom(["garbage"])).toMatchObject({ ahead: 0, behind: 0 });
  });
});

describe("exact collection", () => {
  test("reports a dirty tree with counts and divergence", () => {
    const runtime = runtimeWith({
      [STATUS_CMD]: v2Status(["1 .M N... 100644 100644 100644 abc abc src/a.ts", "? src/new.ts"], {
        ahead: 3,
        behind: 1,
      }),
    });

    expect(collectGitStatusExactly(CWD, runtime)).toEqual({
      isDirty: true,
      ahead: 3,
      behind: 1,
      stats: { modified: 1, added: 0, deleted: 0, untracked: 1 },
    });
  });

  test("a clean repository is reported clean, not absent", () => {
    const runtime = runtimeWith({ [STATUS_CMD]: v2Status() });

    expect(collectGitStatusExactly(CWD, runtime)).toEqual({
      isDirty: false,
      ahead: 0,
      behind: 0,
      stats: { modified: 0, added: 0, deleted: 0, untracked: 0 },
    });
  });

  test("successful output with no branch.oid header is null, not a clean tree", () => {
    expect(collectGitStatusExactly(CWD, runtimeWith({ [STATUS_CMD]: "" }))).toBeNull();
  });

  test("returns null outside a repository", () => {
    // Every git call fails, so all responses are empty.
    expect(collectGitStatusExactly(CWD, runtimeWith({}))).toBeNull();
  });
});

/**
 * A runtime that counts what a render actually costs: Git subprocesses, cache writes, and cache
 * reads under the one store root.
 */
class CacheCountingRuntime extends MockPlatformRuntime {
  execCalls = 0;
  writeCalls = 0;
  cacheReads = 0;

  override execFileSync(
    command: string,
    args: Array<string>,
    options?: ExecFileSyncOptions,
  ): string | null {
    this.execCalls++;
    return super.execFileSync(command, args, options);
  }

  override writeFileSync(filePath: string, data: string, options?: WriteFileSyncOptions): void {
    this.writeCalls++;
    super.writeFileSync(filePath, data, options);
  }

  override readFileSync(filePath: string): string {
    if (filePath.startsWith("/cache/")) {
      this.cacheReads++;
    }
    return super.readFileSync(filePath);
  }

  override readdirSync(directoryPath: string): Array<string> {
    if (directoryPath.startsWith("/cache/")) {
      this.cacheReads++;
    }
    return super.readdirSync(directoryPath);
  }

  resetEffects(): void {
    this.execCalls = 0;
    this.writeCalls = 0;
    this.cacheReads = 0;
  }
}

/** A repository Git answers for at once, so a render collects its status inline. */
function quickRuntime(ttl = "1000"): CacheCountingRuntime {
  const runtime = new CacheCountingRuntime({
    env: {
      AGENT_STATUSBAR_CACHE_DIR: "/cache",
      AGENT_STATUSBAR_GIT_CACHE_TTL_MS: ttl,
    },
  });
  runtime.setNow(new Date(10_000));
  runtime.setArgv(["bun", "/app/src/main.ts", "statusline"]);
  runtime.mkdirSync("/repo", { recursive: true, mode: 0o700 });
  runtime.mkdirSync("/repo/.git", { recursive: true, mode: 0o700 });
  runtime.mkdirSync("/repo/.git/refs/heads", { recursive: true, mode: 0o700 });
  runtime.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/main\n");
  runtime.writeFileSync("/repo/.git/refs/heads/main", "a".repeat(40) + "\n");
  runtime.setExecResponse(STATUS_CMD, v2Status());
  runtime.resetEffects();
  return runtime;
}

/** The same repository, but too slow to ask inline: a render leaves it to the detached child. */
function cacheRuntime(ttl = "1000"): CacheCountingRuntime {
  const runtime = quickRuntime(ttl);
  outrunInlineGit(runtime);
  return runtime;
}

/** A published-then-changed repository, on the mock filesystem or a real one. */
interface FingerprintFixture {
  runtime: PlatformRuntime & {
    execCalls: number;
    resetEffects(): void;
    getBackgroundSpawns(): ReadonlyArray<Array<string>>;
  };
  cwd: string;
  /** Change one fingerprint input, and nothing else. */
  change(): void;
  dispose(): void;
}

/** The main worktree at `/repo`: `setup` runs before the publish, `change` 100 ms after it. */
function mockFingerprintFixture(
  setup: (runtime: CacheCountingRuntime) => void,
  change: (runtime: CacheCountingRuntime) => void,
): FingerprintFixture {
  const runtime = cacheRuntime();
  setup(runtime);
  runtime.resetEffects();
  return {
    runtime,
    cwd: CWD,
    change: () => {
      runtime.setNow(new Date(10_100));
      change(runtime);
    },
    dispose: () => {},
  };
}

/** Write a file's own bytes back, so only its stat moves. */
function rewrite(runtime: PlatformRuntime, filePath: string): void {
  runtime.writeFileSync(filePath, runtime.readFileSync(filePath));
}

/** The reading's directory under the store root, which is where every Git entry lives. */
const GIT_READING_DIR = "/cache/git-status";

/** The single entry container the suite's one repository owns. */
function onlyContainerPath(runtime: MockPlatformRuntime): string {
  // Dot-files are the store's own bookkeeping (the sweep's `.swept` marker), not entries.
  const entries = runtime.readdirSync(GIT_READING_DIR).filter((name) => !name.startsWith("."));
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatch(/^[a-f0-9]{64}$/);
  return path.join(GIT_READING_DIR, entries[0]!);
}

function latestResultPath(
  runtime: MockPlatformRuntime,
  containerPath = onlyContainerPath(runtime),
): string {
  const entries = runtime
    .readdirSync(containerPath)
    .filter((entry) => /^\d+\.[0-9a-f-]{36}\.result\.json$/.test(entry))
    .sort((left, right) => {
      const leftGeneration = BigInt(left.split(".", 1)[0]!);
      const rightGeneration = BigInt(right.split(".", 1)[0]!);
      return leftGeneration < rightGeneration ? -1 : leftGeneration > rightGeneration ? 1 : 0;
    });
  expect(entries.length).toBeGreaterThan(0);
  return path.join(containerPath, entries.at(-1)!);
}

interface Envelope {
  v: number;
  at: number;
  fp?: string;
  value: unknown;
}

/** Rewrite an envelope's status through `change`, keeping everything else it carries. */
function withValue(change: (value: GitStatus) => unknown): (envelope: Envelope) => string {
  return (envelope) => JSON.stringify({ ...envelope, value: change(envelope.value as GitStatus) });
}

/** A `__refresh` handoff: its argv, and the generation, owner and input that argv names. */
interface RefreshHandoff {
  args: Array<string>;
  generation: string;
  owner: string;
  input: unknown;
}

/** The `__refresh` handoff a detached spawn carries, as the receiving command would parse it. */
function refreshHandoff(runtime: MockPlatformRuntime, index = 0): RefreshHandoff {
  const command = runtime.getBackgroundSpawns()[index]!;
  const args = command.slice(command.indexOf("__refresh"));
  const valueAfter = (flag: string): string => {
    const at = args.indexOf(flag);
    expect(at).toBeGreaterThanOrEqual(0);
    return args[at + 1]!;
  };
  return {
    args,
    generation: valueAfter("--generation"),
    owner: valueAfter("--owner"),
    input: JSON.parse(valueAfter("--input")),
  };
}

/** Run one handoff the way the detached child does: through the `__refresh` command. */
async function runHandoff(runtime: MockPlatformRuntime, args: Array<string>): Promise<number> {
  return new RefreshCommand().execute({
    args: args.slice(1),
    runtime,
    stdout: () => {},
    stderr: () => {},
  });
}

describe("Git status as a reading", () => {
  test("a cold render returns immediately and hands the refresh to __refresh git-status", () => {
    const runtime = cacheRuntime();

    expect(readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime))).toBeNull();
    expect(runtime.execCalls).toBe(0);
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);
    expect(runtime.getBackgroundSpawns()[0]?.slice(0, 4)).toEqual([
      "bun",
      "/app/src/main.ts",
      "__refresh",
      "git-status",
    ]);
    const handoff = refreshHandoff(runtime);
    expect(handoff.input).toMatchObject({ cwd: CWD, worktreeRoot: CWD, gitDir: "/repo/.git" });
  });

  test("the handed-off refresh collects and publishes what the next render reads", async () => {
    const runtime = cacheRuntime();
    expect(readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime))).toBeNull();
    runtime.setExecResponse(STATUS_CMD, v2Status(["? handed-off.ts"]));

    expect(await runHandoff(runtime, refreshHandoff(runtime).args)).toBe(0);
    expect(
      readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime))?.stats.untracked,
    ).toBe(1);
  });

  test("a handoff that keeps the claim but swaps the cwd collects nothing", async () => {
    const runtime = cacheRuntime();
    // A second repository, so the swapped cwd resolves to a real but different worktree. The mock
    // records only the directories it is asked to create, so each one the discovery stats is made.
    runtime.mkdirSync("/other", { recursive: true, mode: 0o700 });
    runtime.mkdirSync("/other/.git", { recursive: true, mode: 0o700 });
    runtime.mkdirSync("/other/.git/refs/heads", { recursive: true, mode: 0o700 });
    runtime.writeFileSync("/other/.git/HEAD", "ref: refs/heads/main\n");
    runtime.writeFileSync("/other/.git/refs/heads/main", "b".repeat(40) + "\n");
    runtime.setExecResponse(
      "git -C /other -c core.quotePath=false --no-optional-locks status --porcelain=v2 --branch",
      v2Status(["? elsewhere.ts"]),
    );
    expect(chooseRepository("/other", runtime)).toMatchObject({
      kind: "git",
      worktreeRoot: "/other",
      gitDir: "/other/.git",
    });
    expect(readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime))).toBeNull();

    const handoff = refreshHandoff(runtime);
    const swapped = [...handoff.args];
    swapped[swapped.indexOf("--input") + 1] = JSON.stringify({
      ...(handoff.input as Record<string, unknown>),
      cwd: "/other",
    });

    // The claim is genuine and the entry is the right one - `cwd` is not part of the key. What
    // refuses is the collector re-discovering the repository from that cwd and finding another.
    expect(await runHandoff(runtime, swapped)).toBe(1);
    expect(runtime.getExecCalls()).toEqual([]);
    expect(
      runtime
        .readdirSync(onlyContainerPath(runtime))
        .filter((name) => name.endsWith(".result.json")),
    ).toEqual([]);
    expect(readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime))).toBeNull();
  });

  test("a live detached HEAD is read fresh, without Git and without a refresh", async () => {
    // A rebase, a bisect and `checkout <sha>` all leave a bare SHA in HEAD, with no target ref.
    const runtime = cacheRuntime();
    runtime.writeFileSync("/repo/.git/HEAD", "a".repeat(40) + "\n");
    const expected = await publishGitStatus(CWD, runtime);
    expect(expected).not.toBeNull();
    runtime.setNow(new Date(10_100));
    runtime.resetEffects();

    expect(readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime))).toEqual(
      expected,
    );
    expect(runtime.execCalls).toBe(0);
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);
  });

  /**
   * Every input the fingerprint covers, one row each. A row changes only its own input after a
   * publish; the previous status must still render, and one refresh start. Main-worktree rows run
   * on the mock filesystem; the rows only a linked worktree has run on a real `git worktree add`.
   */
  test.each([
    [
      "the index",
      () =>
        mockFingerprintFixture(
          (runtime) => runtime.writeFileSync("/repo/.git/index", "index\n"),
          (runtime) => rewrite(runtime, "/repo/.git/index"),
        ),
    ],
    [
      "HEAD",
      () =>
        mockFingerprintFixture(
          () => {},
          (runtime) => rewrite(runtime, "/repo/.git/HEAD"),
        ),
    ],
    [
      "the target ref",
      () =>
        mockFingerprintFixture(
          () => {},
          (runtime) => runtime.writeFileSync("/repo/.git/refs/heads/main", "b".repeat(40) + "\n"),
        ),
    ],
    [
      "a dotted target ref",
      () =>
        mockFingerprintFixture(
          (runtime) => {
            runtime.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/release-1.2\n");
            runtime.writeFileSync("/repo/.git/refs/heads/release-1.2", "a".repeat(40) + "\n");
          },
          (runtime) =>
            runtime.writeFileSync("/repo/.git/refs/heads/release-1.2", "b".repeat(40) + "\n"),
        ),
    ],
    [
      "packed-refs",
      () =>
        mockFingerprintFixture(
          (runtime) => runtime.writeFileSync("/repo/.git/packed-refs", "# pack-refs\n"),
          (runtime) => rewrite(runtime, "/repo/.git/packed-refs"),
        ),
    ],
    [
      "FETCH_HEAD",
      () =>
        mockFingerprintFixture(
          (runtime) => runtime.writeFileSync("/repo/.git/FETCH_HEAD", "c".repeat(40) + "\n"),
          (runtime) => rewrite(runtime, "/repo/.git/FETCH_HEAD"),
        ),
    ],
    [
      "config.worktree in the main worktree",
      () =>
        mockFingerprintFixture(
          (runtime) => runtime.writeFileSync("/repo/.git/config.worktree", "[core]\n"),
          (runtime) => rewrite(runtime, "/repo/.git/config.worktree"),
        ),
    ],
    [
      "the worktree entry",
      () =>
        mockFingerprintFixture(
          () => {},
          // The mock re-stamps a directory it is asked to create with an explicit mode.
          (runtime) => runtime.mkdirSync("/repo/.git", { recursive: true, mode: 0o700 }),
        ),
    ],
    [
      "commondir in a linked worktree",
      () =>
        linkedWorktreeFixture((gitDir) => {
          const moved = new Date(1_000_000_000_000);
          fs.utimesSync(path.join(gitDir, "commondir"), moved, moved);
        }),
    ],
    [
      "config.worktree in a linked worktree, under its own gitdir",
      () =>
        linkedWorktreeFixture((_gitDir, linked) => {
          nodeExecFileSync("git", [
            "-C",
            linked,
            "config",
            "--worktree",
            "agent-statusbar.test",
            "on",
          ]);
        }),
    ],
  ] as const)(
    "changing %s after a publish renders the previous status and starts one refresh, without Git",
    async (_label, arrange) => {
      const { runtime, cwd, change, dispose } = arrange();
      try {
        const expected = await publishGitStatus(cwd, runtime);
        expect(expected).not.toBeNull();
        // Unchanged, the entry is fresh: whatever makes it stale below is the change alone.
        runtime.resetEffects();
        expect(
          readGitStatus(chooseRepository(cwd, runtime), runtime, renderStore(runtime)),
        ).toEqual(expected);
        expect(runtime.getBackgroundSpawns()).toHaveLength(0);

        change();
        runtime.resetEffects();
        expect(
          readGitStatus(chooseRepository(cwd, runtime), runtime, renderStore(runtime)),
        ).toEqual(expected);
        expect(runtime.execCalls).toBe(0);
        expect(runtime.getBackgroundSpawns()).toHaveLength(1);
      } finally {
        dispose();
      }
    },
  );

  test("stale status is admitted for no more than thirty seconds", async () => {
    const atBound = cacheRuntime();
    const expected = await publishGitStatus(CWD, atBound);
    atBound.setNow(new Date(40_000));
    expect(readGitStatus(chooseRepository(CWD, atBound), atBound, renderStore(atBound))).toEqual(
      expected,
    );

    const beyondBound = cacheRuntime();
    await publishGitStatus(CWD, beyondBound);
    beyondBound.setNow(new Date(40_001));
    expect(
      readGitStatus(chooseRepository(CWD, beyondBound), beyondBound, renderStore(beyondBound)),
    ).toBeNull();
    expect(beyondBound.getBackgroundSpawns()).toHaveLength(1);
  });

  test("the stale bound also caps a configured TTL longer than thirty seconds", async () => {
    const runtime = cacheRuntime("60000");
    await publishGitStatus(CWD, runtime);
    runtime.setNow(new Date(40_001));

    expect(readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime))).toBeNull();
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);
  });

  test("relative gitdir files use the linked gitdir and common ref content", async () => {
    const runtime = new CacheCountingRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: "/cache" } });
    runtime.setNow(new Date(10_000));
    runtime.setArgv(["bun", "/app/src/main.ts", "statusline"]);
    runtime.mkdirSync("/linked", { recursive: true });
    runtime.writeFileSync("/linked/.git", "gitdir: ../repo/.git/worktrees/linked\n");
    runtime.mkdirSync("/repo/.git/worktrees/linked", { recursive: true });
    runtime.writeFileSync("/repo/.git/worktrees/linked/commondir", "../..\n");
    runtime.writeFileSync("/repo/.git/worktrees/linked/HEAD", "ref: refs/heads/linked\n");
    runtime.mkdirSync("/repo/.git/refs/heads", { recursive: true });
    runtime.writeFileSync("/repo/.git/refs/heads/linked", "c".repeat(40) + "\n");
    runtime.setExecResponse(
      "git -C /linked -c core.quotePath=false --no-optional-locks status --porcelain=v2 --branch",
      v2Status(),
    );
    outrunInlineGit(runtime);
    runtime.resetEffects();

    const expected = await publishGitStatus("/linked", runtime);
    expect(expected?.isDirty).toBe(false);
    const read = () =>
      readGitStatus(chooseRepository("/linked", runtime), runtime, renderStore(runtime));
    expect(read()).toEqual(expected);
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);

    // The branch moves under the common Git directory: the entry is stale, not fresh.
    runtime.setNow(new Date(10_100));
    runtime.writeFileSync("/repo/.git/refs/heads/linked", "d".repeat(40) + "\n");
    runtime.resetEffects();
    expect(read()).toEqual(expected);
    expect(runtime.execCalls).toBe(0);
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);
  });

  test("an unsafe HEAD ref never traverses outside the git directories", async () => {
    class RefReadTrackingRuntime extends CacheCountingRuntime {
      unsafeReads = 0;

      override readFileSync(filePath: string): string {
        if (filePath.includes("/outside")) {
          this.unsafeReads++;
        }
        return super.readFileSync(filePath);
      }
    }

    const runtime = new RefReadTrackingRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: "/cache" } });
    runtime.setNow(new Date(10_000));
    runtime.mkdirSync("/repo", { recursive: true });
    runtime.mkdirSync("/repo/.git", { recursive: true });
    runtime.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/../../outside\n");
    runtime.setExecResponse(STATUS_CMD, v2Status());
    runtime.resetEffects();

    expect(await publishGitStatus(CWD, runtime)).not.toBeNull();
    expect(runtime.unsafeReads).toBe(0);
  });

  test.each([
    ["malformed status", (envelope: Envelope) => JSON.stringify({ ...envelope, value: {} })],
    ["string-dirty", withValue((value) => ({ ...value, isDirty: "yes" }))],
    ["negative-ahead", withValue((value) => ({ ...value, ahead: -1 }))],
    ["fractional-behind", withValue((value) => ({ ...value, behind: 1.5 }))],
    ...(["modified", "added", "deleted", "untracked"] as const).map(
      (count) =>
        [
          `negative-${count}`,
          withValue((value) => ({ ...value, stats: { ...value.stats, [count]: -1 } })),
        ] as const,
    ),
  ] as const)("a %s entry never renders and starts a refresh", async (_label, corrupt) => {
    const runtime = cacheRuntime();
    expect(await publishGitStatus(CWD, runtime)).not.toBeNull();
    const resultPath = latestResultPath(runtime);
    const envelope = JSON.parse(runtime.readFileSync(resultPath)) as Envelope;
    runtime.writeFileSync(resultPath, corrupt(envelope));
    runtime.setNow(new Date(10_100));
    runtime.resetEffects();

    expect(readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime))).toBeNull();
    expect(runtime.execCalls).toBe(0);
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);
  });

  test.each([
    ["no repository", "1000"],
    ["no repository", "0"],
    ["a Jujutsu workspace", "1000"],
    ["a Jujutsu workspace", "0"],
  ])("%s at TTL %s is no status, with no store and no Git", (kind, ttl) => {
    const runtime = quickRuntime(ttl);
    runtime.mkdirSync("/jj", { recursive: true });
    runtime.mkdirSync("/jj/.jj", { recursive: true });
    const repository = kind === "no repository" ? null : chooseRepository("/jj", runtime);
    if (kind !== "no repository") {
      expect(repository?.kind).toBe("jj");
    }
    let storeCalls = 0;
    const readingStore = (): ReadingStore => {
      storeCalls++;
      throw new Error("a render with no Git repository builds no store");
    };

    expect(readGitStatus(repository, runtime, readingStore)).toBeNull();
    expect(storeCalls).toBe(0);
    expect(runtime.getExecCalls()).toEqual([]);
  });

  test("TTL zero is exact, synchronous, and cache-free", () => {
    const runtime = quickRuntime("0");
    const readdirCalls: Array<string> = [];
    const readdirSync = runtime.readdirSync.bind(runtime);
    runtime.readdirSync = (directoryPath) => {
      readdirCalls.push(directoryPath);
      return readdirSync(directoryPath);
    };
    const envReads: Array<string> = [];
    const env = runtime.env.bind(runtime);
    runtime.env = (name) => {
      envReads.push(name);
      return env(name);
    };

    expect(
      readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime)),
    ).not.toBeNull();
    expect(runtime.execCalls).toBe(1);
    // No store: no root resolution, no entry listing, no claim, no publication, no child.
    expect(envReads).toEqual(["AGENT_STATUSBAR_GIT_CACHE_TTL_MS"]);
    expect(readdirCalls).toEqual([]);
    expect(runtime.writeCalls).toBe(0);
    expect(runtime.cacheReads).toBe(0);
    expect(runtime.statSync("/cache")).toBeNull();
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);
  });

  test("exact collection survives a cache root that cannot be created", async () => {
    class ThrowingCacheMkdirRuntime extends CacheCountingRuntime {
      override mkdirSync(
        directoryPath: string,
        options?: { recursive?: boolean; mode?: number },
      ): void {
        if (directoryPath.startsWith("/cache")) {
          throw new Error("cache is read-only");
        }
        super.mkdirSync(directoryPath, options);
      }
    }

    const runtime = new ThrowingCacheMkdirRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/cache" },
    });
    runtime.setNow(new Date(10_000));
    runtime.setArgv(["bun", "/app/src/main.ts", "statusline"]);
    runtime.mkdirSync("/repo", { recursive: true });
    runtime.mkdirSync("/repo/.git/refs/heads", { recursive: true });
    runtime.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/main\n");
    runtime.writeFileSync("/repo/.git/refs/heads/main", "abc\n");
    runtime.setExecResponse(STATUS_CMD, v2Status(["? exact.ts"]));
    runtime.resetEffects();

    expect((await publishGitStatus(CWD, runtime))?.stats.untracked).toBe(1);
    expect(runtime.execCalls).toBe(1);
    expect(runtime.statSync("/cache")).toBeNull();
    // A render that cannot write a cache still shows the status it collected itself.
    expect(
      readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime))?.stats.untracked,
    ).toBe(1);
  });

  test("a reading directory that cannot be listed costs the reading, never the render", async () => {
    class ThrowingCacheReadRuntime extends CacheCountingRuntime {
      failCacheReads = false;

      override readdirSync(directoryPath: string): Array<string> {
        if (this.failCacheReads && directoryPath.startsWith("/cache/")) {
          throw new Error("cache directory cannot be read");
        }
        return super.readdirSync(directoryPath);
      }
    }

    const runtime = new ThrowingCacheReadRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/cache" },
    });
    runtime.setNow(new Date(10_000));
    runtime.setArgv(["bun", "/app/src/main.ts", "statusline"]);
    runtime.mkdirSync("/repo", { recursive: true });
    runtime.mkdirSync("/repo/.git/refs/heads", { recursive: true });
    runtime.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/main\n");
    runtime.writeFileSync("/repo/.git/refs/heads/main", "abc\n");
    runtime.setExecResponse(STATUS_CMD, v2Status(["? exact.ts"]));
    runtime.resetEffects();
    runtime.failCacheReads = true;

    // Every generation decision - selecting the newest result, taking the next claim - starts
    // with a directory listing, so a container that cannot be listed removes both. Exact and
    // inline collection are unaffected: the render shows a status it cannot store.
    expect((await publishGitStatus(CWD, runtime))?.stats.untracked).toBe(1);
    expect(runtime.execCalls).toBe(1);
    expect(
      readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime))?.stats.untracked,
    ).toBe(1);
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);

    runtime.failCacheReads = false;
    expect(runtime.readdirSync(onlyContainerPath(runtime))).toEqual([]);
  });

  test("a thrown Git error yields no status instead of an exception", () => {
    class ThrowingGitRuntime extends CacheCountingRuntime {
      override execFileSync(): string | null {
        throw new Error("git unavailable");
      }
    }

    const runtime = new ThrowingGitRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/cache", AGENT_STATUSBAR_GIT_CACHE_TTL_MS: "0" },
    });
    runtime.mkdirSync("/repo", { recursive: true });
    runtime.mkdirSync("/repo/.git", { recursive: true });
    runtime.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/main\n");

    expect(collectGitStatusExactly(CWD, runtime)).toBeNull();
    expect(readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime))).toBeNull();
  });

  test.each(["-1", "+1", "1.5", " 0", "5e3", "0x10", "9007199254740992"])(
    "invalid TTL %s falls back to one second",
    async (ttl) => {
      const runtime = cacheRuntime(ttl);
      const published = await publishGitStatus(CWD, runtime);
      expect(published).not.toBeNull();

      runtime.setNow(new Date(10_500));
      runtime.resetEffects();
      expect(readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime))).toEqual(
        published,
      );
      expect(runtime.execCalls).toBe(0);
      expect(runtime.writeCalls).toBe(0);

      runtime.setNow(new Date(11_500));
      expect(readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime))).toEqual(
        published,
      );
      expect(runtime.getBackgroundSpawns()).toHaveLength(1);
    },
  );

  test("a configured TTL keeps an entry fresh past one second", async () => {
    const runtime = cacheRuntime("5000");
    const published = await publishGitStatus(CWD, runtime);
    expect(published).not.toBeNull();
    runtime.setNow(new Date(11_500));
    runtime.resetEffects();

    expect(readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime))).toEqual(
      published,
    );
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);
  });
});

/**
 * Give Git a duration: each `git status` moves the clock on by `took()` milliseconds, or by its
 * limit when that is shorter, and is then killed as the real one would be. Returns the limits it ran
 * under, which tell an inline run (100 ms) from a detached one (5 s).
 */
function timeGit(runtime: MockPlatformRuntime, took: () => number): Array<number> {
  const limits: Array<number> = [];
  const execFileSync = runtime.execFileSync.bind(runtime);
  runtime.execFileSync = (command, args, options) => {
    const limitMs = options?.timeoutMs ?? Infinity;
    limits.push(limitMs);
    runtime.setNow(new Date(runtime.now().getTime() + Math.min(took(), limitMs)));
    return took() > limitMs ? null : execFileSync(command, args, options);
  };
  return limits;
}

/** One render's Git status, on the runtime's clock at the call. */
function read(runtime: PlatformRuntime): GitStatus | null {
  return readGitStatus(chooseRepository(CWD, runtime), runtime, renderStore(runtime));
}

function at(runtime: MockPlatformRuntime, ms: number): void {
  runtime.setNow(new Date(ms));
}

describe("Git status collected inline", () => {
  test("a cold render draws the status it collects, and the next render reuses it", () => {
    const runtime = quickRuntime();
    const limits = timeGit(runtime, () => 30);
    runtime.setExecResponse(STATUS_CMD, v2Status(["? new.ts"]));

    expect(read(runtime)?.stats.untracked).toBe(1);
    at(runtime, 10_900);
    expect(read(runtime)?.stats.untracked).toBe(1);
    expect(limits).toEqual([100]);
  });

  test("an expired entry is replaced before it is drawn", async () => {
    const runtime = quickRuntime();
    expect((await publishGitStatus(CWD, runtime))?.isDirty).toBe(false);
    runtime.setExecResponse(STATUS_CMD, v2Status(["? new.ts"]));

    at(runtime, 11_000);
    expect(read(runtime)?.isDirty).toBe(true);
  });

  test("no claim is held while Git runs, so a killed render blocks no later refresh", () => {
    const runtime = quickRuntime();
    // The first render creates the container this case looks into, and starts the child that sweeps
    // the cache. Its claim is dropped, as it would be once that child ends.
    read(runtime);
    const container = onlyContainerPath(runtime);
    for (const name of runtime.readdirSync(container).filter((file) => file.endsWith(".owner"))) {
      runtime.unlinkSync(path.join(container, name));
    }
    const owners: Array<Array<string>> = [];
    const execFileSync = runtime.execFileSync.bind(runtime);
    runtime.execFileSync = (command, args, options) => {
      owners.push(runtime.readdirSync(container).filter((name) => name.endsWith(".owner")));
      return execFileSync(command, args, options);
    };

    at(runtime, 11_000);
    expect(read(runtime)).not.toBeNull();
    expect(owners).toEqual([[]]);
  });

  test("a run over the limit draws the last status and leaves the new one to the child", async () => {
    const runtime = quickRuntime();
    const last = await publishGitStatus(CWD, runtime);
    const limits = timeGit(runtime, () => 400);

    at(runtime, 11_000);
    expect(read(runtime)).toEqual(last);
    expect(limits).toEqual([100]);
    expect(runtime.now()).toEqual(new Date(11_100));
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);
  });

  test("a repository the child found slow is not tried inline, even once its status is too old to draw", async () => {
    const runtime = quickRuntime();
    const limits = timeGit(runtime, () => 400);
    expect(read(runtime)).toBeNull();
    expect(await runHandoff(runtime, refreshHandoff(runtime).args)).toBe(0);
    expect(limits).toEqual([100, 5000]);

    at(runtime, 20_000);
    expect(read(runtime)).not.toBeNull();
    expect(await runHandoff(runtime, refreshHandoff(runtime, 1).args)).toBe(0);
    at(runtime, 100_000);
    expect(read(runtime)).toBeNull();
    // Only the two children ran Git after that first attempt.
    expect(limits).toEqual([100, 5000, 5000]);
    expect(runtime.getBackgroundSpawns()).toHaveLength(3);
  });

  test.each([
    [75, 100],
    [76, 5000],
  ])(
    "after a collection of %d ms the next one runs under a limit of %d ms",
    async (tookMs, limitMs) => {
      const runtime = quickRuntime();
      let gitMs = 400;
      const limits = timeGit(runtime, () => gitMs);
      read(runtime);
      gitMs = tookMs;
      expect(await runHandoff(runtime, refreshHandoff(runtime).args)).toBe(0);

      at(runtime, 20_000);
      limits.length = 0;
      read(runtime);
      if (limits.length === 0) {
        await runHandoff(runtime, refreshHandoff(runtime, 1).args);
      }
      expect(limits).toEqual([limitMs]);
    },
  );

  test("an inline run that succeeds but is slow leaves the next one to the child", async () => {
    const runtime = quickRuntime();
    // A swept cache, so that no child's claim holds the second attempt off by itself.
    await publishGitStatus(CWD, runtime);
    const limits = timeGit(runtime, () => 90);
    at(runtime, 11_000);
    expect(read(runtime)).not.toBeNull();
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);
    at(runtime, 20_000);
    read(runtime);
    expect(limits).toEqual([100]);
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);
  });

  test("a change that lands while Git runs inline makes the stored status stale", async () => {
    const runtime = quickRuntime();
    // A swept cache, so that no child's claim stands in the way of the second attempt.
    await publishGitStatus(CWD, runtime);
    at(runtime, 11_000);
    let runs = 0;
    const execFileSync = runtime.execFileSync.bind(runtime);
    runtime.execFileSync = (command, args, options) => {
      runs++;
      const output = execFileSync(command, args, options);
      if (runs === 1) {
        runtime.writeFileSync("/repo/.git/refs/heads/main", "b".repeat(40) + "\n");
      }
      return output;
    };

    read(runtime);
    // Inside the 1 s lifetime: only the fingerprint can say the status is out of date.
    at(runtime, 11_100);
    read(runtime);
    expect(runs).toBe(2);
    read(runtime);
    expect(runs).toBe(2);
  });

  test("a repository the child failed in is left to the child until one succeeds", async () => {
    const runtime = quickRuntime();
    let gitMs = 6000;
    const limits = timeGit(runtime, () => gitMs);
    expect(read(runtime)).toBeNull();
    expect(await runHandoff(runtime, refreshHandoff(runtime).args)).toBe(1);
    limits.length = 0;

    // The failure first holds off every refresh, then only the inline one.
    at(runtime, 20_000);
    expect(read(runtime)).toBeNull();
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);
    at(runtime, 60_000);
    expect(read(runtime)).toBeNull();
    expect(runtime.getBackgroundSpawns()).toHaveLength(2);
    expect(limits).toEqual([]);

    gitMs = 30;
    expect(await runHandoff(runtime, refreshHandoff(runtime, 1).args)).toBe(0);
    at(runtime, 70_000);
    expect(read(runtime)).not.toBeNull();
    expect(limits).toEqual([5000, 100]);
  });

  test("an inline render starts the child only when the hourly sweep is due", async () => {
    const HOUR_MS = 60 * 60 * 1000;
    const runtime = quickRuntime();
    // Nothing has ever swept this cache.
    read(runtime);
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);
    expect(await runHandoff(runtime, refreshHandoff(runtime).args)).toBe(0);
    expect(runtime.readdirSync(GIT_READING_DIR)).toContain(".swept");

    at(runtime, 20_000);
    expect(read(runtime)).not.toBeNull();
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);

    at(runtime, 10_000 + HOUR_MS);
    expect(read(runtime)).not.toBeNull();
    expect(runtime.getBackgroundSpawns()).toHaveLength(2);
  });
});

class IsolatedBunRuntime extends BunRuntimeAdapter {
  execCalls = 0;

  constructor(private readonly cacheDir: string) {
    super();
  }

  override env(name: string): string | undefined {
    if (name === "AGENT_STATUSBAR_CACHE_DIR") {
      return this.cacheDir;
    }
    if (name === "AGENT_STATUSBAR_GIT_CACHE_TTL_MS") {
      return "60000";
    }
    return super.env(name);
  }

  override execFileSync(
    command: string,
    args: Array<string>,
    options?: ExecFileSyncOptions,
  ): string | null {
    this.execCalls++;
    return super.execFileSync(command, args, options);
  }
}

/** A real runtime whose refresh spawns are recorded instead of started. */
class SpawnRecordingBunRuntime extends IsolatedBunRuntime {
  private readonly spawns: Array<Array<string>> = [];

  override spawnSelfBackground(args: ReadonlyArray<string>): boolean {
    this.spawns.push([...args]);
    return true;
  }

  getBackgroundSpawns(): ReadonlyArray<Array<string>> {
    return this.spawns;
  }

  resetEffects(): void {
    this.execCalls = 0;
  }
}

/**
 * A real linked worktree, made by `git worktree add`, with per-worktree config enabled before the
 * publish. `change` gets the linked worktree's own gitdir and its working directory.
 */
function linkedWorktreeFixture(
  change: (gitDir: string, linked: string) => void,
): FingerprintFixture {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-git-fingerprint-"));
  const repo = initRealRepository(tempDir);
  nodeExecFileSync("git", ["-C", repo, "config", "extensions.worktreeConfig", "true"]);
  const linked = path.join(tempDir, "linked");
  nodeExecFileSync("git", ["-C", repo, "worktree", "add", "-qb", "linked", linked]);
  const gitDir = nodeExecFileSync("git", ["-C", linked, "rev-parse", "--absolute-git-dir"], {
    encoding: "utf8",
  }).trim();
  const runtime = new SpawnRecordingBunRuntime(path.join(tempDir, "cache"));
  outrunInlineGit(runtime);
  return {
    runtime,
    cwd: linked,
    change: () => change(gitDir, linked),
    dispose: () => fs.rmSync(tempDir, { recursive: true, force: true }),
  };
}

function initRealRepository(parent: string, name = "repo"): string {
  const repo = path.join(parent, name);
  nodeExecFileSync("git", ["init", "-q", repo]);
  nodeExecFileSync("git", ["-C", repo, "config", "user.email", "agent-statusbar@example.test"]);
  nodeExecFileSync("git", ["-C", repo, "config", "user.name", "agent-statusbar Test"]);
  fs.writeFileSync(path.join(repo, "tracked.txt"), "initial\n");
  nodeExecFileSync("git", ["-C", repo, "add", "tracked.txt"]);
  nodeExecFileSync("git", ["-C", repo, "commit", "-qm", "initial"]);
  return repo;
}

describe.skipIf(process.platform === "win32")("Git status reading on a real filesystem", () => {
  test("a linked worktree and its main worktree each read their own Git status", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-git-worktrees-"));
    const cacheDir = path.join(tempDir, "cache");
    try {
      const repo = initRealRepository(tempDir);
      const linked = path.join(tempDir, "linked");
      nodeExecFileSync("git", ["-C", repo, "worktree", "add", "-qb", "linked", linked]);
      // The main worktree is dirty and the linked one is clean.
      fs.writeFileSync(path.join(repo, "untracked.txt"), "new\n");
      const runtime = new SpawnRecordingBunRuntime(cacheDir);

      const main = await publishGitStatus(repo, runtime);
      const other = await publishGitStatus(linked, runtime);
      expect(main?.isDirty).toBe(true);
      expect(other?.isDirty).toBe(false);

      const read = (cwd: string) =>
        readGitStatus(chooseRepository(cwd, runtime), runtime, renderStore(runtime));
      expect(read(repo)).toEqual(main);
      expect(read(linked)).toEqual(other);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
