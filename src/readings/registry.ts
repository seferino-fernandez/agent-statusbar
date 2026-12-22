/**
 * Reading registry, root resolution, and shared interfaces for `ReadingStore`.
 *
 * Every persistent on-disk reading is declared once in {@link READINGS} as plain data, so callers
 * and audit passes can know every reading's name, kind, and owner TTL without importing individual
 * definitions.
 *
 * A reading is either a *cursor* (no `collect`: the caller owns collection and merely publishes
 * what it learned, e.g. a transcript scan's resume point) or *fenced* (`collect` present: the store
 * owns collection, so it can hand a refresh to a detached child under a generation claim, or run a
 * quick one in the render when the definition has an `inline` form). The two kinds open to two
 * shapes: a cursor reads and publishes; a fenced reading answers with its current value and
 * arranges the refresh itself, so no caller restates that policy.
 *
 * Git status and command-widget output are fenced; each transcript interpreter's scan state is a
 * cursor. Each one contributes only its `ReadingDefinition` - what its entry is keyed on, what
 * makes it stale, and how to collect it - so the store is the one place that decides freshness,
 * publication and modes for all of them.
 */

import path from "node:path";
import { xdgBaseDirectory } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";

/** The env override that relocates the whole store, used verbatim with no `agent-statusbar` suffix. */
export const ROOT_OVERRIDE_ENV = "AGENT_STATUSBAR_CACHE_DIR";
/** The usual owner reclaim bound. A worker silent for longer than this is presumed crashed. */
export const DEFAULT_OWNER_TTL_MS = 30_000;

/** What the store knows about one reading before, and without, loading its definition. */
interface ReadingDeclaration {
  /** Directory under the root. Renaming a reading orphans its entries rather than migrating them. */
  readonly name: string;
  /** A fenced reading is collected by the store; a cursor is published by its caller. */
  readonly kind: "fenced" | "cursor";
  /** Owner reclaim bound for the reading's claims, and the live-owner veto its sweep applies. */
  readonly ownerTtlMs: number;
}

/**
 * Every reading this build stores, declared once.
 *
 * Plain data, so that the store can know every reading's name and owner TTL without importing a
 * definition: the definitions import only types and this table from here, so a render loads what
 * it loads anyway. Each definition takes its `name` and `ownerTtlMs` from its own entry; the known
 * names, the sweep's per-reading veto, and the refresh child's table all derive from it.
 */
export const READINGS = {
  /**
   * The command widget's refresh throttle: a command refresh that has been in flight this long
   * is presumed dead, and the next render is allowed to start another one. Without it, a command
   * that never exits leaves its owner entry behind and every later render spawns another copy.
   */
  command: { name: "command", kind: "fenced", ownerTtlMs: 60_000 },
  /** The 30 s bound on how old a Git status may be and still render, as the reclaim bound. */
  gitStatus: { name: "git-status", kind: "fenced", ownerTtlMs: 30_000 },
  /** A cursor takes no claim; its TTL is what the sweep's veto would apply to a container there. */
  transcriptScan: { name: "transcript-scan", kind: "cursor", ownerTtlMs: DEFAULT_OWNER_TTL_MS },
  /** Antigravity's transcript cursor, which takes no claim either. */
  antigravityTranscriptScan: {
    name: "antigravity-transcript-scan",
    kind: "cursor",
    ownerTtlMs: DEFAULT_OWNER_TTL_MS,
  },
} as const satisfies Record<string, ReadingDeclaration>;

type DeclaredReading = (typeof READINGS)[keyof typeof READINGS];
/** A name the store declares. A definition can be given no other. */
type ReadingName = DeclaredReading["name"];
/** The name of every fenced reading: what the refresh child's table must cover. */
export type FencedReadingName = Extract<DeclaredReading, { kind: "fenced" }>["name"];
/** The name of every cursor reading. */
export type CursorReadingName = Extract<DeclaredReading, { kind: "cursor" }>["name"];

const DECLARED: ReadonlyArray<ReadingDeclaration> = Object.values(READINGS);

/**
 * Every reading directory this build creates under the root, derived from {@link READINGS}.
 * Anything at the root that is not on this list was left by an older build, and `doctor` says so.
 */
export const KNOWN_READING_NAMES: ReadonlyArray<string> = DECLARED.map(({ name }) => name);

/** The declaration for a reading directory, or undefined when this build stores nothing there. */
export function declarationNamed(name: string): ReadingDeclaration | undefined {
  return DECLARED.find((declaration) => declaration.name === name);
}

