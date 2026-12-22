/**
 * Test helpers for seeding fenced readings (including Git status) through the real claim protocol
 * and observing persisted transcript-cursor progress, and what the `ReadingStore` suites share: the
 * toy reading definitions, the toy runtime and its store, one render's answer, a handoff read back
 * out of argv, and a ghost directory listing.
 */

import { expect } from "bun:test";
import path from "node:path";
import { getDefaultPlatformRuntime } from "../../src/platform/platformRuntime";
import type { PlatformRuntime } from "../../src/platform/platformRuntime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { acquireClaim } from "../../src/readings/claims";
import type { RefreshClaim } from "../../src/readings/claims";
import { DEFAULT_OWNER_TTL_MS } from "../../src/readings/registry";
import type {
  CursorReadingDefinition,
  CursorReadingName,
  FencedReadingDefinition,
  FencedReadingName,
  ReadingDefinition,
  ReadingStore,
} from "../../src/readings/registry";
import { createReadingStore } from "../../src/readings/store";
import { claudeTranscriptInterpreter } from "../../src/session/claudeTranscript";
import { transcriptCursorReading } from "../../src/session/transcriptCursor";
import type { TranscriptReadingIdentity } from "../../src/session/transcriptInterpreter";
import {
  collectGitStatusExactly,
  gitStatusInput,
  gitStatusReading,
} from "../../src/workspace/gitStatus";
import type { GitStatus } from "../../src/workspace/gitStatus";
import { chooseRepository } from "../../src/workspace/repository";

/**
 * Seed a warm entry for a fenced reading, through the real claim protocol: publish `value` for
 * `input` as a completed detached refresh would.
 *
 * In production the detached `__refresh` child holds an unforced generation claim and calls
 * `ReadingStore.runHandoff`; the only other publisher is a render that collected inline
 * (`FencedReading.current`), which a seed must not depend on. This helper does the same
 * three steps in-process (take an unforced claim, hand it to `runHandoff`, which publishes and then
 * releases it) with a collector that returns the value the test already has. It never writes a
 * reading file by hand and never builds an envelope itself, so a seeded entry cannot drift from
 * the store's own format, and it never spawns a child, so it is safe on the real runtime.
 *
 * Resolves to what `runHandoff` reported, or false on an inert store or a cache that cannot be
 * written. A live owner already holding the claim is a test bug, not a race to win: the helper
 * throws rather than superseding it.
 */
export async function seedFencedReading<T, I>(
  runtime: PlatformRuntime,
  store: ReadingStore,
  definition: ReadingDefinition<T, I>,
  input: I,
  value: T,
): Promise<boolean> {
  const container = store.entryPath(definition, input);
  if (!container) {
    return false;
  }
  let claim: RefreshClaim | null;
  try {
    // `acquireClaim` creates the container non-recursively; the store creates `<root>/<name>`
    // first.
    runtime.mkdirSync(path.dirname(container), { recursive: true, mode: 0o700 });
    claim = acquireClaim(container, runtime, {
      nowMs: runtime.now().getTime(),
      ownerTtlMs: definition.ownerTtlMs ?? DEFAULT_OWNER_TTL_MS,
    });
  } catch {
    // A cache that cannot be written is the store's fail-soft boundary, as it is for the
    // detached child: suites that break storage on purpose still get their collected value.
    return false;
  }
  if (!claim) {
    throw new Error(
      `seedFencedReading: live owner ${liveOwner(runtime, container)} holds the ` +
        `${definition.name} claim at ${container}; refusing to supersede it`,
    );
  }
  return store.runHandoff(
    { ...definition, collect: () => value },
    { input, generation: claim.generation, owner: claim.owner },
  );
}

function liveOwner(runtime: PlatformRuntime, container: string): string {
  try {
    let highest: { generation: bigint; name: string } | null = null;
    for (const name of runtime.readdirSync(container)) {
      const match = /^([1-9]\d*)\.claim$/.exec(name);
      if (!match) {
        continue;
      }
      const generation = BigInt(match[1]!);
      if (!highest || generation > highest.generation) {
        highest = { generation, name };
      }
    }
    return highest ? runtime.readFileSync(path.join(container, highest.name)) : "(unknown)";
  } catch {
    return "(unknown)";
  }
}

/**
 * Collect exact Git status and publish it under a fresh generation, for suites that need a warm
 * entry on disk. Resolves to what was collected.
 *
 * Production has no such interface. `readGitStatus` is the render-safe read, and it publishes only
 * what it collected itself. A test that wants a published entry whatever a render would do
 * therefore does exactly what the detached `__refresh` child does (collect through the definition, publish through the
 * store's handoff under an unforced claim) rather than keeping a second copy of either. See
 * {@link seedFencedReading}.
 */
