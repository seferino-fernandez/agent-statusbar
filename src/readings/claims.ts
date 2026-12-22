/**
 * The generation-claim protocol shared by every fenced `Reading` in `ReadingStore`.
 *
 * One entry's container holds `<n>.claim` files, each beside an immutable `<n>.<uuid>.owner`.
 * Acquisition takes the next generation, or refuses while a live owner holds the current one;
 * settling backs off when a higher claim appeared meanwhile; `claimIsCurrent` re-verifies a claim
 * just before the store renames a result into place; pruning drops everything below the
 * high-water generation. No function here knows which reading it serves, so every fenced reading
 * fences its detached refresh behind the same rules.
 *
 * The protocol is a best-effort throttle, not a mutex. Automatic reclaim of an owner that has
 * outlived `ownerTtlMs` retains the known late-contender race: an owner declared dead can still
 * be alive and finish its collection, so its publication is re-verified against the current
 * claim immediately before the rename rather than trusted at acquisition time. What the protocol
 * guarantees is that a superseded worker never overwrites a newer result, and that state cannot
 * grow without bound.
 *
 * Every function here takes the current time as a number rather than reading it from the runtime,
 * because the store captures exactly one clock at construction (see `src/readings/store.ts`).
 */

import path from "node:path";
import { safeLstat, safeRead, safeStat } from "../platform/fsHelpers";
import { POSIX_PERMISSIONS } from "../platform/platformRuntime";
import type { FileStat, PlatformRuntime } from "../platform/platformRuntime";
import { errorCode } from "../platform/primitives";

/** A held generation claim: the caller owns `generation` until it releases or is superseded. */
export interface RefreshClaim {
  readonly containerPath: string;
  readonly generation: string;
  readonly owner: string;
  readonly ownerPath: string;
}

/** The single captured clock plus the bound past which an owner counts as crashed. */
export interface ClaimClock {
  readonly nowMs: number;
  readonly ownerTtlMs: number;
}

interface GenerationFile {
  generation: bigint;
  name: string;
}

/**
 * How far ahead of a store's clock a timestamp may be and still read as age zero: an envelope's
 * `at`, or a file's mtime.
 *
 * A render's store captures its clock once, at render start
 * (`src/providers/registry.ts ProviderRegistry.render`), so anything another process writes
 * while the render runs is ahead by at most the render's lifetime.
 * A detached child, allowed 30 s (`DETACHED_TIMEOUT_MS` in src/widgets/commandRunner.ts), re-reads
 * its clock after collection for pruning and sweeping, so this bound need only cover a render.
 * Hosts kill a status line at about 5 s (`RENDER_INLINE_BUDGET_MS` plus 1 s of
 * headroom in src/widgets/commandRunner.ts). A timestamp further ahead is a clock that moved back,
 * or a forgery: an envelope `at` past the bound is a miss, and an mtime past it is
 * infinitely old.
 */
export const MAX_FUTURE_AT_MS = 5000;

/**
 * How long ago, by `nowMs`, a file was last written, for every cache decision taken on an mtime.
 *
 * An mtime up to {@link MAX_FUTURE_AT_MS} ahead is age zero, because a concurrent writer is
 * legitimately ahead of a clock captured at render start. One further ahead is `Infinity`: it was
 * stamped before a clock step back, so it is past every TTL, and a crashed owner left by an NTP
 * correction neither blocks a refresh nor survives a sweep until real time catches up. A NaN input
 * stays NaN, so every comparison on it fails.
 */
export function mtimeAgeMs(nowMs: number, mtimeMs: number): number {
  return mtimeMs - nowMs > MAX_FUTURE_AT_MS ? Infinity : Math.max(0, nowMs - mtimeMs);
}

/** Handoff argv is untrusted: a generation is a positive decimal, an owner is a v4-shaped UUID. */
const GENERATION_TEXT = /^[1-9]\d*$/;
const OWNER_TEXT = /^[0-9a-f-]{36}$/;
const CLAIM_NAME = /^(\d+)\.claim$/;
const OWNER_NAME = /^(\d+)\.[0-9a-f-]{36}\.owner$/;
const RESULT_NAME = /^(\d+)\.[0-9a-f-]{36}\.result\.json$/;
const TEMP_NAME = /^[0-9a-f-]{36}\.tmp$/;

/** The result file a claim is entitled to publish. Named by generation so readers can order them. */
export function claimResultPath(claim: RefreshClaim): string {
  return path.join(claim.containerPath, `${claim.generation}.${claim.owner}.result.json`);
}

/**
 * Take the next generation for `containerPath`, or refuse when a live owner already holds it.
 *
 * An owner older than `clock.ownerTtlMs` counts as crashed, and its generation is reclaimed.
 */
