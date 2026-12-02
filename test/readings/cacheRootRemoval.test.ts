import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BunRuntimeAdapter, withRuntime } from "../../src/platform/platformRuntime";
import type { PlatformRuntime } from "../../src/platform/platformRuntime";
import {
  defaultCacheRoot,
  removeDefaultCacheRoot,
  removeOrphanedRootEntries,
} from "../../src/readings/cacheRootRemoval";
import { readingStoreRoot } from "../../src/readings/registry";

/** Environment variables a test runtime answers for itself, by name; `undefined` reads as unset. */
interface EnvironmentOverrides {
  readonly [name: string]: string | undefined;
}

/**
 * The cache root's two removals, asserted on the outcomes they return rather than on
 * what a command printed. Every runtime is the real adapter on a real temporary filesystem, with
 * HOME, XDG_CACHE_HOME and AGENT_STATUSBAR_CACHE_DIR inside the temporary directory.
 */
describe("cache-root removal", () => {
  let temporary: string;
  let home: string;
  let xdgCache: string;
  let cacheRoot: string;

  beforeEach(() => {
    temporary = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-root-removal-")),
    );
    home = path.join(temporary, "home");
    xdgCache = path.join(temporary, "xdg-cache");
    cacheRoot = path.join(xdgCache, "agent-statusbar");
    fs.mkdirSync(home, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(temporary, { recursive: true, force: true });
  });

  function rooted(
    cacheOverride?: string,
    overrides: Partial<PlatformRuntime> = {},
  ): PlatformRuntime {
    const base = new BunRuntimeAdapter();
    const env: EnvironmentOverrides = {
      HOME: home,
      XDG_CACHE_HOME: xdgCache,
      AGENT_STATUSBAR_CACHE_DIR: cacheOverride,
    };
    return withRuntime(base, {
      homedir: () => home,
      env: (name) => (Object.hasOwn(env, name) ? env[name] : base.env(name)),
      cwd: () => home,
      ...overrides,
    });
  }

  /** Two directories and three two-byte files under the default root. */
  function seedCacheRoot(): void {
    fs.mkdirSync(path.join(cacheRoot, "git-status", "abc"), { recursive: true });
    fs.writeFileSync(path.join(cacheRoot, "git-status", "abc", "1.json"), "{}");
    fs.writeFileSync(path.join(cacheRoot, "git-status", "abc", "1.claim"), "{}");
    fs.writeFileSync(path.join(cacheRoot, "width.json"), "{}");
  }

  /** A runtime whose `unlinkSync` silently leaves `refused` in place, as the adapter's does on EACCES. */
  function refusing(refused: string, cacheOverride?: string): PlatformRuntime {
    const base = rooted(cacheOverride);
    return withRuntime(base, {
      unlinkSync: (filePath) => {
        if (filePath !== refused) {
          base.unlinkSync(filePath);
        }
      },
    });
  }

  test("the default root is the store's root with the override masked", () => {
    const override = path.join(temporary, "override");
    expect(readingStoreRoot(rooted(override))).toBe(override);
    expect(defaultCacheRoot(rooted(override))).toBe(cacheRoot);
    expect(defaultCacheRoot(rooted())).toBe(readingStoreRoot(rooted()));
  });

  test("with no override, the default root is removed and only what went is counted", () => {
    seedCacheRoot();

    expect(removeDefaultCacheRoot(rooted())).toEqual([
      {
        outcome: "removed",
        path: cacheRoot,
        removed: { files: 3, directories: 3, bytes: 6 },
      },
    ]);
    expect(fs.existsSync(cacheRoot)).toBe(false);
  });

  test("a default root that does not exist has no outcome", () => {
    expect(removeDefaultCacheRoot(rooted())).toEqual([]);
  });

  test("an override inside the default root keeps both", () => {
    seedCacheRoot();
    const override = path.join(cacheRoot, "custom");
    fs.mkdirSync(override);
    fs.writeFileSync(path.join(override, "mine.txt"), "mine");

    expect(removeDefaultCacheRoot(rooted(override))).toEqual([
      { outcome: "left", path: override, reason: "override" },
      { outcome: "left", path: cacheRoot, reason: "overlaps-override" },
    ]);
    expect(fs.readFileSync(path.join(override, "mine.txt"), "utf8")).toBe("mine");
    expect(fs.existsSync(path.join(cacheRoot, "width.json"))).toBe(true);
  });

  test("an override containing the default root keeps it", () => {
    seedCacheRoot();

    expect(removeDefaultCacheRoot(rooted(xdgCache))).toEqual([
      { outcome: "left", path: xdgCache, reason: "override" },
      { outcome: "left", path: cacheRoot, reason: "overlaps-override" },
    ]);
    expect(fs.existsSync(path.join(cacheRoot, "width.json"))).toBe(true);
  });

  test("an override that only shares the start of its name with the default root lets the root go", () => {
    const prefixed = {
      "the root's name and more": path.join(xdgCache, "agent-statusbar-old"),
      "the start of the root's name": path.join(xdgCache, "agent"),
    };
    for (const [spelling, override] of Object.entries(prefixed)) {
      seedCacheRoot();
      fs.mkdirSync(override, { recursive: true });
      fs.writeFileSync(path.join(override, "mine.txt"), "mine");

      expect({ spelling, outcomes: removeDefaultCacheRoot(rooted(override)) }).toEqual({
        spelling,
        outcomes: [
          { outcome: "left", path: override, reason: "override" },
          { outcome: "removed", path: cacheRoot, removed: { files: 3, directories: 3, bytes: 6 } },
        ],
      });
      expect(fs.readFileSync(path.join(override, "mine.txt"), "utf8")).toBe("mine");
    }
  });

  test("an override equal to the default root, under any spelling, keeps it", () => {
    const alias = path.join(temporary, "alias");
    const spellings = {
      "the same path": cacheRoot,
      "a link to it": alias,
      "a relative path": path.relative(home, cacheRoot),
      "a trailing slash": `${cacheRoot}${path.sep}`,
    };
    seedCacheRoot();
    fs.symlinkSync(cacheRoot, alias);
    for (const [spelling, override] of Object.entries(spellings)) {
      expect({ spelling, outcomes: removeDefaultCacheRoot(rooted(override)) }).toEqual({
        spelling,
        outcomes: [
          { outcome: "left", path: override, reason: "override" },
          { outcome: "left", path: cacheRoot, reason: "overlaps-override" },
        ],
      });
      expect(fs.existsSync(path.join(cacheRoot, "width.json"))).toBe(true);
    }
  });

  test("a dangling-link override inside a linked default root keeps the root and the link", () => {
    const real = path.join(temporary, "real-cache");
    fs.mkdirSync(real);
    xdgCache = path.join(temporary, "linked-cache");
    fs.symlinkSync(real, xdgCache);
    cacheRoot = path.join(xdgCache, "agent-statusbar");
    seedCacheRoot();
    const override = path.join(cacheRoot, "dangle");
    fs.symlinkSync(path.join(temporary, "nowhere"), override);

    expect(removeDefaultCacheRoot(rooted(override))).toEqual([
      { outcome: "left", path: override, reason: "override" },
      { outcome: "left", path: cacheRoot, reason: "overlaps-override" },
    ]);
    expect(fs.lstatSync(override).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(cacheRoot, "width.json"))).toBe(true);
  });

  test("a dangling-link override outside the default root still lets the root go", () => {
    seedCacheRoot();
    const override = path.join(temporary, "dangle");
    fs.symlinkSync(path.join(temporary, "nowhere"), override);

    expect(removeDefaultCacheRoot(rooted(override))).toEqual([
      { outcome: "left", path: override, reason: "override" },
      { outcome: "removed", path: cacheRoot, removed: { files: 3, directories: 3, bytes: 6 } },
    ]);
    expect(fs.lstatSync(override).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(cacheRoot)).toBe(false);
  });

  test.skipIf(process.platform !== "linux")(
    "an override that is a directory too deep to resolve, outside the default root, still lets the root go (Linux only: it relies on a PATH_MAX of 4096)",
    () => {
      seedCacheRoot();
      // A short link to a directory 3,990 characters deep: the override inside it is short to name,
      // and `lstat` sees it, but its real path is longer than PATH_MAX, so `realpath` fails.
      let deep = temporary;
      while (deep.length + 201 < 3990) {
        deep = path.join(deep, "d".repeat(200));
      }
      deep = path.join(deep, "e".repeat(3990 - deep.length - 1));
      fs.mkdirSync(deep, { recursive: true });
      const link = path.join(temporary, "deep");
      fs.symlinkSync(deep, link);
      const override = path.join(link, "o".repeat(250));
      fs.mkdirSync(override);

      try {
        const runtime = rooted(override);
        expect(runtime.realpathSync(override)).toBeNull();
        expect(runtime.lstatSync(override)?.isDirectory()).toBe(true);
        expect(removeDefaultCacheRoot(runtime)).toEqual([
          { outcome: "left", path: override, reason: "override" },
          { outcome: "removed", path: cacheRoot, removed: { files: 3, directories: 3, bytes: 6 } },
        ]);
        expect(fs.existsSync(override)).toBe(true);
      } finally {
        fs.rmdirSync(override);
      }
    },
  );

  test("an override whose place cannot be told keeps the root", () => {
    seedCacheRoot();
    const plain = path.join(temporary, "plain");
    fs.writeFileSync(plain, "a file, not a directory");
    const override = path.join(plain, "sub");

    expect(removeDefaultCacheRoot(rooted(override))).toEqual([
      { outcome: "left", path: override, reason: "override" },
      { outcome: "left", path: cacheRoot, reason: "override-unplaceable" },
    ]);
    expect(fs.existsSync(path.join(cacheRoot, "width.json"))).toBe(true);
  });

  test("a default root that is a link is left, and its target untouched", () => {
    const elsewhere = path.join(temporary, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, "keep.txt"), "keep");
    fs.mkdirSync(xdgCache);
    fs.symlinkSync(elsewhere, cacheRoot);

    expect(removeDefaultCacheRoot(rooted())).toEqual([
      { outcome: "left", path: cacheRoot, reason: "symbolic-link" },
    ]);
    expect(fs.readFileSync(path.join(elsewhere, "keep.txt"), "utf8")).toBe("keep");
  });

  test("a default root that is a dangling link is left, with an override set elsewhere", () => {
    const override = path.join(temporary, "override");
    fs.mkdirSync(override);
    fs.mkdirSync(xdgCache);
    fs.symlinkSync(path.join(temporary, "nowhere"), cacheRoot);

    expect(removeDefaultCacheRoot(rooted(override))).toEqual([
      { outcome: "left", path: override, reason: "override" },
      { outcome: "left", path: cacheRoot, reason: "symbolic-link" },
    ]);
    expect(fs.lstatSync(cacheRoot).isSymbolicLink()).toBe(true);
  });

  test("a removal that fails part-way is failed, with no count, though its siblings went", () => {
    seedCacheRoot();
    const refused = path.join(cacheRoot, "git-status", "abc", "1.json");

    expect(removeDefaultCacheRoot(refusing(refused))).toEqual([
      { outcome: "failed", path: cacheRoot },
    ]);
    expect(fs.existsSync(refused)).toBe(true);
    expect(fs.existsSync(path.join(cacheRoot, "git-status", "abc", "1.claim"))).toBe(false);
    expect(fs.existsSync(path.join(cacheRoot, "width.json"))).toBe(false);
  });

  function orphanReport(overridden = false) {
    return {
      root: cacheRoot,
      overridden,
      orphans: [
        { name: "transcript", directory: true },
        { name: "width.json", directory: false },
      ],
    };
  }

  function seedOrphans(): void {
    fs.mkdirSync(path.join(cacheRoot, "transcript", "nested"), { recursive: true });
    fs.writeFileSync(path.join(cacheRoot, "transcript", "old.json"), "{}");
    fs.writeFileSync(path.join(cacheRoot, "transcript", "nested", "older.json"), "[]");
    fs.writeFileSync(path.join(cacheRoot, "width.json"), "80");
  }

  describe("orphaned root entries", () => {
    test("each orphan is removed, and counts only what went", () => {
      seedOrphans();

      expect(removeOrphanedRootEntries(rooted(), orphanReport())).toEqual([
        {
          orphan: { name: "transcript", directory: true },
          outcome: "removed",
          path: path.join(cacheRoot, "transcript"),
          removed: { files: 2, directories: 2, bytes: 4 },
        },
        {
          orphan: { name: "width.json", directory: false },
          outcome: "removed",
          path: path.join(cacheRoot, "width.json"),
          removed: { files: 1, directories: 0, bytes: 2 },
        },
      ]);
      expect(fs.readdirSync(cacheRoot)).toEqual([]);
    });

    test("under an override every orphan is left in place, and nothing is touched", () => {
      seedOrphans();

      expect(removeOrphanedRootEntries(rooted(cacheRoot), orphanReport(true))).toEqual([
        {
          orphan: { name: "transcript", directory: true },
          outcome: "left",
          path: path.join(cacheRoot, "transcript"),
          reason: "overridden-root",
        },
        {
          orphan: { name: "width.json", directory: false },
          outcome: "left",
          path: path.join(cacheRoot, "width.json"),
          reason: "overridden-root",
        },
      ]);
      expect(fs.existsSync(path.join(cacheRoot, "transcript", "nested", "older.json"))).toBe(true);
      expect(fs.existsSync(path.join(cacheRoot, "width.json"))).toBe(true);
    });

    test("an orphan that fails part-way is failed with no count; the next one is still removed", () => {
      seedOrphans();
      const refused = path.join(cacheRoot, "transcript", "old.json");

      expect(removeOrphanedRootEntries(refusing(refused), orphanReport())).toEqual([
        {
          orphan: { name: "transcript", directory: true },
          outcome: "failed",
          path: path.join(cacheRoot, "transcript"),
        },
        {
          orphan: { name: "width.json", directory: false },
          outcome: "removed",
          path: path.join(cacheRoot, "width.json"),
          removed: { files: 1, directories: 0, bytes: 2 },
        },
      ]);
      expect(fs.existsSync(refused)).toBe(true);
      expect(fs.existsSync(path.join(cacheRoot, "transcript", "nested"))).toBe(false);
    });

    test("a file orphan whose unlink is silently refused is failed, not removed", () => {
      seedOrphans();
      const refused = path.join(cacheRoot, "width.json");

      expect(removeOrphanedRootEntries(refusing(refused), orphanReport())[1]).toEqual({
        orphan: { name: "width.json", directory: false },
        outcome: "failed",
        path: refused,
      });
      expect(fs.readFileSync(refused, "utf8")).toBe("80");
    });

    test("a link inside an orphan is unlinked as a link, and its target survives", () => {
      const victim = path.join(temporary, "victim");
      fs.mkdirSync(victim);
      fs.writeFileSync(path.join(victim, "important.txt"), "do not delete");
      fs.mkdirSync(path.join(cacheRoot, "transcript"), { recursive: true });
      fs.symlinkSync(victim, path.join(cacheRoot, "transcript", "linked"));

      const [transcript] = removeOrphanedRootEntries(rooted(), {
        root: cacheRoot,
        overridden: false,
        orphans: [{ name: "transcript", directory: true }],
      });

      expect(transcript?.outcome).toBe("removed");
      expect(fs.readFileSync(path.join(victim, "important.txt"), "utf8")).toBe("do not delete");
    });

    test("an orphan that became a link is failed, and its target is not entered", () => {
      const victim = path.join(temporary, "victim");
      fs.mkdirSync(victim);
      fs.writeFileSync(path.join(victim, "important.txt"), "do not delete");
      fs.mkdirSync(cacheRoot, { recursive: true });
      fs.symlinkSync(victim, path.join(cacheRoot, "transcript"));

      expect(
        removeOrphanedRootEntries(rooted(), {
          root: cacheRoot,
          overridden: false,
          orphans: [{ name: "transcript", directory: true }],
        }),
      ).toEqual([
        {
          orphan: { name: "transcript", directory: true },
          outcome: "failed",
          path: path.join(cacheRoot, "transcript"),
        },
      ]);
      expect(fs.readFileSync(path.join(victim, "important.txt"), "utf8")).toBe("do not delete");
    });

    test("an orphan already gone is removed, with nothing counted", () => {
      fs.mkdirSync(cacheRoot, { recursive: true });

      expect(
        removeOrphanedRootEntries(rooted(), {
          root: cacheRoot,
          overridden: false,
          orphans: [{ name: "transcript", directory: true }],
        }),
      ).toEqual([
        {
          orphan: { name: "transcript", directory: true },
          outcome: "removed",
          path: path.join(cacheRoot, "transcript"),
          removed: { files: 0, directories: 0, bytes: 0 },
        },
      ]);
    });

    test("an orphan whose lstat throws is failed, and nothing is touched", () => {
      // A root that is a regular file: lstat of a path under it fails with ENOTDIR, not ENOENT.
      fs.mkdirSync(xdgCache, { recursive: true });
      fs.writeFileSync(cacheRoot, "not a directory");

      expect(
        removeOrphanedRootEntries(rooted(), {
          root: cacheRoot,
          overridden: false,
          orphans: [{ name: "transcript", directory: true }],
        }),
      ).toEqual([
        {
          orphan: { name: "transcript", directory: true },
          outcome: "failed",
          path: path.join(cacheRoot, "transcript"),
        },
      ]);
      expect(fs.readFileSync(cacheRoot, "utf8")).toBe("not a directory");
    });

    test("a child that vanishes mid-walk is passed over, and the orphan is still removed", () => {
      seedOrphans();
      const transcript = path.join(cacheRoot, "transcript");
      const base = rooted();
      // The listing names `ghost`, which is gone by the time it is classified.
      const vanishing = withRuntime(base, {
        readdirSync: (dirPath) =>
          dirPath === transcript
            ? ["ghost", ...base.readdirSync(dirPath)]
            : base.readdirSync(dirPath),
      });

      expect(
        removeOrphanedRootEntries(vanishing, {
          root: cacheRoot,
          overridden: false,
          orphans: [{ name: "transcript", directory: true }],
        }),
      ).toEqual([
        {
          orphan: { name: "transcript", directory: true },
          outcome: "removed",
          path: transcript,
          removed: { files: 2, directories: 2, bytes: 4 },
        },
      ]);
      expect(fs.existsSync(transcript)).toBe(false);
    });

    test("with no root there is nothing to remove", () => {
      expect(
        removeOrphanedRootEntries(rooted(), {
          root: null,
          overridden: false,
          orphans: [{ name: "x", directory: false }],
        }),
      ).toEqual([]);
    });
  });
});
