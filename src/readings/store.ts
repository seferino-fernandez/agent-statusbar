/**
 * `ReadingStore`: the one owner of every persistent on-disk reading and every detached refresh.
 *
 * Every reading shares:
 *
 *   - one cache root (`AGENT_STATUSBAR_CACHE_DIR`, else `XDG_CACHE_HOME/agent-statusbar` when absolute, else
 *     `~/.cache/agent-statusbar`), so there is one directory to inspect and one to delete;
 *   - one envelope (`{ v, at, fp?, value }`) with one set of hard-invalid rules;
 *   - one publication path (write a `wx` temp beside the target, then rename);
 *   - one permission invariant (0o700 directories, 0o600 files, repaired on every write), applied
 *     only to the store's own directories: a symbolic link where one of them belongs is refused,
 *     never followed;
 *   - one detached-refresh protocol, in `src/readings/claims.ts`;
 *   - one rule for when a render collects a value itself (`InlineCollection`).
 *
 * Reading declarations and interfaces live in `src/readings/registry.ts`; cache-root inspection
 * and dormant-entry sweeping live in `src/readings/audit.ts`.
 */

import path from "node:path";
import { POSIX_PERMISSIONS } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { inspectCacheRoot, sweepEveryReading, sweepIsDue, sweepReadingDirectory } from "./audit";
import {
  acquireClaim,
  claimFromHandoff,
  claimIsCurrent,
  claimResultPath,
  currentClaimIsUnreleased,
  latestResultPath,
  MAX_FUTURE_AT_MS,
  pruneSupersededClaims,
  refuseLinkedStoreDirectory,
  releaseClaim,
  safeUnlink,
} from "./claims";
import type { ClaimClock, RefreshClaim } from "./claims";
import { readingStoreRoot } from "./registry";
import type {
  CursorReading,
  CursorReadingDefinition,
  FencedReading,
  FencedReadingDefinition,
  ReadingDefinition,
  ReadingResult,
  ReadingStore,
  SweepResult,
} from "./registry";

/** The internal CLI verb a detached refresh relaunches into (`src/commands/refresh.ts`). */
const REFRESH_COMMAND = "__refresh";
const DIRECTORY_MODE = POSIX_PERMISSIONS.PRIVATE_DIR_MODE;
const FILE_MODE = POSIX_PERMISSIONS.PRIVATE_FILE_MODE;

interface Envelope {
  v: number;
  at: number;
  fp?: string;
  /** How long collecting `value` took, on a fenced reading. */
  ms?: number;
  value: unknown;
}

/** Another build, or anything else, may have written the file, so no field's type is known. */
type ParsedEnvelope = { readonly [K in keyof Envelope]?: unknown };

const MISS = { state: "miss" } as const;

/**
 * Create a store bound to one runtime and one clock.
 *
 * The clock is captured once: this binary runs once per statusline refresh, and a render in which
 * an entry is fresh at one widget and stale at the next is a bug nobody can reproduce. A detached
 * handoff alone re-reads `runtime.now()` after collection for its prune and sweep decisions.
 *
 * The render path never calls this directly; it reaches its store through
 * {@link memoizeReadingStore}. Detached refresh children and `doctor` call it on their own clock.
 */
export function createReadingStore(runtime: PlatformRuntime, now: Date): ReadingStore {
  return new DiskReadingStore(runtime, now);
}

/**
 * One store for one caller-defined lifecycle, normally one render, built on first use.
 *
 * ProviderRegistry creates one per render from the render clock it already captured, and hands
 * the same function to every collector and widget context, so a render holds one store, one clock
 * and one root resolution however many readings it takes. Construction waits for the first call,
 * so a render whose layout takes no reading never resolves the cache root at all.
 *
 * It is a plain function rather than a getter on a context because the registry spread-copies
 * contexts, and a spread invokes getters: a getter would build a store on every copy. Copying a
 * function copies the reference, and every copy closes over the same memo.
 */
export function memoizeReadingStore(runtime: PlatformRuntime, now: Date): () => ReadingStore {
  let store: ReadingStore | undefined;
  return () => (store ??= createReadingStore(runtime, now));
}

class DiskReadingStore implements ReadingStore {
  readonly root: string | null;
  private readonly nowMs: number;

