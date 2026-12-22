/**
 * Cache-root inspection and dormant-entry retention sweeping for `ReadingStore`.
 *
 * `inspectCacheRoot` and `sweepReadingDirectory` share the exact same `staleEntries` predicate so
 * that the number `doctor` reports and the entries `--fix` or detached refresh children remove
 * cannot disagree.
 */

import path from "node:path";
import { safeLstat, safeReaddir } from "../platform/fsHelpers";
import { POSIX_PERMISSIONS } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { containerHasLiveOwner, latestResultPath, mtimeAgeMs } from "./claims";
import { declarationNamed, KNOWN_READING_NAMES, ROOT_OVERRIDE_ENV } from "./registry";
import type { ReadingStore, SweepResult } from "./registry";

const DIRECTORY_MODE = POSIX_PERMISSIONS.PRIVATE_DIR_MODE;
const FILE_MODE = POSIX_PERMISSIONS.PRIVATE_FILE_MODE;

/**
 * How long an entry nothing has touched is kept before the sweep reaps it.
 *
 * A week of dormancy: every reading here is keyed on something a person works in (a repository,
 * a worktree, a session transcript, a shell command), and a week is the shortest span that
 * survives a holiday, a sprint spent in one other repo, and a laptop left shut over Christmas
 * without ever throwing away a key somebody is still using. The cost of being wrong is one
 * re-collection, not a lost value.
 *
 * The rejected alternative was a count cap ("keep the newest N entries"). It bounds the directory,
 * which age alone does not, but it prices eviction in *other* entries' activity: a day spent in
 * fifty worktrees would evict the repository the owner works in daily, and the cap that avoids
 * that is large enough to bound nothing. Age answers the actual question (is anyone still using
 * this key?), and a directory whose every key was touched this week is a directory that has earned
 * its size.
 */
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long a container that holds a claim but no published result is kept, and cursor temps.
 *
 * 120x the 30 s owner TTL (`DEFAULT_OWNER_TTL_MS`). These are the crashed and killed refreshes,
 * each a `.claim` and an `.owner` that no successor will ever supersede because nothing ever
 * visits that key again. One hour is two orders of magnitude past the point at which the claim
 * protocol itself declares an owner dead, so a container reaped here cannot plausibly be a slow
 * collector; it is a grave.
 *
 * The rejected alternative was reaping at the owner TTL itself. It would clear the leak sooner and
 * would race exactly the case the protocol already documents as unsafe: an owner declared dead can
 * still be alive and about to publish, and unlinking its claim underneath it turns a harmless late
 * write into a container rebuilt from generation 1 while a generation-2 result is in flight.
 *
 * Cursor temps (reading-directory level `.<hash>.<uuid>.tmp` files) use this bound: a cursor
 * publishes in milliseconds, so an hour-old temp is certainly a leak from a killed or crashed write.
 */
const UNSETTLED_MS = 60 * 60 * 1000;

/** How often the detached child re-sweeps one reading. One hour of directory growth is nothing. */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** The throttle marker. Dot-prefixed so it can never collide with a sha256 entry name. */
const SWEEP_MARKER = ".swept";

/** One entry the sweep has decided to remove, resolved to the exact paths that removes. */
interface StaleEntry {
  /** Files to unlink, and directories to `rmdir` after them, deepest first. */
  files: Array<string>;
  directories: Array<string>;
  bytes: number;
}

/** What one walk of a container found: its files, directories and links, and their size. */
interface ContainerContents {
  files: Array<string>;
  directories: Array<string>;
  symlinks: Array<string>;
  bytes: number;
  newestMtimeMs: number | null;
}

/** One reading directory, counted: its entries, how many of them are insecure, and its links. */
interface ReadingDirectoryCount {
  entries: number;
  insecure: number;
  /** Link paths relative to the directory, for `inspect` to name and everything else to avoid. */
  symlinks: Array<string>;
}