export async function publishGitStatus(
  cwd: string | undefined,
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): Promise<GitStatus | null> {
  if (!cwd) {
    return null;
  }
  const status = collectGitStatusExactly(cwd, runtime);
  const input = gitStatusInput(chooseRepository(cwd, runtime));
  if (!status || !input) {
    return status;
  }
  await seedFencedReading(
    runtime,
    createReadingStore(runtime, runtime.now()),
    gitStatusReading(runtime),
    input,
    status,
  );
  return status;
}

/**
 * Make every inline `git status` on `runtime` run out of time, as in a repository too slow for a
 * render to ask. A detached refresh, which allows seconds, still answers. For the cases about what
 * the child does: with Git answering at once, a render never needs one.
 */
export function outrunInlineGit(runtime: PlatformRuntime): void {
  const execFileSync = runtime.execFileSync.bind(runtime);
  runtime.execFileSync = (command, args, options) =>
    command === "git" && (options?.timeoutMs ?? Infinity) < 1000
      ? null
      : execFileSync(command, args, options);
}

/**
 * Where the store parks the cursor for `transcriptPath` under `reading`, the path resolved against
 * `runtime.cwd()` as the scan resolves it. Asked of the store rather than found by listing,
 * because several transcripts share one root: `test/providers/scenarioRender.test.ts` renders
 * every scenario against a single cache directory.
 */
function scanCacheEntryPath(
  transcriptPath: string,
  runtime: PlatformRuntime,
  reading: TranscriptReadingIdentity,
): string {
  if (!runtime.env("AGENT_STATUSBAR_CACHE_DIR")) {
    throw new Error("AGENT_STATUSBAR_CACHE_DIR must be set to observe the scan cursor");
  }
  const resolvedPath = path.resolve(runtime.cwd(), transcriptPath);
  const entryPath = createReadingStore(runtime, runtime.now()).entryPath(
    transcriptCursorReading(reading, resolvedPath),
    undefined,
  );
  if (!entryPath) {
    throw new Error("the reading store has no root to observe");
  }
  return entryPath;
}

/**
 * Has the persisted scan of `transcriptPath` reached the end of all `transcriptBytes` of it?
 * `reading` names the interpreter's cursor reading; it defaults to Claude's.
 *
 * A resumable scan reads at most one budget per call and makes no guarantee about progress per
 * call (a retained partial record can shrink one call's advance to a single byte), so "render
 * until the transcript is warm" cannot be expressed as a render count. Suites that need a warm
 * cache have to watch the scan's own progress instead.
 *
 * Production does need to know whether a scan has caught up, but it learns that from the scan
 * itself: the cursor reports `caughtUp` from the in-memory cursor of the call that just ran, and
 * the Claude collectors render nothing until it holds. This helper answers a different question,
 * about the persisted entry between calls, which is why it lives in the test tree rather than
 * behind the cursor's public seam. Tests use it to judge "at EOF" independently of the `caughtUp`
 * fact they are checking. As a shipped API it would overpromise: it answers "did the scan reach
 * the end of a file this size?", not "will the next scan resume?". After a same-size in-place
 * rewrite it still reports true while the next scan correctly discards the entry and rescans from
 * zero. It also ignores `mode`, so a scan parked inside an oversized record at EOF counts as fully
 * scanned here while `caughtUp` is still false. Those gaps are harmless for a warm-up loop and
 * wrong for anything else.
 *
 * Where the entry lives is the store's to say: the helper asks `ReadingStore.entryPath` for the
 * interpreter's cursor reading, rather than rebuilding the store's path grammar beside it. The
 * entry itself is read as what it is to a test - a fixture on disk, under the store root the
 * caller pinned with `AGENT_STATUSBAR_CACHE_DIR`.
 */
export function isTranscriptFullyScanned(
  transcriptPath: string,
  transcriptBytes: number,
  runtime: PlatformRuntime,
  reading: TranscriptReadingIdentity = claudeTranscriptInterpreter(new Date(0)).reading,
): boolean {
  let entry: { offset?: number; partialRecord?: string; size?: number };
  try {
    const envelope: { value?: typeof entry } = JSON.parse(
      runtime.readFileSync(scanCacheEntryPath(transcriptPath, runtime, reading)),
    );
    entry = envelope.value ?? {};
  } catch {
    return false;
  }
  const partialBytes = Buffer.from(entry?.partialRecord ?? "", "base64").byteLength;
  return entry?.size === transcriptBytes && (entry.offset ?? 0) + partialBytes >= transcriptBytes;
}