export function acquireClaim(
  containerPath: string,
  runtime: PlatformRuntime,
  clock: ClaimClock,
): RefreshClaim | null {
  // ReadingStore has already created and repaired the parent reading directory. This call creates
  // only the per-key container, avoiding a second recursive ancestry walk on every cold claim. The
  // link check sits outside the `try`: a non-recursive `mkdir` reports a link as EEXIST, which
  // the catch below would take for an existing container.
  refuseLinkedStoreDirectory(containerPath, runtime);
  try {
    runtime.mkdirSync(containerPath, {
      recursive: false,
      mode: POSIX_PERMISSIONS.PRIVATE_DIR_MODE,
    });
  } catch (error) {
    // A later generation reuses the existing per-key container. Non-recursive mkdir avoids the
    // ancestry walk but reports that ordinary case as EEXIST; every other failure still belongs
    // to the caller's fail-soft storage boundary.
    if (!isAlreadyExists(error)) {
      throw error;
    }
  }

  let taken = 0n;
  while (true) {
    const current = currentGenerationFile(containerPath, ".claim", runtime);
    if (current && ownerIsFresh(containerPath, current, runtime, clock)) {
      return null;
    }

    const generation = (current?.generation ?? 0n) + 1n;
    // A listing that still offers a generation already found taken cannot see the claims that are
    // there: a container this user may write but not read lists as empty. No retry gets past it.
    if (generation <= taken) {
      return null;
    }
    const generationText = generation.toString();
    const owner = crypto.randomUUID();
    const ownerName = `${generationText}.${owner}.owner`;
    const ownerPath = path.join(containerPath, ownerName);
    const claimPath = path.join(containerPath, `${generationText}.claim`);
    try {
      // The owner exists before its immutable generation claim becomes visible. A reader that
      // observes the claim therefore always observes either a live owner or a crashed owner.
      runtime.writeFileSync(ownerPath, owner, {
        mode: POSIX_PERMISSIONS.PRIVATE_FILE_MODE,
        flag: "wx",
      });
      runtime.writeFileSync(claimPath, ownerName, {
        mode: POSIX_PERMISSIONS.PRIVATE_FILE_MODE,
        flag: "wx",
      });
      if (!settleClaim(containerPath, generation, runtime, clock)) {
        safeUnlink(ownerPath, runtime);
        return null;
      }
      return { containerPath, generation: generationText, owner, ownerPath };
    } catch (error) {
      safeUnlink(ownerPath, runtime);
      // Another contender wrote this generation's claim first; retry against its successor.
      if (isAlreadyExists(error)) {
        taken = generation;
        continue;
      }
      return null;
    }
  }
}

/**
 * Throw when a symbolic link stands at `dirPath`, one of the store's own directories: a reading
 * directory `<root>/<name>` or an entry's container `<root>/<name>/<hash>`.
 *
 * Each site that creates one of those directories calls this first, on the exact path it is about
 * to create, because the creation is not safe through a link: `mkdirSync` with a mode chmods the
 * path it is given (`BunRuntimeAdapter.mkdirSync` in `src/platform/platformRuntime.ts`), `chmod`
 * follows links, and every entry written afterwards would land wherever the link points. A link is
 * refused whether it points at a directory or at nothing, so `lstat`. The throw takes the caller's
 * existing fail-soft path: the claim is not acquired or the value is not published, and the link is
 * left alone, as `inspectCacheRoot` and `sweepReadingDirectory` in `src/readings/audit.ts` leave
 * it. The cache root itself is never checked: a linked root is the user's choice of where the
 * cache lives.
 */
export function refuseLinkedStoreDirectory(dirPath: string, runtime: PlatformRuntime): void {
  if (runtime.lstatSync(dirPath)?.isSymbolicLink()) {
    throw new Error(`a symbolic link stands where a store directory belongs: ${dirPath}`);
  }
}

/** Give up ownership. The claim file stays: generations are immutable, only owners come and go. */
export function releaseClaim(claim: RefreshClaim, runtime: PlatformRuntime): void {
  safeUnlink(claim.ownerPath, runtime);
}

/**
 * Rebuild a claim from detached-refresh argv, accepting it only if it is still the current one.
 *
 * The child process is trusted no further than a stranger: malformed generation or owner text is
 * refused outright, and a well-formed pair that has since been superseded is refused as well.
 */
export function claimFromHandoff(
  containerPath: string,
  generation: string,
  owner: string,
  runtime: PlatformRuntime,
): RefreshClaim | null {
  if (!GENERATION_TEXT.test(generation) || !OWNER_TEXT.test(owner)) {
    return null;
  }
  const claim: RefreshClaim = {
    containerPath,
    generation,
    owner,
    ownerPath: path.join(containerPath, `${generation}.${owner}.owner`),
  };
  return claimIsCurrent(claim, runtime) ? claim : null;
}