  constructor(
    private readonly runtime: PlatformRuntime,
    now: Date,
  ) {
    this.root = readingStoreRoot(runtime);
    this.nowMs = now.getTime();
  }

  open<T, I>(definition: FencedReadingDefinition<T, I>): FencedReading<T, I>;
  open<T, I>(definition: CursorReadingDefinition<T, I>): CursorReading<T, I>;
  open<T, I>(
    definition: FencedReadingDefinition<T, I> | CursorReadingDefinition<T, I>,
  ): FencedReading<T, I> | CursorReading<T, I> {
    return definition.collect
      ? new DiskFencedReading(this, definition)
      : new DiskCursorReading(this, definition);
  }

  async runHandoff<T, I>(
    definition: ReadingDefinition<T, I>,
    handoff: { input: unknown; generation: string; owner: string },
  ): Promise<boolean> {
    if (!definition.collect || this.readingDirectory(definition) === null) {
      return false;
    }

    const input = handoff.input as I;
    let claim: RefreshClaim | null;
    try {
      // The hash is re-derived from the handed-off input rather than trusted from argv, so a child
      // launched with a mismatched input lands in a container where its claim is not current.
      const container = this.entryPath(definition, input);
      // Unreachable: `entryPath` returns null only where `readingDirectory` does, and the guard
      // above has already returned for those.
      if (!container) {
        return false;
      }
      this.ensureReadingDirectory(definition);
      claim = claimFromHandoff(container, handoff.generation, handoff.owner, this.runtime);
    } catch {
      return false;
    }
    if (!claim) {
      return false;
    }

    let keepOwner = false;
    try {
      // The fingerprint is observed before collecting, as `at` already is, so a source change that
      // lands while `collect` runs is stored as a mismatch and the next read is stale rather than
      // the pre-change value served fresh until the TTL expires. It reads paths from
      // the handed-off input before `collect` re-validates that input, which is accepted: the input
      // comes from this user's cache under a live claim, the fingerprint's reads are confined, and
      // nothing is published unless collection succeeds.
      const fingerprint = definition.freshness?.fingerprint?.(input);
      const startedMs = this.runtime.now().getTime();
      let value: T | null;
      try {
        value = await definition.collect(input, this.runtime);
      } catch {
        value = null;
      }
      // Collection can outlast the future-mtime bound. Prune and sweep share one fresh clock so
      // writes made by other processes during collection are not mistaken for old files.
      const postCollectMs = this.runtime.now().getTime();
      // A failed collection, null or a throw, leaves prior results untouched and keeps its owner, so
      // the claim refuses new refreshes until the owner write is `ownerTtlMs` old.
      if (value === null) {
        keepOwner = true;
        return false;
      }
      if (!claimIsCurrent(claim, this.runtime)) {
        return false;
      }
      const published = this.publishResult(
        claim,
        this.envelope(definition, value, fingerprint, postCollectMs - startedMs),
        definition,
        postCollectMs,
      );
      // The one place a sweep runs unattended. It is here rather than in the render's refresh because
      // this is the detached child: the parent render has already been answered and exited, so the
      // directory walk costs a statusline nothing. After the publish, never before it: a value the
      // caller is waiting for must not queue behind a reap.
      //
      // Every known reading, not just this one. The cursor readings, one per transcript interpreter,
      // publish straight to their files and never reach `runHandoff` at all, so a child that swept
      // only its own directory would leave them to grow forever, and each is keyed per session
      // transcript, the fastest-growing key spaces in the root. Each directory has its
      // own `.swept` marker, so whichever child happens to run reaps the whole root about once an
      // hour and no directory is walked more often than that.
      if (published) {
        sweepEveryReading(this.root, this.runtime, postCollectMs);
      }
      return published;
    } catch {
      return false;
    } finally {
      if (!keepOwner) {
        releaseClaim(claim, this.runtime);
      }
    }
  }

  inspect(): ReturnType<ReadingStore["inspect"]> {
    return inspectCacheRoot(this.root, this.runtime, this.nowMs);
  }

  sweep(name: string, options?: { force?: boolean }): SweepResult {
    return sweepReadingDirectory(
      this.root,
      name,
      this.runtime,
      this.nowMs,
      options?.force === true,
    );
  }

