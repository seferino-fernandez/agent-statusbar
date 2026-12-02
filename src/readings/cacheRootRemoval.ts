/**
 * The two destructive operations on the ReadingStore's cache root, and the rules that keep them
 * safe: `doctor --fix` removes the orphaned root entries, and `uninstall` removes the default root.
 *
 * Each returns a per-target outcome (removed, left in place with a reason, or failed), and the
 * outcome is the truth: whether a target went is decided here, by the walk that removed it, so no
 * caller looks again. The callers only print.
 *
 * This is not `store.ts`. The store is on the statusline render path, and nothing here
 * is: only `doctor`, `uninstall` and `preview` import this module.
 *
 * Every filesystem call goes through `PlatformRuntime`, which offers no recursive
 * delete on purpose, so the tree walk below lists before it removes.
 */
import path from "node:path";
import { withRuntime } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { ROOT_OVERRIDE_ENV, readingStoreRoot } from "./registry";
import type { ReadingStore } from "./registry";

/** What a removal achieved: only entries the walk saw go are counted. */
interface Removed {
  files: number;
  directories: number;
  bytes: number;
}

/**
 * One target's outcome. `removed` carries only what was removed; `failed` carries no counts,
 * because whatever part of a failed target did go is not a number anybody asked for.
 */
type RemovalOutcome<Reason extends string> =
  | { outcome: "removed"; path: string; removed: Removed }
  | { outcome: "left"; path: string; reason: Reason }
  | { outcome: "failed"; path: string };

/**
 * Why `removeDefaultCacheRoot` left a path in place:
 *
 * - `override`: the path is the `AGENT_STATUSBAR_CACHE_DIR` override itself, which is never removed.
 * - `overlaps-override`: the default root is the override, lies inside it, or contains it.
 * - `override-unplaceable`: where the override lies cannot be told, so it may lie inside the root.
 * - `symbolic-link`: the default root is itself a link.
 */
export type DefaultRootLeftReason =
  | "override"
  | "overlaps-override"
  | "override-unplaceable"
  | "symbolic-link";

/** An orphaned root entry, as `ReadingStore.inspect()` names it. */
export type Orphan = ReturnType<ReadingStore["inspect"]>["orphans"][number];

/** One orphan's outcome. The only reason one is left is that the root is the override. */
type OrphanRemoval = RemovalOutcome<"overridden-root"> & { orphan: Orphan };

/**
 * The default cache root: where the store would cache with `AGENT_STATUSBAR_CACHE_DIR` unset. `uninstall`
 * removes it, and `preview` hides it.
 */
export function defaultCacheRoot(runtime: PlatformRuntime): string | null {
  return readingStoreRoot(
    withRuntime(runtime, {
      env: (name) => (name === ROOT_OVERRIDE_ENV ? undefined : runtime.env(name)),
    }),
  );
}

/**
 * Remove the default cache root, never the `AGENT_STATUSBAR_CACHE_DIR` override: that is only a path
 * somebody typed, and may hold files agent-statusbar does not own. When the override is the default root
 * under any spelling, lies inside it, or contains it, removing the root would remove the override
 * or part of it, so the root is left in place too, as it is when where the override lies cannot be
 * told. A default root that is itself a link is left standing; inside it, the walk removes a link
 * as a link and never follows one.
 *
 * The outcomes come in order: the override first, when one is set, then the default root, when
 * there is one and it exists. A root that does not exist has no outcome at all.
 */
export function removeDefaultCacheRoot(
  runtime: PlatformRuntime,
): Array<RemovalOutcome<DefaultRootLeftReason>> {
  const outcomes: Array<RemovalOutcome<DefaultRootLeftReason>> = [];
  const override = runtime.env(ROOT_OVERRIDE_ENV);
  if (override) {
    outcomes.push({ outcome: "left", path: override, reason: "override" });
  }
  const root = defaultCacheRoot(runtime);
  if (root === null) {
    return outcomes;
  }
  const stat = runtime.lstatSync(root);
  if (stat === null) {
    return outcomes;
  }
  if (override) {
    const held = canonicalOverride(runtime, override);
    if (held === null) {
      outcomes.push({ outcome: "left", path: root, reason: "override-unplaceable" });
      return outcomes;
    }
    const holder = canonicalPath(runtime, root);
    if (isWithin(held, holder) || isWithin(holder, held)) {
      outcomes.push({ outcome: "left", path: root, reason: "overlaps-override" });
      return outcomes;
    }
  }
  if (stat.isSymbolicLink()) {
    outcomes.push({ outcome: "left", path: root, reason: "symbolic-link" });
    return outcomes;
  }
  outcomes.push(removeTree(runtime, root));
  return outcomes;
}