/** Inspect the cache root, classifying declared readings, orphans, permissions, staleness, and symlinks. */
export function inspectCacheRoot(
  root: string | null,
  runtime: PlatformRuntime,
  nowMs: number,
): ReturnType<ReadingStore["inspect"]> {
  const overridden = Boolean(safeEnv(runtime, ROOT_OVERRIDE_ENV));
  if (!root) {
    return { root: null, overridden, readings: [], orphans: [], symlinks: [] };
  }

  const readings: ReturnType<ReadingStore["inspect"]>["readings"] = [];
  const orphans: ReturnType<ReadingStore["inspect"]>["orphans"] = [];
  const symlinks: Array<string> = [];
  for (const name of safeReaddir(root, runtime).sort()) {
    const entry = path.join(root, name);
    const stat = safeLstat(entry, runtime);
    if (!stat) {
      continue;
    }
    // A link at the root is somebody's own arrangement: reported so it is visible, classified
    // as neither a reading nor an orphan so that no code path can be asked to remove it.
    if (stat.isSymbolicLink()) {
      symlinks.push(name);
      continue;
    }
    const declaration = declarationNamed(name);
    // A non-directory at a declared name is an orphan too: while it holds the name the reading's
    // directory cannot be created, so that reading is never stored again.
    if (!declaration || !stat.isDirectory()) {
      orphans.push({ name, directory: stat.isDirectory() });
      continue;
    }
    const measured = measureReadingDirectory(entry, runtime);
    symlinks.push(...measured.symlinks.map((link) => path.join(name, link)));
    readings.push({
      name,
      entries: measured.entries,
      insecure: measured.insecure,
      stale: staleEntries(entry, declaration.ownerTtlMs, runtime, nowMs).length,
    });
  }
  return { root, overridden, readings, orphans, symlinks };
}

/**
 * Is `directory` past its hourly sweep? One `lstat`, so a render can ask.
 *
 * A marker stamped before a clock step back is infinitely old, so it throttles nothing.
 */
export function sweepIsDue(directory: string, runtime: PlatformRuntime, nowMs: number): boolean {
  const marker = safeLstat(path.join(directory, SWEEP_MARKER), runtime);
  return !marker || mtimeAgeMs(nowMs, marker.mtimeMs) >= SWEEP_INTERVAL_MS;
}

/** Reap dormant entries from one declared reading directory, honoring its hourly `.swept` marker unless `force` is set. */
export function sweepReadingDirectory(
  root: string | null,
  name: string,
  runtime: PlatformRuntime,
  nowMs: number,
  force: boolean,
): SweepResult {
  const removed: SweepResult = { files: 0, containers: 0, bytes: 0 };
  // Declared names are single path components, so this also keeps the sweep inside the root.
  const declaration = declarationNamed(name);
  if (!root || !declaration) {
    return removed;
  }
  const directory = path.join(root, declaration.name);
  // `lstat`, so that a reading directory replaced by a link to somewhere else is not swept.
  const directoryStat = safeLstat(directory, runtime);
  if (!directoryStat || directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
    return removed;
  }

  if (!force && !sweepIsDue(directory, runtime, nowMs)) {
    return removed;
  }

  for (const entry of staleEntries(directory, declaration.ownerTtlMs, runtime, nowMs)) {
    try {
      for (const filePath of entry.files) {
        runtime.unlinkSync(filePath);
        removed.files++;
      }
      // Deepest first: `rmdirSync` refuses a directory that still holds anything, which is what
      // turns "one unlink failed" into a container that survives to be swept again rather than
      // a half-emptied one reported as removed.
      for (const dirPath of entry.directories) {
        runtime.rmdirSync(dirPath);
        removed.containers++;
      }
      removed.bytes += entry.bytes;
    } catch {
      // One entry's failure is not the sweep's. The next pass sees whatever survived.
    }
  }

  // The marker is written whether or not anything was removed: it records that the walk happened,
  // and a directory with nothing to reap is exactly the one that must not be walked again soon.
  try {
    runtime.writeFileSync(path.join(directory, SWEEP_MARKER), "", { mode: FILE_MODE });
  } catch {
    // No marker means the next child sweeps again: wasteful, never wrong.
  }
  return removed;
}