  clock(ownerTtlMs: number): ClaimClock {
    return { nowMs: this.nowMs, ownerTtlMs };
  }

  currentMs(): number {
    return this.nowMs;
  }

  platform(): PlatformRuntime {
    return this.runtime;
  }

  /**
   * `<root>/<name>`, or null on an inert store or an unusable reading name.
   *
   * A name must be one path component: it is a directory under the root, not a path expression,
   * and a definition that tries to escape the root is treated as having no storage at all. Every
   * declared name already is one; this is checked on the runtime value all the same, because a
   * definition's name is data that crosses no type check once it is built.
   */
  readingDirectory<T, I>(definition: ReadingDefinition<T, I>): string | null {
    const name: string = definition.name;
    if (!this.root || !name || name.includes("/") || name === "." || name === "..") {
      return null;
    }
    return path.join(this.root, name);
  }

  /**
   * The path holding one entry: `<hash>.json` for a cursor, `<hash>/` for a fenced reading.
   *
   * The key is hashed rather than embedded so that an entry path can never leak a project path,
   * an account email, or a shell command into a directory listing, and so no key can collide with
   * the store's own file-name grammar.
   */
  entryPath<T, I>(definition: ReadingDefinition<T, I>, input: I): string | null {
    const directory = this.readingDirectory(definition);
    if (!directory) {
      return null;
    }
    const hash = new Bun.CryptoHasher("sha256").update(definition.key(input)).digest("hex");
    return definition.collect ? path.join(directory, hash) : path.join(directory, `${hash}.json`);
  }

  /**
   * Create `<root>/<name>` with the store's mode before anything is written under it.
   *
   * A recursive `mkdir` of the entry container would create this directory too, but it would not
   * touch it when it already exists, so a reading directory left at 0o755 by an older build, or
   * by a user's umask, would stay world-readable forever. The adapters chmod the exact path they
   * are given, so naming it explicitly is what repairs a real directory there.
   *
   * A symbolic link at this path is refused with a throw, never created through or chmodded:
   * `chmod` follows the link, so the repair would land on whatever directory it points at, outside
   * the cache, and every entry after it would be written there. See
   * {@link refuseLinkedStoreDirectory}. The root above this path is not checked.
   */
  ensureReadingDirectory<T, I>(definition: ReadingDefinition<T, I>): void {
    const directory = this.readingDirectory(definition);
    // Both callers get here only for a definition whose reading directory they have already
    // resolved, so `directory` is always set.
    if (directory) {
      refuseLinkedStoreDirectory(directory, this.runtime);
      this.runtime.mkdirSync(directory, { recursive: true, mode: DIRECTORY_MODE });
    }
  }

  /**
   * Serialize one value. The caller supplies the fingerprint because only it knows when the source
   * was observed: before `collect` for a fenced reading, at publish for a cursor.
   */
  envelope<T, I>(
    definition: ReadingDefinition<T, I>,
    value: T,
    fingerprint: string | undefined,
    collectMs?: number,
  ): string {
    const envelope: Envelope = {
      v: definition.version,
      at: this.nowMs,
      value,
    };
    if (fingerprint !== undefined) {
      envelope.fp = fingerprint;
    }
    if (collectMs !== undefined) {
      // The wall clock can step back while a collection runs.
      envelope.ms = Math.max(0, collectMs);
    }
    return JSON.stringify(envelope);
  }

  /**
   * Publish a fenced result: temp, re-verify, rename, prune.
   *
   * The currency check sits between the temp write and the rename because the write is the slow
   * part; a takeover that happened during it must not be overwritten.
   */
  publishResult<T, I>(
    claim: RefreshClaim,
    serialized: string,
    definition: ReadingDefinition<T, I>,
    nowMs: number,
  ): boolean {
    const temporaryPath = path.join(claim.containerPath, `${crypto.randomUUID()}.tmp`);
    try {
      refuseLinkedStoreDirectory(claim.containerPath, this.runtime);
      this.runtime.mkdirSync(claim.containerPath, { recursive: true, mode: DIRECTORY_MODE });
      this.runtime.writeFileSync(temporaryPath, serialized, { mode: FILE_MODE, flag: "wx" });
      if (!claimIsCurrent(claim, this.runtime)) {
        safeUnlink(temporaryPath, this.runtime);
        return false;
      }
      this.runtime.renameSync(temporaryPath, claimResultPath(claim));
      pruneSupersededClaims(claim.containerPath, BigInt(claim.generation), this.runtime, {
        nowMs,
        ownerTtlMs: definition.ownerTtlMs,
      });
      return true;
    } catch {
      safeUnlink(temporaryPath, this.runtime);
      return false;
    }
  }
}