/**
 * Is this claim still the highest generation, still pointed at by its claim file, and still owned?
 *
 * Checked immediately before a rename rather than once at acquisition, because a late contender
 * may have taken over while this worker was collecting.
 */
export function claimIsCurrent(claim: RefreshClaim, runtime: PlatformRuntime): boolean {
  try {
    const current = currentGenerationFile(claim.containerPath, ".claim", runtime);
    if (!current || current.generation !== BigInt(claim.generation)) {
      return false;
    }
    const ownerName = `${claim.generation}.${claim.owner}.owner`;
    if (safeRead(path.join(claim.containerPath, current.name), runtime) !== ownerName) {
      return false;
    }
    return runtime.statSync(claim.ownerPath)?.isFile() === true;
  } catch {
    return false;
  }
}

/**
 * Is a refresh in flight in this container right now?
 *
 * This is exactly the predicate {@link acquireClaim} refuses on (the current generation's claim
 * naming an owner file that has touched disk within `ownerTtlMs`), exposed so the cache sweep can
 * ask it. `claimIsCurrent` cannot answer it: that function checks whether *one named* owner still
 * holds the claim, and a sweep has no owner in hand, only a directory. Asking the same question
 * through the same two helpers is what keeps the sweep from reaping a container out from under a
 * worker that is still collecting into it.
 */
export function containerHasLiveOwner(
  containerPath: string,
  runtime: PlatformRuntime,
  clock: ClaimClock,
): boolean {
  try {
    const current = currentGenerationFile(containerPath, ".claim", runtime);
    return current !== null && ownerIsFresh(containerPath, current, runtime, clock);
  } catch {
    return false;
  }
}

/**
 * Did the current claim's owner never release it, however long ago it was taken?
 *
 * A worker releases its claim when it has published. So a remaining owner is one still working, one
 * whose collection failed (`ReadingStore.runHandoff` keeps it), or one that was killed.
 */
export function currentClaimIsUnreleased(containerPath: string, runtime: PlatformRuntime): boolean {
  try {
    const current = currentGenerationFile(containerPath, ".claim", runtime);
    return current !== null && currentOwner(containerPath, current, runtime) !== null;
  } catch {
    return false;
  }
}

/** The newest published result, or null when nothing has been published yet. */
export function latestResultPath(containerPath: string, runtime: PlatformRuntime): string | null {
  const result = currentGenerationFile(containerPath, ".result.json", runtime);
  return result ? path.join(containerPath, result.name) : null;
}

/**
 * Drop everything below the high-water generation, plus owners and in-flight temps past `ownerTtlMs`.
 *
 * The high water mark is recomputed from disk rather than taken from the settling generation, so a
 * newer generation that settled concurrently is followed instead of deleted. The retained claim's
 * own owner is never pruned: it is the live worker.
 *
 * A temp file (`<uuid>.tmp`) is a rename-destination written with `flag: "wx"` before its actual
 * publish. A temp older than the owner TTL belongs to a writer the protocol already treats as dead:
 * a crashed or SIGKILLED publisher. If such a writer is somehow still alive, its rename throws,
 * `publishResult` catches it and returns false, and nothing is corrupted. A temp younger than the TTL
 * is left alone: it may be a concurrent publisher's in-flight write.
 */
export function pruneSupersededClaims(
  containerPath: string,
  settledGeneration: bigint,
  runtime: PlatformRuntime,
  clock: ClaimClock,
): void {
  const entries = runtime.readdirSync(containerPath);
  let highWaterGeneration = settledGeneration;
  for (const name of entries) {
    const digits = (CLAIM_NAME.exec(name) ?? RESULT_NAME.exec(name))?.[1];
    if (digits === undefined) {
      continue;
    }
    const generation = BigInt(digits);
    if (generation > highWaterGeneration) {
      highWaterGeneration = generation;
    }
  }

  const retainedOwner = safeRead(path.join(containerPath, `${highWaterGeneration}.claim`), runtime);
  for (const name of entries) {
    const settled = (CLAIM_NAME.exec(name) ?? RESULT_NAME.exec(name))?.[1];
    if (settled !== undefined && BigInt(settled) < highWaterGeneration) {
      safeUnlink(path.join(containerPath, name), runtime);
      continue;
    }

    const owner = OWNER_NAME.exec(name);
    if (owner && name !== retainedOwner) {
      const ownerStat = safeStat(path.join(containerPath, name), runtime);
      if (ownerStat && mtimeAgeMs(clock.nowMs, ownerStat.mtimeMs) > clock.ownerTtlMs) {
        safeUnlink(path.join(containerPath, name), runtime);
      }
      continue;
    }

    const temp = TEMP_NAME.exec(name);
    if (!temp) {
      continue;
    }
    const tempStat = safeLstat(path.join(containerPath, name), runtime);
    if (tempStat === null || tempStat.isSymbolicLink()) {
      continue;
    }
    if (mtimeAgeMs(clock.nowMs, tempStat.mtimeMs) > clock.ownerTtlMs) {
      safeUnlink(path.join(containerPath, name), runtime);
    }
  }
}