/** Sweep every reading this build declares, each behind its own hourly marker. */
export function sweepEveryReading(
  root: string | null,
  runtime: PlatformRuntime,
  nowMs: number,
): void {
  for (const name of KNOWN_READING_NAMES) {
    sweepReadingDirectory(root, name, runtime, nowMs, false);
  }
}

/**
 * Which entries of one reading directory the policy condemns, and what removing each one takes.
 *
 * Shared by `sweep` and `inspect` so that the number `doctor` reports and the number `--fix`
 * removes cannot disagree: there is one predicate, asked twice.
 *
 * A live owner vetoes removal at any age. Otherwise a container is judged against
 * {@link RETENTION_MS} once it holds a published result and against {@link UNSETTLED_MS} while
 * it holds none, by the newest mtime anywhere inside it: the newest, because a container is one
 * entry and any activity in it is activity on that key.
 *
 * Every name is classified with `lstat`. A symbolic link is never condemned, whatever it points
 * at and whatever its age: a `<hash>.json` that is really a link stats as an ordinary old file
 * through `statSync`, and unlinking it after resolving the target is how a cache sweep deletes a
 * file agent-statusbar never wrote. A container that holds a link anywhere inside it is left whole for
 * the same reason: removing it would mean either following the link or leaving a directory the
 * sweep has already reported as gone. Both hold for what `lstat` saw at classification time; see
 * `walkContainer` for the swap race this accepts.
 */
function staleEntries(
  directory: string,
  ownerTtlMs: number,
  runtime: PlatformRuntime,
  nowMs: number,
): Array<StaleEntry> {
  const stale: Array<StaleEntry> = [];
  for (const name of safeReaddir(directory, runtime)) {
    if (name === SWEEP_MARKER) {
      continue;
    }
    const candidate = path.join(directory, name);
    const stat = safeLstat(candidate, runtime);
    if (!stat || stat.isSymbolicLink()) {
      continue;
    }

    if (!stat.isDirectory()) {
      // A cursor entry, or a publication temp that outlived its rename. Both are one file whose
      // mtime is the last time anything cared about that key. Cursor temps (named
      // `.<hash>.<uuid>.tmp`) are judged against UNSETTLED_MS; a cursor publishes in milliseconds,
      // so an hour-old temp is a leak.
      const isCursorTemp = name.startsWith(".") && name.endsWith(".tmp");
      const ttlMs = isCursorTemp ? UNSETTLED_MS : RETENTION_MS;
      if (mtimeAgeMs(nowMs, stat.mtimeMs) > ttlMs) {
        stale.push({ files: [candidate], directories: [], bytes: stat.size });
      }
      continue;
    }

    // An owner's mtime contributes to its container's newest mtime. With every declared owner
    // TTL below UNSETTLED_MS (1 h), the container-age check also preserves it when the clocks
    // disagree, so this check is not separately observable. Still share the post-collect
    // clock on the handoff path: one clock per sweep decision.
    if (containerHasLiveOwner(candidate, runtime, { nowMs, ownerTtlMs })) {
      continue;
    }
    const contents = walkContainer(candidate, runtime);
    if (contents.symlinks.length > 0) {
      continue;
    }
    const settled = latestResultPath(candidate, runtime) !== null;
    const newestMtimeMs = contents.newestMtimeMs ?? stat.mtimeMs;
    if (mtimeAgeMs(nowMs, newestMtimeMs) <= (settled ? RETENTION_MS : UNSETTLED_MS)) {
      continue;
    }
    stale.push({
      files: contents.files,
      directories: [...contents.directories, candidate],
      bytes: contents.bytes,
    });
  }
  return stale;
}