/**
 * What both shapes of an open reading share: locating an entry and judging what it holds.
 *
 * Each kind is its own class, so neither carries an operation that would be inert on it: a cursor
 * has no detached refresh to decline, and a fenced reading has no caller-side publish to ignore.
 */
abstract class DiskReading<T, I, D extends ReadingDefinition<T, I>> {
  constructor(
    protected readonly store: DiskReadingStore,
    protected readonly definition: D,
  ) {}

  /** The serialized envelope an entry currently holds, or null when it holds none. */
  protected abstract serializedAt(entryPath: string): string | null;

  /** Read the newest complete value at an already-resolved `entryPath`, or miss. */
  protected readEntryAt(entryPath: string | null, input: I): ReadingResult<T> {
    if (!entryPath) {
      return MISS;
    }
    try {
      return this.judge(parseEnvelope(this.serializedAt(entryPath)), input);
    } catch {
      return MISS;
    }
  }

  /** Read the newest complete value for `input`, or miss. */
  protected readEntry(input: I): ReadingResult<T> {
    return this.readEntryAt(this.entry(input), input);
  }

  protected entry(input: I): string | null {
    try {
      return this.store.entryPath(this.definition, input);
    } catch {
      return null;
    }
  }

  protected tryRead(filePath: string): string | null {
    try {
      return this.store.platform().readFileSync(filePath);
    } catch {
      return null;
    }
  }

  /**
   * Decide what an entry's envelope is worth to this render: apply the hard-invalid rules, then judge
   * freshness.
   *
   * Hard-invalid means miss, never render: a version this build does not understand, an `at` that
   * is not a safe integer, an `at` more than `MAX_FUTURE_AT_MS` ahead of this store's clock, an age
   * beyond `staleMs`, or a value the definition refuses. Everything
   * that survives is returned, marked fresh only while it is inside its TTL *and* its fingerprint
   * still matches. A fingerprint change is evidence the source moved, which beats any remaining
   * TTL.
   *
   * An `at` later than this store's clock, by at most `MAX_FUTURE_AT_MS`, is age zero, not a miss.
   * A render's store takes its clock once, at render start, so anything published while the render
   * runs is "in the future" to it: a refresh child that started after the render did, or a
   * concurrent render's cursor. Those are the newest values there are, and a missed cursor rescans
   * its transcript from zero. Age zero changes only the age: version, `staleMs`,
   * `decode` and the fingerprint still decide, so a forged future entry gains at most
   * `MAX_FUTURE_AT_MS` over a forged present one. An `at` further ahead is a miss.
   */
  protected judge(envelope: ParsedEnvelope | null, input: I): ReadingResult<T> {
    if (envelope === null || envelope.v !== this.definition.version) {
      return MISS;
    }
    const at = envelope.at;
    if (typeof at !== "number" || !Number.isSafeInteger(at)) {
      return MISS;
    }
    if (at - this.store.currentMs() > MAX_FUTURE_AT_MS) {
      return MISS;
    }
    const ageMs = Math.max(0, this.store.currentMs() - at);
    const freshness = this.definition.freshness;
    if (ageMs > (freshness?.staleMs ?? Number.POSITIVE_INFINITY)) {
      return MISS;
    }

    const value = this.definition.decode(envelope.value);
    if (value === null) {
      return MISS;
    }
    if (!freshness) {
      return { state: "fresh", value, ageMs };
    }

    const ttlMs =
      typeof freshness.ttlMs === "function" ? freshness.ttlMs(value, input) : freshness.ttlMs;
    if (ageMs >= ttlMs) {
      return { state: "stale", value, ageMs };
    }
    const fingerprint = freshness.fingerprint?.(input);
    const matches = fingerprint === undefined || envelope.fp === fingerprint;
    return { state: matches ? "fresh" : "stale", value, ageMs };
  }
}