/**
 * Confirm this generation is still the highest after writing its claim, backing off if not.
 *
 * Two contenders can both create their claim files; the one that sees a higher claim on the way
 * out yields, so at most one refresh proceeds per generation race. Lower claims and expired lower
 * owners are swept here so a settled container never accumulates them.
 */
function settleClaim(
  containerPath: string,
  currentGeneration: bigint,
  runtime: PlatformRuntime,
  clock: ClaimClock,
): boolean {
  const entries = runtime.readdirSync(containerPath);
  let latestGeneration = 0n;
  for (const name of entries) {
    const claim = CLAIM_NAME.exec(name)?.[1];
    if (claim !== undefined) {
      const generation = BigInt(claim);
      if (generation > latestGeneration) {
        latestGeneration = generation;
      }
    }
  }
  if (latestGeneration !== currentGeneration) {
    return false;
  }

  for (const name of entries) {
    const claim = CLAIM_NAME.exec(name)?.[1];
    if (claim !== undefined && BigInt(claim) < currentGeneration) {
      safeUnlink(path.join(containerPath, name), runtime);
      continue;
    }
    const owner = OWNER_NAME.exec(name)?.[1];
    if (owner === undefined || BigInt(owner) >= currentGeneration) {
      continue;
    }
    const ownerPath = path.join(containerPath, name);
    const stat = runtime.statSync(ownerPath);
    if (stat && mtimeAgeMs(clock.nowMs, stat.mtimeMs) > clock.ownerTtlMs) {
      safeUnlink(ownerPath, runtime);
    }
  }
  return true;
}

/** The highest-numbered `.claim` or `.result.json` in the container. Readers select on this. */
function currentGenerationFile(
  containerPath: string,
  suffix: ".claim" | ".result.json",
  runtime: PlatformRuntime,
): GenerationFile | null {
  let current: GenerationFile | null = null;
  for (const name of runtime.readdirSync(containerPath)) {
    const digits = (suffix === ".claim" ? CLAIM_NAME.exec(name) : RESULT_NAME.exec(name))?.[1];
    // A leading-zero generation would compare equal to its canonical form under BigInt but
    // occupy a different file name, so only canonical decimals participate.
    if (digits === undefined || !/^(?:0|[1-9]\d*)$/.test(digits)) {
      continue;
    }
    const generation = BigInt(digits);
    if (!current || generation > current.generation) {
      current = { generation, name };
    }
  }
  return current;
}

/** Does the current claim name an owner that has touched disk within `ownerTtlMs`? */
function ownerIsFresh(
  containerPath: string,
  claim: GenerationFile,
  runtime: PlatformRuntime,
  clock: ClaimClock,
): boolean {
  const owner = currentOwner(containerPath, claim, runtime);
  // An owner stamped before a clock step back is infinitely old: crashed, never live.
  return owner !== null && mtimeAgeMs(clock.nowMs, owner.mtimeMs) <= clock.ownerTtlMs;
}

/** The owner file `claim` names, or null when it names none or its owner has let go. */
function currentOwner(
  containerPath: string,
  claim: GenerationFile,
  runtime: PlatformRuntime,
): FileStat | null {
  const ownerName = safeRead(path.join(containerPath, claim.name), runtime);
  // The claim's content is a bare file name inside the container, never a path to somewhere else.
  if (!ownerName || path.basename(ownerName) !== ownerName) {
    return null;
  }
  const generation = OWNER_NAME.exec(ownerName)?.[1];
  if (generation === undefined || BigInt(generation) !== claim.generation) {
    return null;
  }
  return safeStat(path.join(containerPath, ownerName), runtime);
}

function isAlreadyExists(error: unknown): boolean {
  return errorCode(error) === "EEXIST";
}

/** Best-effort removal: a claim that cannot be cleaned up is reclaimed by its TTL instead. */
export function safeUnlink(filePath: string, runtime: PlatformRuntime): void {
  try {
    runtime.unlinkSync(filePath);
  } catch {
    // Left in place for its TTL to reclaim.
  }
}