/**
 * Everything the store needs to know about one kind of reading.
 *
 * The definition is pure data plus pure functions: it never touches the filesystem itself, which
 * is what lets one store implementation serve every reading and one test seam cover them all.
 * Its `name` and `ownerTtlMs` come from its entry in {@link READINGS}.
 */
export interface ReadingDefinition<T, I = void> {
  /** Directory under the root: a declared name. */
  readonly name: ReadingName;
  /** Owner reclaim bound for this reading's claims: its declared `ownerTtlMs`. */
  readonly ownerTtlMs: number;
  /** Bumped whenever the persisted shape changes; every older entry becomes a hard miss. */
  readonly version: number;
  /** Identity text for one entry. Hashed into the path, never embedded in it. */
  key(input: I): string;
  /** Validate a persisted value. `null` means hard-invalid: a miss, never rendered. */
  decode(raw: unknown): T | null;
  readonly freshness?: {
    /** Age below which a value is fresh. A function can scale the TTL by what was read. */
    ttlMs: number | ((value: T, input: I) => number);
    /** Hard bound past which a value is discarded rather than served stale. Default `Infinity`. */
    staleMs?: number;
    /**
     * Cheap evidence that the underlying source is unchanged; any change is stale inside the TTL.
     * On a fenced reading it is taken before `collect` runs, so a change that lands while the
     * value is being collected is stored as a mismatch rather than as the new value's evidence.
     */
    fingerprint?: (input: I) => string;
  };
  /** Present => fenced: generation claims, a refresh the store arranges, handoff. Absent => cursor. */
  collect?(input: I, runtime: PlatformRuntime): T | null | Promise<T | null>;
}

/** A definition the store collects itself: in the render when `inline` allows, else in a detached child. */
export interface FencedReadingDefinition<T, I = void> extends ReadingDefinition<T, I> {
  readonly name: FencedReadingName;
  collect(input: I, runtime: PlatformRuntime): T | null | Promise<T | null>;
  /** Present => a render may collect the value itself. Absent => only a detached child ever does. */
  readonly inline?: InlineCollection<T, I>;
}

/** How a render collects a fenced reading in its own process, and when it does not try. */
export interface InlineCollection<T, I> {
  /**
   * The slowest last collection, in milliseconds, that a render still repeats inline. An entry
   * whose last collection took longer is left to the detached child, whose own time then decides
   * the next render. An entry with no recorded time is tried.
   *
   * Set it below the limit `collect` enforces. With the two equal, a source that takes about that
   * long would keep passing the test and then running out of time.
   */
  readonly attemptWithinMs: number;
  /** Collect under a limit this enforces itself. `null`, a timeout or a failure, goes to the child. */
  collect(input: I, runtime: PlatformRuntime): T | null;
}

/** A definition whose caller collects, and publishes what it learned. */
export interface CursorReadingDefinition<T, I = void> extends ReadingDefinition<T, I> {
  readonly name: CursorReadingName;
  readonly collect?: undefined;
}

/**
 * The three answers a cursor reader can get. `stale` still carries the value: a slightly old
 * reading beats a blank widget.
 */
export type ReadingResult<T> =
  | { state: "fresh"; value: T; ageMs: number }
  | { state: "stale"; value: T; ageMs: number }
  | { state: "miss" };

/** An open cursor reading: its caller reads it and publishes what it learned. */
export interface CursorReading<T, I> {
  read(input: I): ReadingResult<T>;
  /** Publish atomically and privately. */
  publish(input: I, value: T): void;
}

/** An open fenced reading: the store collects it, so its caller can only ask for the value. */
export interface FencedReading<T, I> {
  /**
   * The value for `input`, fresh or stale, or null on a miss; the caller chooses its fallback.
   *
   * When the value is not fresh and the definition allows it, this collects a new one inline and
   * answers with that. Otherwise it hands a refresh to a detached child and never waits for it; the
   * result lands in the store for the *next* render. It does neither while a live owner holds the
   * entry's claim.
   */
  current(input: I): T | null;
}

/** What one sweep removed. `files` counts files, including those inside removed containers. */
export interface SweepResult {
  files: number;
  containers: number;
  bytes: number;
}