class DiskCursorReading<T, I>
  extends DiskReading<T, I, CursorReadingDefinition<T, I>>
  implements CursorReading<T, I>
{
  private lastInput: I | undefined;
  private lastEntryPath: string | null | undefined;

  private cachedEntry(input: I): string | null {
    // Only cache primitive/nullish inputs: an object input can be mutated between `read` and
    // `publish`, changing `definition.key(input)` even though `Object.is` still matches.
    if (input !== null && typeof input === "object") {
      return this.entry(input);
    }
    if (this.lastEntryPath !== undefined && Object.is(input, this.lastInput)) {
      return this.lastEntryPath;
    }
    const entryPath = this.entry(input);
    this.lastInput = input;
    this.lastEntryPath = entryPath;
    return entryPath;
  }

  read(input: I): ReadingResult<T> {
    return this.readEntryAt(this.cachedEntry(input), input);
  }

  /**
   * Write a cursor value straight to its file, where the next process can read it.
   *
   * Only a cursor has this door. A fenced reading is written under a generation claim, by its
   * detached collector (`runHandoff`) or by the render that collected it inline (`publishInline`),
   * never by a caller.
   */
  publish(input: I, value: T): void {
    const entryPath = this.cachedEntry(input);
    if (!entryPath) {
      return;
    }
    try {
      const fingerprint = this.definition.freshness?.fingerprint?.(input);
      this.publishCursor(entryPath, this.store.envelope(this.definition, value, fingerprint));
    } catch {
      // Storage is best-effort: a caller that already has its value must not be made to fail.
    }
  }

  protected serializedAt(entryPath: string): string | null {
    return this.tryRead(entryPath);
  }

  /**
   * Publish a cursor value through a temp in the same directory, then one rename.
   *
   * The temp is hidden and uniquely named so that two concurrent publishers never collide, and it
   * lives beside the target so the rename stays within one filesystem and therefore atomic: a
   * reader sees the previous complete value or the new one, never a partial write.
   */
  private publishCursor(entryPath: string, serialized: string): void {
    const runtime = this.store.platform();
    const directory = path.dirname(entryPath);
    const hash = path.basename(entryPath, ".json");
    const temporaryPath = path.join(directory, `.${hash}.${crypto.randomUUID()}.tmp`);
    try {
      refuseLinkedStoreDirectory(directory, runtime);
      runtime.mkdirSync(directory, { recursive: true, mode: DIRECTORY_MODE });
      runtime.writeFileSync(temporaryPath, serialized, { mode: FILE_MODE, flag: "wx" });
      runtime.renameSync(temporaryPath, entryPath);
    } catch {
      safeUnlink(temporaryPath, runtime);
    }
  }
}