/**
 * Every path inside one container, deepest directory first, with its size and newest mtime.
 *
 * Classified with `lstat`, so a link present when an entry is classified is never entered or
 * followed: `directories` names only what were real directories under `container` and `files`
 * only what were real files under it. Links are collected rather than ignored, because their
 * presence is what vetoes the removal.
 *
 * That holds at classification time only. This walk, and `sweep`'s removal of what it returns, is
 * path-based through `PlatformRuntime`, with no `openat`/`unlinkat` in Node or Bun, so
 * a directory swapped for a link after it was classified can redirect a later path operation:
 * `readdirSync` on it, or `lstat`/`unlink` of a path through it. That race is accepted:
 * winning it takes a concurrent writer that already has the user's own access to the 0700
 * cache root.
 */
function walkContainer(container: string, runtime: PlatformRuntime): ContainerContents {
  const files: Array<string> = [];
  const directories: Array<string> = [];
  const symlinks: Array<string> = [];
  let bytes = 0;
  let newestMtimeMs: number | null = null;

  const pending = [container];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    for (const name of safeReaddir(current, runtime)) {
      const candidate = path.join(current, name);
      const stat = safeLstat(candidate, runtime);
      if (!stat) {
        continue;
      }
      if (stat.isSymbolicLink()) {
        symlinks.push(candidate);
        continue;
      }
      if (stat.isDirectory()) {
        directories.unshift(candidate);
        pending.push(candidate);
        continue;
      }
      files.push(candidate);
      bytes += stat.size;
      if (newestMtimeMs === null || stat.mtimeMs > newestMtimeMs) {
        newestMtimeMs = stat.mtimeMs;
      }
    }
  }
  return { files, directories, symlinks, bytes, newestMtimeMs };
}

/**
 * Count one reading directory: files are entries, directories are only containers.
 *
 * `insecure` is the number of files wider than 0o600 and directories wider than 0o700; the
 * store repairs modes on every write, so a non-zero count means something else created the path.
 * A runtime that cannot report a mode contributes nothing rather than a false alarm.
 *
 * Dot-prefixed names are skipped. The store's own bookkeeping is dot-prefixed (the `.swept`
 * marker, and the `.<hash>.<uuid>.tmp` a cursor publishes through), and none of it is a cached
 * entry. Counting the marker would put one phantom file on every reading's `doctor` line for
 * the rest of the cache's life, and a reader comparing "3 file(s)" against three keys would find
 * four. Nothing is lost by not auditing their modes: both are written by this module at 0o600,
 * and leaked cursor temps are reaped by the sweep after `UNSETTLED_MS` while in-container
 * publication temps are cleaned up on the next publish into that container once older than the
 * owner TTL.
 *
 * Classified with `lstat`, in step with {@link staleEntries}. A symbolic link is reported
 * separately and never counted or descended into: counting it would claim as a cached entry a
 * file the store neither wrote nor may remove, and descending it would count somebody else's tree
 * as this reading's entries.
 */
function measureReadingDirectory(
  directory: string,
  runtime: PlatformRuntime,
): ReadingDirectoryCount {
  let entries = 0;
  let insecure = 0;
  const symlinks: Array<string> = [];

  const pending = [directory];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    for (const name of safeReaddir(current, runtime)) {
      if (name.startsWith(".")) {
        continue;
      }
      const candidate = path.join(current, name);
      const stat = safeLstat(candidate, runtime);
      if (!stat) {
        continue;
      }
      if (stat.isSymbolicLink()) {
        symlinks.push(path.relative(directory, candidate));
        continue;
      }
      const permitted = stat.isDirectory() ? DIRECTORY_MODE : FILE_MODE;
      if (stat.mode !== undefined && (stat.mode & 0o777 & ~permitted) !== 0) {
        insecure++;
      }
      if (stat.isDirectory()) {
        pending.push(candidate);
        continue;
      }
      entries++;
    }
  }

  return { entries, insecure, symlinks };
}

function safeEnv(runtime: PlatformRuntime, name: string): string | undefined {
  try {
    return runtime.env(name);
  } catch {
    return undefined;
  }
}