export interface ReadingStore {
  /** The resolved cache root, or null when there is no home and no override (an inert store). */
  readonly root: string | null;
  /** The shape follows the definition's kind: a fenced reading answers, a cursor reads and publishes. */
  open<T, I>(definition: FencedReadingDefinition<T, I>): FencedReading<T, I>;
  open<T, I>(definition: CursorReadingDefinition<T, I>): CursorReading<T, I>;
  /**
   * Where one entry lives: a `<hash>.json` file for a cursor, a `<hash>/` container for a fenced
   * reading. Null on an inert store. This is the observation seam - nothing needs it to read or
   * publish a value; it exists so a caller that must *name* its storage asks the one module that
   * decides paths instead of rebuilding the grammar beside it.
   */
  entryPath<T, I>(definition: ReadingDefinition<T, I>, input: I): string | null;
  /** Execute a refresh handed to a detached child, re-deriving and re-verifying everything. */
  runHandoff<T, I>(
    definition: ReadingDefinition<T, I>,
    handoff: { input: unknown; generation: string; owner: string },
  ): Promise<boolean>;
  /**
   * Reap dormant entries from one reading's directory. Never on the render path.
   *
   * Nothing else removes an entry. A container whose refresh was killed keeps its claim and its
   * owner forever (`pruneSupersededClaims` only drops generations *below* a settled one, within
   * one container), and every worktree, temp checkout and deleted repository leaves an entry keyed
   * to a path nothing will ever look up again.
   *
   * Throttled to once per hour per reading through a `.swept` marker, so the detached child that
   * calls it after every publish pays for a directory walk roughly hourly rather than on every
   * refresh. `force` ignores the marker; `doctor --fix` uses it.
   *
   * The live-owner veto applies the reading's own declared `ownerTtlMs` ({@link READINGS}). A name
   * this build does not declare is not a reading directory, and nothing is swept there.
   *
   * Best effort in the strong sense: it never throws, and a failure on one entry is swallowed for
   * that entry alone so the rest of the sweep still happens.
   */
  sweep(name: string, options?: { force?: boolean }): SweepResult;
  inspect(): {
    root: string | null;
    overridden: boolean;
    readings: Array<{
      name: string;
      entries: number;
      insecure: number;
      /** How many entries {@link ReadingStore.sweep} would remove from this reading right now. */
      stale: number;
    }>;
    /**
     * Root entries that are not a reading directory of this build: `transcript/` and `width.json`
     * from the pre-store caches, `terminal-width/` from the retired width probe, anything a future
     * rename orphans, and a non-directory at a declared reading's name (a stray file there blocks
     * that reading's directory, so the reading is never stored again). Never a
     * symbolic link.
     *
     * Named, not swept, by `inspect`. `doctor --fix` removes them *only under the default root*;
     * see `removeOrphanedRootEntries` in `src/readings/cacheRootRemoval.ts` for why an override
     * cannot be cleaned.
     */
    orphans: Array<{ name: string; directory: boolean }>;
    /**
     * Every symbolic link found at the root or inside a reading directory, root-relative.
     *
     * Reported so a person can see what is in their cache, and reported *instead of* being
     * classified, so that no caller can be handed a link to delete. Nothing in the store or in
     * `doctor` removes, follows, or counts a link present when its entry is classified; a
     * directory swapped for a link after that is the race `walkContainer` accepts.
     * A link inside an orphan directory is not listed here: `doctor --fix` unlinks it, the link
     * itself and never its target, with the orphan.
     */
    symlinks: Array<string>;
  };
}

/**
 * Resolve the one cache root.
 *
 * `AGENT_STATUSBAR_CACHE_DIR` is honoured verbatim: it already names the agent-statusbar directory, so
 * appending anything would surprise whoever set it. `XDG_CACHE_HOME` names a shared cache root and
 * therefore gets the `agent-statusbar` component; it counts only when it is an absolute path, as the XDG
 * Base Directory specification requires. With neither, and no account home to fall back on
 * (a sandbox with no `HOME`), there is nowhere legitimate to write and the store goes inert rather
 * than scattering files into the process working directory.
 */
export function readingStoreRoot(runtime: PlatformRuntime): string | null {
  try {
    const override = runtime.env(ROOT_OVERRIDE_ENV);
    if (override) {
      return override;
    }
    const xdg = xdgBaseDirectory(runtime, "XDG_CACHE_HOME");
    if (xdg) {
      return path.join(xdg, "agent-statusbar");
    }
    const home = runtime.homedir();
    return home ? path.join(home, ".cache", "agent-statusbar") : null;
  } catch {
    return null;
  }
}