/**
 * Remove each orphaned root entry `report` names, in its order, one outcome per orphan.
 *
 * Under `AGENT_STATUSBAR_CACHE_DIR` every orphan is left in place. Under the default root every child is
 * agent-statusbar's own, so "not one of the reading names" is sound evidence that an entry is a leftover
 * of an older build. An override is only a path somebody typed: it may name a directory shared with
 * other tools, or a scratch directory holding `notes.md` and `pip/`, and the reading names cannot
 * tell those from `transcript/`.
 */
export function removeOrphanedRootEntries(
  runtime: PlatformRuntime,
  report: Pick<ReturnType<ReadingStore["inspect"]>, "root" | "overridden" | "orphans">,
): Array<OrphanRemoval> {
  const root = report.root;
  if (root === null) {
    return [];
  }
  return report.orphans.map((orphan) => {
    const target = path.join(root, orphan.name);
    if (report.overridden) {
      return { orphan, outcome: "left", path: target, reason: "overridden-root" } as const;
    }
    return { orphan, ...removeTree(runtime, target) };
  });
}

/**
 * `filePath` as one canonical spelling, so a link to a directory or another spelling of it (macOS's
 * `/tmp` is `/private/tmp`) compares equal to it. A path that resolves takes its real path. One
 * that does not (it is missing, or a dangling link, which counts as missing) takes the real path of
 * its deepest ancestor that resolves, with the remaining components appended, so a path that does
 * not exist yet under a linked ancestor is spelled the same way as its existing siblings. A
 * relative path is resolved against the runtime's working directory first, never the process's.
 * With `passes`, each ancestor that does not resolve is passed only when `passes` allows it; when
 * it refuses one, the walk stops and the path is `null`.
 */
function canonicalPath(runtime: PlatformRuntime, filePath: string): string;
function canonicalPath(
  runtime: PlatformRuntime,
  filePath: string,
  passes: (unresolved: string) => boolean,
): string | null;
function canonicalPath(
  runtime: PlatformRuntime,
  filePath: string,
  passes?: (unresolved: string) => boolean,
): string | null {
  const absolute = path.resolve(runtime.cwd(), filePath);
  const remaining: Array<string> = [];
  for (let ancestor = absolute; ; ancestor = path.dirname(ancestor)) {
    const real = runtime.realpathSync(ancestor);
    if (real !== null) {
      return path.join(real, ...remaining);
    }
    if (passes !== undefined && !passes(ancestor)) {
      return null;
    }
    if (ancestor === path.dirname(ancestor)) {
      return absolute;
    }
    remaining.unshift(path.basename(ancestor));
  }
}

/**
 * The override's {@link canonicalPath}, or `null` when where it lies cannot be told. A component
 * that does not resolve is passed only when `lstatSync` says why. It may be missing (null), or
 * there and known not to be a link (a stat). Or it may be a link (or a runtime that cannot say),
 * which is followed, through every link on the way, by lstat-ing it with a trailing `/.`: ENOENT
 * there means the link dangles, so nothing of the override exists through it. Anything else means
 * where the override lies cannot be told, and the caller must keep the root. That covers an lstat
 * that throws (an unreadable ancestor, a component that is a regular file, a loop further up), a
 * link whose target cannot be reached (it runs through an unreadable directory, or is a loop, which
 * keeps the root even as the final component), and a link that resolves after all. Any of these
 * may be a link into the default root that cannot be seen, so the override may lie inside the root.
 */
function canonicalOverride(runtime: PlatformRuntime, filePath: string): string | null {
  return canonicalPath(runtime, filePath, (unresolved) => {
    try {
      const stat = runtime.lstatSync(unresolved);
      if (stat === null) {
        return true;
      }
      if (!stat.isSymbolicLink()) {
        return true;
      }
      return runtime.lstatSync(`${unresolved}${path.sep}.`) === null;
    } catch {
      return false;
    }
  });
}