class DiskFencedReading<T, I>
  extends DiskReading<T, I, FencedReadingDefinition<T, I>>
  implements FencedReading<T, I>
{
  /**
   * The one thing a render does with a fenced reading: serve a fresh value as it is; otherwise
   * collect one inline when that is allowed and quick enough; otherwise start a detached refresh and
   * serve the stale value, or nothing on a miss.
   */
  current(input: I): T | null {
    const entryPath = this.entry(input);
    if (!entryPath) {
      return null;
    }
    let envelope: ParsedEnvelope | null = null;
    let result: ReadingResult<T> = MISS;
    try {
      envelope = parseEnvelope(this.serializedAt(entryPath));
      result = this.judge(envelope, input);
    } catch {
      // An entry that cannot be read is a miss.
    }
    if (result.state === "fresh") {
      return result.value;
    }
    const collected = this.collectInline(entryPath, lastCollectMs(envelope), input);
    if (collected !== null) {
      return collected;
    }
    this.refreshDetached(entryPath, input);
    return result.state === "stale" ? result.value : null;
  }

  /**
   * Collect in this process, or null to leave it to the detached child.
   *
   * No claim is held while collecting. The host may kill a render at any moment, and one killed
   * inside a claim would leave an owner behind that refuses every refresh until `ownerTtlMs`. Two
   * renders may therefore collect at once, which costs a repeated read and nothing else.
   *
   * An unreleased claim means a child is collecting now, or the last one failed or was killed. The
   * next try is then a child's too, so a source that never finishes costs a render the inline limit
   * once, not after every hold-off. The first child to publish lets go, and renders collect again.
   */
  private collectInline(entryPath: string, lastMs: number, input: I): T | null {
    const { inline, freshness } = this.definition;
    if (!inline) {
      return null;
    }
    const runtime = this.store.platform();
    try {
      if (lastMs > inline.attemptWithinMs || currentClaimIsUnreleased(entryPath, runtime)) {
        return null;
      }
      // Observed before collecting, for the reason `runHandoff` gives.
      const fingerprint = freshness?.fingerprint?.(input);
      const startedMs = runtime.now().getTime();
      const value = inline.collect(input, runtime);
      if (value !== null) {
        const collectMs = runtime.now().getTime() - startedMs;
        this.publishInline(entryPath, input, value, fingerprint, collectMs);
      }
      return value;
    } catch {
      return null;
    }
  }

  /**
   * Publish what this render collected, under a claim held only for the write. A failure here is
   * only a value the next render collects again.
   *
   * Sweeps run in detached children alone, and a reading that is always collected inline never
   * starts one. So once the hourly sweep is due, this render starts the child as well.
   */
  private publishInline(
    entryPath: string,
    input: I,
    value: T,
    fingerprint: string | undefined,
    collectMs: number,
  ): void {
    const runtime = this.store.platform();
    let published = false;
    try {
      this.store.ensureReadingDirectory(this.definition);
      const claim = acquireClaim(entryPath, runtime, this.store.clock(this.definition.ownerTtlMs));
      if (!claim) {
        return;
      }
      try {
        published = this.store.publishResult(
          claim,
          this.store.envelope(this.definition, value, fingerprint, collectMs),
          this.definition,
          this.store.currentMs(),
        );
      } finally {
        releaseClaim(claim, runtime);
      }
    } catch {
      return;
    }
    const directory = this.store.readingDirectory(this.definition);
    if (published && directory && sweepIsDue(directory, runtime, this.store.currentMs())) {
      this.refreshDetached(entryPath, input);
    }
  }

  /**
   * The newest published result. Retried once: the result selected can be pruned by a concurrent
   * publication between the directory listing and the read, and the replacement is strictly newer.
   */
  protected serializedAt(container: string): string | null {
    for (let attempt = 0; attempt < 2; attempt++) {
      const resultPath = latestResultPath(container, this.store.platform());
      if (!resultPath) {
        return null;
      }
      const serialized = this.tryRead(resultPath);
      if (serialized !== null) {
        return serialized;
      }
    }
    return null;
  }

  /**
   * Hand a refresh to a detached copy of this binary, or decline when a live owner already holds
   * the claim or the launch fails.
   *
   * Only argv values cross the boundary (no serialized closures, no file descriptors, no
   * environment smuggling), so the child can validate every part of the handoff independently.
   */
  private refreshDetached(entryPath: string, input: I): void {
    const runtime = this.store.platform();
    let claim: RefreshClaim | null = null;
    try {
      this.store.ensureReadingDirectory(this.definition);
      claim = acquireClaim(entryPath, runtime, this.store.clock(this.definition.ownerTtlMs));
      if (!claim) {
        return;
      }
      const launched = runtime.spawnSelfBackground([
        REFRESH_COMMAND,
        this.definition.name,
        "--input",
        JSON.stringify(input ?? null),
        "--generation",
        claim.generation,
        "--owner",
        claim.owner,
      ]);
      if (!launched) {
        releaseClaim(claim, runtime);
      }
    } catch {
      if (claim) {
        releaseClaim(claim, runtime);
      }
    }
  }
}

/**
 * How long the entry's last collection took, or 0 when it does not say.
 *
 * Read from the envelope whatever its age: a value too old to render still says how slow its source
 * is, and a render that forgot would pay the inline limit after every pause.
 */
function lastCollectMs(envelope: ParsedEnvelope | null): number {
  return typeof envelope?.ms === "number" ? envelope.ms : 0;
}

/** An entry's envelope as it came off the disk, its fields unchecked, or null when it holds none. */
function parseEnvelope(serialized: string | null): ParsedEnvelope | null {
  if (serialized === null) {
    return null;
  }
  const parsed: unknown = JSON.parse(serialized);
  return typeof parsed === "object" ? parsed : null;
}