export const ROOT = "/cache";
export const START_MS = 10_000;
export const OWNER_TTL_MS = 30_000;
export const INPUT: ToyInput = { id: "alpha" };

export interface Toy {
  label: string;
  count: number;
}

interface ToyInput {
  id: string;
}

export function isToy(raw: unknown): raw is Toy {
  return (
    typeof raw === "object" &&
    raw !== null &&
    typeof (raw as Toy).label === "string" &&
    typeof (raw as Toy).count === "number"
  );
}

/**
 * A toy definition's overrides, with any directory name.
 *
 * Toys are named freely. These cases are about the store's mechanics, not about which readings
 * this build declares, so the default `toy` keeps their entries out of every directory the
 * post-publish sweep and `inspect` treat as a reading; a case that needs a declared directory
 * names one. The casts below are the one place the readings suites step around the declared names.
 */
type ToyOverrides<D> = Omit<Partial<D>, "name"> & { name?: string };

export function toyDefinition(
  overrides: ToyOverrides<CursorReadingDefinition<Toy, ToyInput>> = {},
): CursorReadingDefinition<Toy, ToyInput> {
  const { name = "toy", ...rest } = overrides;
  return {
    name: name as CursorReadingName,
    ownerTtlMs: OWNER_TTL_MS,
    version: 1,
    key: (input) => input.id,
    decode: (raw) => (isToy(raw) ? raw : null),
    freshness: { ttlMs: 500, staleMs: OWNER_TTL_MS },
    ...rest,
  };
}

export function fencedDefinition(
  collect: FencedReadingDefinition<Toy, ToyInput>["collect"],
  overrides: ToyOverrides<FencedReadingDefinition<Toy, ToyInput>> = {},
): FencedReadingDefinition<Toy, ToyInput> {
  const { name = "toy", ...rest } = overrides;
  return { ...toyDefinition(), name: name as FencedReadingName, collect, ...rest };
}

/**
 * One render's use of a fenced reading: what its one operation answered, and whether answering
 * handed a refresh to a detached child (seen, as the host would see it, as a spawn).
 */
export function renderOf(
  runtime: MockPlatformRuntime,
  store: ReadingStore,
  definition: FencedReadingDefinition<Toy, ToyInput>,
  input: ToyInput = INPUT,
) {
  const before = runtime.getBackgroundSpawns().length;
  const value = store.open(definition).current(input);
  return { value, refreshed: runtime.getBackgroundSpawns().length > before };
}

/** Did one render's ask start a refresh? For the cases about the claim rather than the value. */
export function refreshes(
  runtime: MockPlatformRuntime,
  store: ReadingStore,
  definition: FencedReadingDefinition<Toy, ToyInput>,
  input: ToyInput = INPUT,
): boolean {
  return renderOf(runtime, store, definition, input).refreshed;
}

export function toyRuntime(
  env: Record<string, string | undefined> = { AGENT_STATUSBAR_CACHE_DIR: ROOT },
): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime({
    env,
    argv: ["bun", "/app/src/main.ts", "statusline"],
  });
  runtime.setNow(new Date(START_MS));
  return runtime;
}

/** One store is one render. Advancing the clock means a new store, exactly as a new process would. */
export function storeAt(runtime: MockPlatformRuntime, atMs = START_MS): ReadingStore {
  runtime.setNow(new Date(atMs));
  return createReadingStore(runtime, new Date(atMs));
}

export interface Handoff {
  input: unknown;
  generation: string;
  owner: string;
}

/** Read a detached refresh back out of argv, the way the `__refresh` command will. */
export function handoffOf(runtime: MockPlatformRuntime, index = 0): Handoff {
  const command = runtime.getBackgroundSpawns()[index]!;
  const value = (flag: string): string => {
    const position = command.indexOf(flag);
    expect(position).toBeGreaterThanOrEqual(0);
    return command[position + 1]!;
  };
  return {
    input: JSON.parse(value("--input")),
    generation: value("--generation"),
    owner: value("--owner"),
  };
}

/**
 * Make `directory`'s listing name `ghost` first, though nothing is there for `lstat` to find.
 *
 * That is a name removed between one pass's `readdir` and its `lstat`: a refresh child pruning
 * while `doctor` runs, or a concurrent publisher renaming its temp. Listed first, so a walk that
 * trips over it has done none of its work yet.
 */
export function listGhost(runtime: MockPlatformRuntime, directory: string, ghost: string): void {
  const readdirSync = runtime.readdirSync.bind(runtime);
  runtime.readdirSync = (dirPath: string) =>
    dirPath === directory ? [ghost, ...readdirSync(dirPath)] : readdirSync(dirPath);
}