/** Whether `inner` is `outer` or lies under it; both canonical. */
function isWithin(inner: string, outer: string): boolean {
  return inner === outer || inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep);
}

type Stat = NonNullable<ReturnType<PlatformRuntime["lstatSync"]>>;

/**
 * Remove one tree agent-statusbar owns, depth first, through the runtime and nothing else:
 * an orphaned entry of the default cache root, or the default cache root itself. Below, "the
 * target" is that orphan or that root.
 *
 * `PlatformRuntime` offers no recursive delete on purpose, so this walks: it can only remove
 * entries it has listed, and `rmdirSync` refuses any directory it has not emptied.
 *
 * Every entry is classified with `lstatSync`, never `statSync`. Through the following stat an
 * orphan named `oldcache` that is really a link to somebody's project directory looks like an
 * ordinary directory, and this function would walk into it and delete its contents while leaving
 * the link itself standing. The rule for links therefore depends on where the link sits:
 *
 * - A target that *is* a link is skipped whole: not entered, and not removed either, since the
 *   user put it there and it costs nothing to leave. This is the reason the config writer refuses
 *   to write through a link (`docs/architecture.md`'s ConfigStore entry), applied to the deletion direction.
 * - A link *inside* the target directory is removed as an entry of that directory, because the
 *   directory is agent-statusbar's own and cannot be removed while the link stands. A link
 *   present when it is classified is never entered or followed: `lstatSync` reports the link, not
 *   what it points at, so it goes to `unlinkSync` on the link's own path and never reaches
 *   `readdirSync`. Unlinking removes a directory entry, and a link's entry is the link; the file or
 *   tree it points at is a different entry, which this walk does not name through that link.
 *
 * Those are classification-time guarantees. The walk is path-based through `PlatformRuntime`,
 * and Node and Bun offer no `openat`/`unlinkat`, so a directory swapped for a link
 * after it was classified can redirect a later path operation: `readdirSync` on it, or
 * `lstatSync`/`unlinkSync` of a path through it. That race is accepted: winning it
 * takes a concurrent writer that already has the user's own access to the 0700 cache root.
 *
 * A target already gone is removed, with nothing counted. A target that is a link, or whose walk
 * left anything behind, failed.
 */
function removeTree(runtime: PlatformRuntime, target: string): RemovalOutcome<never> {
  const removed: Removed = { files: 0, directories: 0, bytes: 0 };
  let stat: Stat | null;
  try {
    stat = runtime.lstatSync(target);
  } catch {
    return { outcome: "failed", path: target };
  }
  if (stat === null) {
    return { outcome: "removed", path: target, removed };
  }
  if (stat.isSymbolicLink()) {
    return { outcome: "failed", path: target };
  }
  return removeEntry(runtime, target, stat, removed)
    ? { outcome: "removed", path: target, removed }
    : { outcome: "failed", path: target };
}

/**
 * Remove one entry inside the target, already classified by `lstatSync`: a directory is emptied and
 * removed, anything else (a file, or a link) is unlinked by its own path. Adds to `removed` only
 * what went, and returns whether this entry went. One that will not go stays, and the walk carries
 * on with its siblings; its parent then cannot be removed either.
 */
function removeEntry(
  runtime: PlatformRuntime,
  target: string,
  stat: Stat,
  removed: Removed,
): boolean {
  try {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      runtime.unlinkSync(target);
      // `unlinkSync` swallows its failures, so whether the entry went is asked of the filesystem.
      if (runtime.lstatSync(target) !== null) {
        return false;
      }
      removed.files++;
      removed.bytes += stat.size;
      return true;
    }
    for (const name of runtime.readdirSync(target)) {
      const child = path.join(target, name);
      const childStat = runtime.lstatSync(child);
      if (!childStat) {
        continue;
      }
      removeEntry(runtime, child, childStat, removed);
    }
    // `rmdirSync` throws rather than swallowing, so returning from it means the directory is gone.
    runtime.rmdirSync(target);
    removed.directories++;
    return true;
  } catch {
    return false;
  }
}
