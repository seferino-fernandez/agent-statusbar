/**
 * `ReadingStore` behaviour, including the generation-claim interleavings between concurrent
 * refreshes, takeovers and publications.
 */

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BunRuntimeAdapter, withRuntime } from "../../src/platform/platformRuntime";
import type { WriteFileSyncOptions } from "../../src/platform/platformRuntime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import {
  INPUT,
  ROOT,
  START_MS,
  fencedDefinition,
  handoffOf,
  isToy,
  listGhost,
  refreshes,
  renderOf,
  seedFencedReading,
  storeAt,
  toyDefinition,
  toyRuntime,
} from "../helpers/readings";
import type { Handoff, Toy } from "../helpers/readings";
import {
  acquireClaim,
  claimIsCurrent,
  containerHasLiveOwner,
  latestResultPath,
  mtimeAgeMs,
} from "../../src/readings/claims";
import type {
  CursorReadingDefinition,
  FencedReadingDefinition,
  FencedReadingName,
} from "../../src/readings/registry";
import { createReadingStore, memoizeReadingStore } from "../../src/readings/store";
import { cachedCommandValue, commandReading } from "../../src/widgets/commandRunner";

const OWNER_TTL_MS = 30_000;
const AFTER_TTL_MS = 40_001;

function containerPath(runtime: MockPlatformRuntime): string {
  const hashes = runtime
    .readdirSync(path.join(ROOT, "toy"))
    .filter((name) => /^[0-9a-f]{64}$/.test(name));
  expect(hashes).toHaveLength(1);
  return path.join(ROOT, "toy", hashes[0]!);
}

function namesEndingWith(runtime: MockPlatformRuntime, suffix: string): Array<string> {
  return runtime
    .readdirSync(containerPath(runtime))
    .filter((name) => name.endsWith(suffix))
    .sort();
}

function ownerPath(runtime: MockPlatformRuntime, handoff: Handoff): string {
  return path.join(containerPath(runtime), `${handoff.generation}.${handoff.owner}.owner`);
}

const generation = (name: string): number => Number(/^(\d+)\./.exec(name)?.[1] ?? 0);

/**
 * A runtime whose directory listings put the lowest generation first, whatever order the files were
 * written in. A real `readdir` promises no order, so a reader that took the first-listed or the
 * lowest generation would pass against a listing that happened to put the highest first.
 */
class LowestGenerationFirstRuntime extends MockPlatformRuntime {
  override readdirSync(dirPath: string): Array<string> {
    return super.readdirSync(dirPath).toSorted((a, b) => generation(a) - generation(b));
  }
}

const withFingerprint = (fingerprint: string, ttlMs = 500) =>
  toyDefinition({
    freshness: { ttlMs, staleMs: OWNER_TTL_MS, fingerprint: () => fingerprint },
  });

describe("ReadingStore cursor readings", () => {
  test("publishes and reads back a fresh value", () => {
    const runtime = toyRuntime();
    const reading = storeAt(runtime).open(toyDefinition());
    reading.publish(INPUT, { label: "first", count: 1 });

    expect(reading.read(INPUT)).toEqual({
      state: "fresh",
      value: { label: "first", count: 1 },
      ageMs: 0,
    });
  });

  test("an absent entry is a miss", () => {
    const reading = storeAt(toyRuntime()).open(toyDefinition());
    expect(reading.read(INPUT)).toEqual({ state: "miss" });
  });

  test("distinct inputs do not share an entry", () => {
    const runtime = toyRuntime();
    const reading = storeAt(runtime).open(toyDefinition());
    reading.publish({ id: "alpha" }, { label: "a", count: 1 });
    reading.publish({ id: "beta" }, { label: "b", count: 2 });

    expect(reading.read({ id: "alpha" })).toMatchObject({ value: { label: "a" } });
    expect(reading.read({ id: "beta" })).toMatchObject({ value: { label: "b" } });
    expect(runtime.readdirSync(path.join(ROOT, "toy"))).toHaveLength(2);
  });

  test("the key is hashed into the path, never embedded in it", () => {
    const runtime = toyRuntime();
    storeAt(runtime)
      .open(toyDefinition())
      .publish({ id: "/Users/someone/secret project" }, { label: "a", count: 1 });

    expect(runtime.readdirSync(path.join(ROOT, "toy"))).toEqual([
      // sha256("/Users/someone/secret project")
      "955cee3659c5c2002db75dc63f720122745899558a1dfbe3ea29754d30145c63.json",
    ]);
  });

  test("crossing the TTL turns fresh into stale without losing the value", () => {
    const runtime = toyRuntime();
    storeAt(runtime).open(toyDefinition()).publish(INPUT, { label: "first", count: 1 });

    expect(
      storeAt(runtime, START_MS + 499)
        .open(toyDefinition())
        .read(INPUT),
    ).toEqual({
      state: "fresh",
      value: { label: "first", count: 1 },
      ageMs: 499,
    });
    expect(
      storeAt(runtime, START_MS + 500)
        .open(toyDefinition())
        .read(INPUT),
    ).toEqual({
      state: "stale",
      value: { label: "first", count: 1 },
      ageMs: 500,
    });
  });

  test("a function TTL is evaluated against the persisted value and the input", () => {
    const runtime = toyRuntime();
    const definition = toyDefinition({
      freshness: { ttlMs: (value, input) => value.count * 100 + input.id.length },
    });
    storeAt(runtime).open(definition).publish(INPUT, { label: "first", count: 5 });

    expect(
      storeAt(runtime, START_MS + 504)
        .open(definition)
        .read(INPUT),
    ).toMatchObject({
      state: "fresh",
    });
    expect(
      storeAt(runtime, START_MS + 505)
        .open(definition)
        .read(INPUT),
    ).toMatchObject({
      state: "stale",
    });
  });

  test("a fingerprint change is stale inside the TTL", () => {
    const runtime = toyRuntime();
    let marker = "one";
    const definition = toyDefinition({
      freshness: { ttlMs: 500, fingerprint: () => marker },
    });
    storeAt(runtime).open(definition).publish(INPUT, { label: "first", count: 1 });
    expect(
      storeAt(runtime, START_MS + 1)
        .open(definition)
        .read(INPUT),
    ).toMatchObject({
      state: "fresh",
    });

    marker = "two";
    expect(
      storeAt(runtime, START_MS + 1)
        .open(definition)
        .read(INPUT),
    ).toEqual({
      state: "stale",
      value: { label: "first", count: 1 },
      ageMs: 1,
    });
  });

  test("a fingerprint is not computed once the entry has already passed its TTL", () => {
    const runtime = toyRuntime();
    let fingerprintCalls = 0;
    const definition = toyDefinition({
      freshness: {
        ttlMs: 500,
        fingerprint: () => {
          fingerprintCalls++;
          return "fp";
        },
      },
    });
    storeAt(runtime).open(definition).publish(INPUT, { label: "first", count: 1 });
    fingerprintCalls = 0;

    expect(
      storeAt(runtime, START_MS + 500)
        .open(definition)
        .read(INPUT),
    ).toEqual({
      state: "stale",
      value: { label: "first", count: 1 },
      ageMs: 500,
    });
    expect(fingerprintCalls).toBe(0);
  });

  test("mutating an object input between read and publish computes the updated entry path", () => {
    const runtime = toyRuntime();
    const definition: CursorReadingDefinition<Toy, { id: string }> = {
      name: "transcript-scan",
      ownerTtlMs: OWNER_TTL_MS,
      version: 1,
      key: (input) => input.id,
      decode: (raw) => (isToy(raw) ? raw : null),
    };
    const reading = storeAt(runtime).open(definition);
    const input = { id: "first" };
    expect(reading.read(input)).toEqual({ state: "miss" });

    input.id = "second";
    reading.publish(input, { label: "published-second", count: 2 });

    expect(storeAt(runtime).open(definition).read({ id: "first" })).toEqual({ state: "miss" });
    expect(storeAt(runtime).open(definition).read({ id: "second" })).toMatchObject({
      state: "fresh",
      value: { label: "published-second", count: 2 },
    });
  });

  test("a fingerprint introduced after publication is stale, not a miss", () => {
    const runtime = toyRuntime();
    storeAt(runtime).open(toyDefinition()).publish(INPUT, { label: "first", count: 1 });

    const definition = toyDefinition({ freshness: { ttlMs: 500, fingerprint: () => "new" } });
    expect(storeAt(runtime, START_MS).open(definition).read(INPUT)).toMatchObject({
      state: "stale",
    });
  });

  test("a cursor without freshness is fresh whenever it is present", () => {
    const runtime = toyRuntime();
    const definition = toyDefinition({ freshness: undefined });
    storeAt(runtime).open(definition).publish(INPUT, { label: "first", count: 1 });

    expect(
      storeAt(runtime, START_MS + 10_000_000)
        .open(definition)
        .read(INPUT),
    ).toEqual({
      state: "fresh",
      value: { label: "first", count: 1 },
      ageMs: 10_000_000,
    });
  });

  test("passing staleMs makes the entry a miss rather than stale", () => {
    const runtime = toyRuntime();
    storeAt(runtime).open(toyDefinition()).publish(INPUT, { label: "first", count: 1 });

    expect(
      storeAt(runtime, START_MS + OWNER_TTL_MS)
        .open(toyDefinition())
        .read(INPUT),
    ).toMatchObject({ state: "stale" });
    expect(
      storeAt(runtime, START_MS + OWNER_TTL_MS + 1)
        .open(toyDefinition())
        .read(INPUT),
    ).toEqual({ state: "miss" });
  });

  test("a version bump invalidates every persisted entry", () => {
    const runtime = toyRuntime();
    storeAt(runtime).open(toyDefinition()).publish(INPUT, { label: "first", count: 1 });

    expect(
      storeAt(runtime)
        .open(toyDefinition({ version: 2 }))
        .read(INPUT),
    ).toEqual({
      state: "miss",
    });
  });

  test("an entry stamped exactly five seconds ahead still reads fresh at age zero", () => {
    // A writer stamps its own store-creation time, which is no later than the moment
    // the reader reads, and a host kills a status line at about 5 s. The bound accepts itself.
    const runtime = toyRuntime();
    storeAt(runtime, START_MS + 5000)
      .open(toyDefinition())
      .publish(INPUT, { label: "a", count: 1 });

    expect(storeAt(runtime, START_MS).open(toyDefinition()).read(INPUT)).toEqual({
      state: "fresh",
      value: { label: "a", count: 1 },
      ageMs: 0,
    });
  });

  test("an entry stamped more than five seconds ahead is a clock that moved back, so a miss", () => {
    // No reader lives that long, so the writer's clock was ahead of the reader's.
    // Reading it as age zero would keep it fresh until real time caught up.
    const runtime = toyRuntime();
    storeAt(runtime, START_MS + 5001)
      .open(toyDefinition())
      .publish(INPUT, { label: "a", count: 1 });

    expect(storeAt(runtime, START_MS).open(toyDefinition()).read(INPUT)).toEqual({ state: "miss" });
  });

  test("the five-second bound holds for a cursor without freshness too", () => {
    // Without `freshness` there is no TTL or `staleMs` to age the entry out, so a far-future cursor
    // would otherwise be fresh forever; the bound is uniform across readings.
    const runtime = toyRuntime();
    const definition = toyDefinition({ freshness: undefined });
    storeAt(runtime, START_MS + 5001)
      .open(definition)
      .publish(INPUT, { label: "a", count: 1 });

    expect(storeAt(runtime, START_MS).open(definition).read(INPUT)).toEqual({ state: "miss" });
  });

  test("a command output stamped a day ahead renders nothing and refreshes, so the widget cannot freeze", async () => {
    // The command reading has a TTL and no fingerprint, so before the bound an entry
    // left by a clock that stepped back read fresh, rendered, and never started a refresh.
    const DAY_MS = 86_400_000;
    const input = { shell: "'hostname'", cwd: "/work/a", intervalMs: 60_000 };
    const ahead = toyRuntime();
    expect(
      await seedFencedReading(
        ahead,
        storeAt(ahead, START_MS + DAY_MS),
        commandReading(),
        input,
        "workstation",
      ),
    ).toBe(true);
    const aheadStore = storeAt(ahead, START_MS);

    expect(cachedCommandValue({ ...input, readingStore: () => aheadStore })).toBe("");
    expect(ahead.getBackgroundSpawns()).toHaveLength(1);

    // The control: the same entry seeded on the reader's own clock renders and spawns nothing.
    const current = toyRuntime();
    expect(
      await seedFencedReading(
        current,
        storeAt(current, START_MS),
        commandReading(),
        input,
        "workstation",
      ),
    ).toBe(true);
    const currentStore = storeAt(current, START_MS);

    expect(cachedCommandValue({ ...input, readingStore: () => currentStore })).toBe("workstation");
    expect(current.getBackgroundSpawns()).toHaveLength(0);
  });

  test.each([
    ["the wrong version", { v: 2, at: START_MS + 5, value: { label: "a", count: 1 } }],
    ["a non-integer timestamp", { v: 1, at: START_MS + 5.5, value: { label: "a", count: 1 } }],
    ["a value decode rejects", { v: 1, at: START_MS + 5, value: { label: 7 } }],
  ])("a future-dated entry with %s is still a miss", (_label, envelope) => {
    const runtime = toyRuntime();
    storeAt(runtime).open(toyDefinition()).publish(INPUT, { label: "first", count: 1 });
    const entryPath = path.join(ROOT, "toy", runtime.readdirSync(path.join(ROOT, "toy"))[0]!);
    runtime.writeFileSync(entryPath, JSON.stringify(envelope));

    expect(storeAt(runtime).open(toyDefinition()).read(INPUT)).toEqual({ state: "miss" });
  });

  test("age zero changes only the age: a mismatched fingerprint or a zero TTL is still not fresh", () => {
    const runtime = toyRuntime();
    storeAt(runtime, START_MS + 5)
      .open(withFingerprint("published"))
      .publish(INPUT, { label: "a", count: 1 });

    const reader = storeAt(runtime, START_MS);
    expect(reader.open(withFingerprint("moved")).read(INPUT)).toEqual({
      state: "stale",
      value: { label: "a", count: 1 },
      ageMs: 0,
    });
    expect(reader.open(withFingerprint("published", 0)).read(INPUT)).toEqual({
      state: "stale",
      value: { label: "a", count: 1 },
      ageMs: 0,
    });
    // The control: the same entry under a matching fingerprint and a positive TTL is fresh.
    expect(reader.open(withFingerprint("published")).read(INPUT)).toMatchObject({
      state: "fresh",
      ageMs: 0,
    });
  });

  test.each([
    ["a non-integer timestamp", JSON.stringify({ v: 1, at: 1.5, value: { label: "a", count: 1 } })],
    ["a missing timestamp", JSON.stringify({ v: 1, value: { label: "a", count: 1 } })],
    ["an undecodable value", JSON.stringify({ v: 1, at: START_MS, value: { label: 7 } })],
    ["a malformed envelope", "not json"],
    ["a non-object envelope", "[]"],
  ])("%s is a hard miss", (_label, serialized) => {
    const runtime = toyRuntime();
    const reading = storeAt(runtime).open(toyDefinition());
    reading.publish(INPUT, { label: "first", count: 1 });
    const entryPath = path.join(ROOT, "toy", runtime.readdirSync(path.join(ROOT, "toy"))[0]!);
    runtime.writeFileSync(entryPath, serialized);

    expect(storeAt(runtime).open(toyDefinition()).read(INPUT)).toEqual({ state: "miss" });
  });

  test("a decoder that throws is a miss, not a crash", () => {
    const runtime = toyRuntime();
    storeAt(runtime).open(toyDefinition()).publish(INPUT, { label: "first", count: 1 });
    const definition = toyDefinition({
      decode: () => {
        throw new Error("decoder exploded");
      },
    });

    expect(storeAt(runtime).open(definition).read(INPUT)).toEqual({ state: "miss" });
  });

  test("a reading whose name is not one path component has no storage at all", () => {
    const runtime = toyRuntime();
    const reading = storeAt(runtime).open(toyDefinition({ name: "../escape" }));
    reading.publish(INPUT, { label: "first", count: 1 });

    expect(reading.read(INPUT)).toEqual({ state: "miss" });
    expect(runtime.readdirSync(ROOT)).toEqual([]);
  });

  test("a reading without a fingerprint ignores one stored in its entry", () => {
    const runtime = toyRuntime();
    const fingerprinted = toyDefinition({
      freshness: { ttlMs: 500, staleMs: OWNER_TTL_MS, fingerprint: () => "source" },
    });
    storeAt(runtime).open(fingerprinted).publish(INPUT, { label: "a", count: 1 });

    expect(storeAt(runtime).open(toyDefinition()).read(INPUT)).toEqual({
      state: "fresh",
      value: { label: "a", count: 1 },
      ageMs: 0,
    });
  });

  test.each([".", ".."])(
    "a reading named %s, the root or its parent, has no storage at all",
    (name) => {
      const runtime = toyRuntime();
      const reading = storeAt(runtime).open(toyDefinition({ name }));
      reading.publish(INPUT, { label: "first", count: 1 });

      expect(reading.read(INPUT)).toEqual({ state: "miss" });
      expect(runtime.readdirSync(ROOT)).toEqual([]);
    },
  );

  test("filesystem failure is a miss and a silent no-op, never a throw", () => {
    class BrokenRuntime extends MockPlatformRuntime {
      override mkdirSync(): void {
        throw new Error("EACCES");
      }
      override readFileSync(): string {
        throw new Error("EIO");
      }
    }
    const runtime = new BrokenRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: ROOT } });
    const reading = storeAt(runtime).open(toyDefinition());

    expect(() => reading.publish(INPUT, { label: "a", count: 1 })).not.toThrow();
    expect(reading.read(INPUT)).toEqual({ state: "miss" });
  });
});

/**
 * What a render does with a fenced reading, the store's one operation: serve a fresh value as it
 * is; otherwise start a detached refresh and serve the stale value, or nothing on a miss; and never
 * start a second refresh while a live owner holds the first.
 */
describe("ReadingStore fenced readings", () => {
  const definition = fencedDefinition(() => ({ label: "collected", count: 2 }));
  const seeded = { label: "seeded", count: 1 };

  async function seed(runtime: MockPlatformRuntime): Promise<void> {
    expect(await seedFencedReading(runtime, storeAt(runtime), definition, INPUT, seeded)).toBe(
      true,
    );
  }

  test("a fresh value is returned and starts no refresh", async () => {
    const runtime = toyRuntime();
    await seed(runtime);

    expect(renderOf(runtime, storeAt(runtime, START_MS + 499), definition)).toEqual({
      value: seeded,
      refreshed: false,
    });
    // Nothing was claimed either: the seeded generation is still the only one.
    expect(namesEndingWith(runtime, ".claim")).toEqual(["1.claim"]);
    expect(namesEndingWith(runtime, ".owner")).toEqual([]);
  });

  test("a stale value is returned and starts a refresh", async () => {
    const runtime = toyRuntime();
    await seed(runtime);

    expect(renderOf(runtime, storeAt(runtime, START_MS + 500), definition)).toEqual({
      value: seeded,
      refreshed: true,
    });
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);
    expect(handoffOf(runtime)).toMatchObject({ input: INPUT, generation: "2" });
  });

  test("a miss returns nothing and starts a refresh", () => {
    const runtime = toyRuntime();

    expect(renderOf(runtime, storeAt(runtime), definition)).toEqual({
      value: null,
      refreshed: true,
    });
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);
    expect(handoffOf(runtime)).toMatchObject({ input: INPUT, generation: "1" });
  });

  test("a key that throws serves nothing, starts no refresh, and creates nothing", () => {
    const runtime = toyRuntime();
    const unkeyable = fencedDefinition(() => seeded, {
      key: () => {
        throw new Error("an input with no key");
      },
    });

    expect(renderOf(runtime, storeAt(runtime), unkeyable)).toEqual({
      value: null,
      refreshed: false,
    });
    expect(runtime.readdirSync(ROOT)).toEqual([]);
  });

  test("no second refresh starts while a live owner holds the claim", async () => {
    const runtime = toyRuntime();
    await seed(runtime);
    // Stale at both renders; the second comes 10 s later, inside the first refresh's owner TTL.
    expect(renderOf(runtime, storeAt(runtime, START_MS + 500), definition)).toEqual({
      value: seeded,
      refreshed: true,
    });
    expect(renderOf(runtime, storeAt(runtime, START_MS + 10_500), definition)).toEqual({
      value: seeded,
      refreshed: false,
    });

    // A miss is held the same way.
    const cold = toyRuntime();
    expect(refreshes(cold, storeAt(cold), definition)).toBe(true);
    expect(renderOf(cold, storeAt(cold, START_MS + OWNER_TTL_MS), definition)).toEqual({
      value: null,
      refreshed: false,
    });
    expect(cold.getBackgroundSpawns()).toHaveLength(1);
  });

  test("a value past staleMs is a miss: nothing is returned and a refresh starts", async () => {
    const runtime = toyRuntime();
    await seed(runtime);

    expect(renderOf(runtime, storeAt(runtime, START_MS + OWNER_TTL_MS + 1), definition)).toEqual({
      value: null,
      refreshed: true,
    });
  });

  /**
   * The claim grammar under the command reading's declared owner TTL. The command widget's own
   * tests see only when a render may spawn again; the file names are the store's to assert.
   */
});

describe("ReadingStore atomicity and modes", () => {
  test("a crash between the temp write and the rename leaves the previous value intact", () => {
    class CrashingRenameRuntime extends MockPlatformRuntime {
      crash = false;
      override renameSync(oldPath: string, newPath: string): void {
        if (this.crash) {
          throw new Error("simulated crash before rename");
        }
        super.renameSync(oldPath, newPath);
      }
    }
    const runtime = new CrashingRenameRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: ROOT } });
    storeAt(runtime).open(toyDefinition()).publish(INPUT, { label: "first", count: 1 });
    runtime.crash = true;
    storeAt(runtime).open(toyDefinition()).publish(INPUT, { label: "second", count: 2 });

    expect(storeAt(runtime).open(toyDefinition()).read(INPUT)).toEqual({
      state: "fresh",
      value: { label: "first", count: 1 },
      ageMs: 0,
    });
    expect(runtime.readdirSync(path.join(ROOT, "toy")).filter((n) => n.endsWith(".tmp"))).toEqual(
      [],
    );
  });

  /**
   * The root is the user's to name, and the store repairs only its own subtree.
   *
   * `readingStoreRoot` (`src/readings/registry.ts`) honours `AGENT_STATUSBAR_CACHE_DIR` verbatim, so
   * the override may legitimately point at a directory somebody else owns and keeps other things
   * in: `/tmp/shared`, or a home directory. That is safe because the store chmods exactly the
   * paths it creates, `<root>/<name>` and below, and never the root itself.
   */
  test("a pre-existing root and its unrelated contents keep their modes; the reading subtree does not", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-shared-root-"));
    const previousOverride = process.env.AGENT_STATUSBAR_CACHE_DIR;
    process.env.AGENT_STATUSBAR_CACHE_DIR = root;
    const strangerFile = path.join(root, "somebody-elses.txt");
    const strangerDirectory = path.join(root, "somebody-elses-dir");
    try {
      // Creation modes are umask-masked, so establish the wide modes this test proves untouched.
      fs.chmodSync(root, 0o755);
      fs.writeFileSync(strangerFile, "not ours\n");
      fs.chmodSync(strangerFile, 0o644);
      fs.mkdirSync(strangerDirectory);
      fs.chmodSync(strangerDirectory, 0o777);

      const runtime = new BunRuntimeAdapter();
      const store = createReadingStore(runtime, new Date(START_MS));
      // Both shapes: a cursor reaches the root through `publishCursor`, a fenced reading through
      // `ensureReadingDirectory`. Either is a place a `mkdir` of the root could be added.
      store.open(toyDefinition()).publish(INPUT, { label: "first", count: 1 });
      await seedFencedReading(
        runtime,
        store,
        fencedDefinition(() => ({ label: "f", count: 9 }), { name: "fenced-toy" }),
        INPUT,
        { label: "f", count: 9 },
      );

      // The shared root and everything in it that is not ours is exactly as it was found.
      expect(fs.statSync(root).mode & 0o777).toBe(0o755);
      expect(fs.statSync(strangerFile).mode & 0o777).toBe(0o644);
      expect(fs.statSync(strangerDirectory).mode & 0o777).toBe(0o777);

      // What the store created is private, all the way down.
      const readingDirectory = path.join(root, "toy");
      const entryPath = path.join(readingDirectory, fs.readdirSync(readingDirectory)[0]!);
      expect(fs.statSync(readingDirectory).mode & 0o777).toBe(0o700);
      expect(fs.statSync(entryPath).mode & 0o777).toBe(0o600);

      const fencedDirectory = path.join(root, "fenced-toy");
      const container = path.join(fencedDirectory, fs.readdirSync(fencedDirectory)[0]!);
      expect(fs.statSync(fencedDirectory).mode & 0o777).toBe(0o700);
      expect(fs.statSync(container).mode & 0o777).toBe(0o700);
      for (const name of fs.readdirSync(container)) {
        expect(fs.statSync(path.join(container, name)).mode & 0o777).toBe(0o600);
      }
    } finally {
      if (previousOverride === undefined) {
        delete process.env.AGENT_STATUSBAR_CACHE_DIR;
      } else {
        process.env.AGENT_STATUSBAR_CACHE_DIR = previousOverride;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("on a real filesystem the store repairs a pre-existing 0o644 entry to 0o600", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-reading-store-"));
    const previousOverride = process.env.AGENT_STATUSBAR_CACHE_DIR;
    process.env.AGENT_STATUSBAR_CACHE_DIR = root;
    try {
      const runtime = new BunRuntimeAdapter();
      // A shipped reading name, because `inspect` reports only directories this build defines
      // and files everything else under `orphans`.
      const definition = toyDefinition({ name: "git-status" });
      // A real clock, because this filesystem stamps real mtimes: a synthetic 1970 clock would
      // put every mtime decades ahead, past the forward bound.
      const startMs = Date.now();
      createReadingStore(runtime, new Date(startMs))
        .open(definition)
        .publish(INPUT, { label: "first", count: 1 });

      const readingDirectory = path.join(root, "git-status");
      const entryPath = path.join(readingDirectory, fs.readdirSync(readingDirectory)[0]!);
      fs.chmodSync(entryPath, 0o644);
      fs.chmodSync(readingDirectory, 0o755);
      expect(fs.statSync(entryPath).mode & 0o777).toBe(0o644);

      const later = createReadingStore(runtime, new Date(startMs + 1));
      later.open(definition).publish(INPUT, { label: "second", count: 2 });

      expect(fs.statSync(entryPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(readingDirectory).mode & 0o777).toBe(0o700);
      expect(fs.readdirSync(readingDirectory)).toHaveLength(1);
      expect(later.open(definition).read(INPUT)).toEqual({
        state: "fresh",
        value: { label: "second", count: 2 },
        ageMs: 0,
      });
      expect(later.inspect()).toEqual({
        root,
        overridden: true,
        readings: [
          {
            name: "git-status",
            entries: 1,
            insecure: 0,
            stale: 0,
          },
        ],
        orphans: [],
        symlinks: [],
      });
    } finally {
      if (previousOverride === undefined) {
        delete process.env.AGENT_STATUSBAR_CACHE_DIR;
      } else {
        process.env.AGENT_STATUSBAR_CACHE_DIR = previousOverride;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("ReadingStore clock", () => {
  test("the per-render accessor builds one store, on first call, on the clock it was given", () => {
    class RootCountingRuntime extends MockPlatformRuntime {
      rootReads = 0;
      override env(name: string): string | undefined {
        if (name === "AGENT_STATUSBAR_CACHE_DIR") {
          this.rootReads++;
        }
        return super.env(name);
      }
    }
    const runtime = new RootCountingRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: ROOT } });
    runtime.setNow(new Date(START_MS + 10_000));

    const readingStore = memoizeReadingStore(runtime, new Date(START_MS));
    expect(runtime.rootReads).toBe(0);
    const store = readingStore();
    expect(runtime.rootReads).toBe(1);
    expect(readingStore()).toBe(store);
    expect(runtime.rootReads).toBe(1);

    // The store's clock is the one the accessor was given, not the runtime's at first call.
    store.open(toyDefinition()).publish(INPUT, { label: "a", count: 1 });
    const entry = store.entryPath(toyDefinition(), INPUT)!;
    expect((JSON.parse(runtime.readFileSync(entry)) as { at: number }).at).toBe(START_MS);
  });

  test("one render clock per store and two clock reads around a handoff's collection", async () => {
    class ClockCountingRuntime extends MockPlatformRuntime {
      nowCalls = 0;
      override now(): Date {
        this.nowCalls++;
        return super.now();
      }
    }
    const runtime = new ClockCountingRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: ROOT },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.setNow(new Date(START_MS));
    // A declared directory, so that the explicit sweep at the end has a reading to sweep.
    const definition = fencedDefinition(
      () => {
        expect(runtime.nowCalls).toBe(1);
        runtime.setNow(new Date(START_MS + 10_000));
        return { label: "f", count: 1 };
      },
      { name: "git-status" },
    );
    const store = createReadingStore(runtime, new Date(START_MS));

    // Published as the detached child would, under an unforced claim. `seedFencedReading` would ask
    // the runtime for the time to take its claim; this test counts exactly those calls.
    const container = store.entryPath(definition, INPUT)!;
    runtime.mkdirSync(path.dirname(container), { recursive: true, mode: 0o700 });
    const claim = acquireClaim(container, runtime, { nowMs: START_MS, ownerTtlMs: OWNER_TTL_MS })!;
    expect(
      await store.runHandoff(definition, {
        input: INPUT,
        generation: claim.generation,
        owner: claim.owner,
      }),
    ).toBe(true);
    expect(runtime.nowCalls).toBe(2);
    runtime.setNow(new Date(START_MS + 10_000));
    // Age is measured against the store's own clock, so it does not drift mid-render: the value
    // published at START_MS is fresh to this store, and answering it starts nothing.
    expect(renderOf(runtime, store, definition)).toEqual({
      value: { label: "f", count: 1 },
      refreshed: false,
    });
    store.inspect();
    expect(runtime.nowCalls).toBe(2);

    // A store on a clock 10 s later finds it past its 500 ms TTL, and its refresh claims on that
    // store's clock, not the runtime's.
    expect(renderOf(runtime, storeAt(runtime, START_MS + 10_000), definition)).toEqual({
      value: { label: "f", count: 1 },
      refreshed: true,
    });
    expect(runtime.nowCalls).toBe(2);
    // An explicit sweep still uses the constructor clock: this later mtime is beyond its bound.
    expect(store.sweep(definition.name, { force: true }).containers).toBe(1);
    expect(runtime.nowCalls).toBe(2);
  });
});

const clock = (nowMs: number) => ({ nowMs, ownerTtlMs: OWNER_TTL_MS });

const yearClock = (nowMs: number) => ({ nowMs, ownerTtlMs: 365 * 24 * 60 * 60 * 1000 });

describe("ReadingStore detached refresh", () => {
  test("a result a refresh child published after the render's clock reads fresh in that render", async () => {
    const runtime = toyRuntime();
    const definition = fencedDefinition(() => ({ label: "child", count: 1 }), {
      freshness: { ttlMs: 500, staleMs: OWNER_TTL_MS, fingerprint: (input) => `fp:${input.id}` },
    });
    // The render takes its clock, and so its store's, before it hands the refresh off.
    const renderStore = memoizeReadingStore(runtime, new Date(START_MS));
    expect(refreshes(runtime, renderStore(), definition)).toBe(true);

    // The child starts later, on its own clock, and publishes while the render is still running.
    expect(await storeAt(runtime, START_MS + 5).runHandoff(definition, handoffOf(runtime))).toBe(
      true,
    );

    expect(renderOf(runtime, renderStore(), definition)).toEqual({
      value: { label: "child", count: 1 },
      refreshed: false,
    });
  });

  /**
   * A container that exists but will not take a write: a full disk, a read-only remount, or a
   * root-owned container left by `sudo agent-statusbar`. Only EEXIST means another contender took the
   * generation first, so only EEXIST is retried; any other failure declines the refresh at once.
   * The disk here frees up after a few refusals, so a regression that retried would end by spawning
   * a refresh, and fail, rather than spin inside the render until the host kills it.
   */
  class FullDiskRuntime extends MockPlatformRuntime {
    failing: ".owner" | ".claim" | null = null;
    refusals = 0;

    override writeFileSync(filePath: string, data: string, options?: WriteFileSyncOptions): void {
      if (this.failing && filePath.endsWith(this.failing) && this.refusals < 8) {
        this.refusals++;
        throw Object.assign(new Error(`ENOSPC: no space left on device, open '${filePath}'`), {
          code: "ENOSPC",
        });
      }
      super.writeFileSync(filePath, data, options);
    }
  }

  function fullDiskRuntime(failing: ".owner" | ".claim"): FullDiskRuntime {
    const runtime = new FullDiskRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: ROOT },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.setNow(new Date(START_MS));
    runtime.failing = failing;
    return runtime;
  }

  test("an owner write that fails with ENOSPC declines the refresh at once and leaves nothing behind", () => {
    const runtime = fullDiskRuntime(".owner");

    expect(
      renderOf(
        runtime,
        storeAt(runtime),
        fencedDefinition(() => ({ label: "f", count: 1 })),
      ),
    ).toEqual({ value: null, refreshed: false });
    expect(runtime.refusals).toBe(1);
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);
    expect(namesEndingWith(runtime, ".owner")).toEqual([]);
    expect(namesEndingWith(runtime, ".claim")).toEqual([]);
  }, 5000);

  test("a claim write that fails with ENOSPC declines the refresh at once and removes the owner it wrote", () => {
    const runtime = fullDiskRuntime(".claim");

    expect(
      renderOf(
        runtime,
        storeAt(runtime),
        fencedDefinition(() => ({ label: "f", count: 1 })),
      ),
    ).toEqual({ value: null, refreshed: false });
    expect(runtime.refusals).toBe(1);
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);
    expect(namesEndingWith(runtime, ".owner")).toEqual([]);
    expect(namesEndingWith(runtime, ".claim")).toEqual([]);
  }, 5000);

  test("passes only internal refresh arguments to background self-relaunch", () => {
    const runtime = toyRuntime();
    runtime.setArgv(["bun", "/app/src/main.ts", "statusline", "claude"]);

    expect(
      refreshes(
        runtime,
        storeAt(runtime),
        fencedDefinition(() => ({ label: "f", count: 1 })),
      ),
    ).toBe(true);

    const command = runtime.getBackgroundSpawns()[0]!;
    expect(command.every((argument) => typeof argument === "string")).toBe(true);
    expect(command.slice(0, 4)).toEqual(["bun", "/app/src/main.ts", "__refresh", "toy"]);
    expect(command.slice(4, 6)).toEqual(["--input", '{"id":"alpha"}']);
    expect(command.slice(6, 8)).toEqual(["--generation", "1"]);
    expect(command[8]).toBe("--owner");
    expect(command[9]).toMatch(/^[0-9a-f-]{36}$/);
    expect(command).toHaveLength(10);
  });

  test("a void input crosses the boundary as null", () => {
    const runtime = toyRuntime();
    const definition: FencedReadingDefinition<Toy> = {
      name: "toy" as FencedReadingName,
      ownerTtlMs: OWNER_TTL_MS,
      version: 1,
      key: () => "single",
      decode: (raw) => (isToy(raw) ? raw : null),
      collect: () => ({ label: "f", count: 1 }),
    };
    expect(storeAt(runtime).open(definition).current(undefined)).toBeNull();
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);
    expect(runtime.getBackgroundSpawns()[0]).toContain("null");
  });

  test("releases refresh ownership when background self-relaunch fails", () => {
    const runtime = toyRuntime();
    runtime.spawnSelfBackground = () => false;

    expect(
      refreshes(
        runtime,
        storeAt(runtime),
        fencedDefinition(() => ({ label: "f", count: 1 })),
      ),
    ).toBe(false);
    expect(namesEndingWith(runtime, ".owner")).toEqual([]);
    expect(namesEndingWith(runtime, ".claim")).toEqual(["1.claim"]);
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);

    // The released claim is not a live owner, so the next render takes the next generation.
    const working = new MockPlatformRuntime();
    runtime.spawnSelfBackground = working.spawnSelfBackground.bind(runtime);
    expect(
      refreshes(
        runtime,
        storeAt(runtime),
        fencedDefinition(() => ({ label: "f", count: 1 })),
      ),
    ).toBe(true);
    expect(namesEndingWith(runtime, ".claim")).toEqual(["2.claim"]);
  });

  test("a spawn that throws releases ownership just as a spawn that returns false does", () => {
    // The adapter's own catch turns a failed launch into `false`, which is the sibling case above;
    // this arm is the one where the runtime itself throws, so the only thing that can release the
    // claim is the store's detached refresh's own catch. Nothing else in the suite reaches that
    // catch with a claim in hand.
    const runtime = toyRuntime();
    runtime.spawnSelfBackground = () => {
      throw new Error("spawn failed");
    };

    expect(
      refreshes(
        runtime,
        storeAt(runtime),
        fencedDefinition(() => ({ label: "f", count: 1 })),
      ),
    ).toBe(false);
    expect(namesEndingWith(runtime, ".owner")).toEqual([]);
    expect(namesEndingWith(runtime, ".claim")).toEqual(["1.claim"]);
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);

    // And the abandoned generation does not wedge the entry: the next render takes generation 2.
    const working = new MockPlatformRuntime();
    runtime.spawnSelfBackground = working.spawnSelfBackground.bind(runtime);
    expect(
      refreshes(
        runtime,
        storeAt(runtime),
        fencedDefinition(() => ({ label: "f", count: 1 })),
      ),
    ).toBe(true);
    expect(namesEndingWith(runtime, ".claim")).toEqual(["2.claim"]);
  });

  test("a claim race starts only the winner's refresh", () => {
    class ClaimRaceRuntime extends MockPlatformRuntime {
      race = false;
      contenderWon: boolean | null = null;

      override writeFileSync(filePath: string, data: string, options?: WriteFileSyncOptions): void {
        super.writeFileSync(filePath, data, options);
        if (this.race && filePath.endsWith(".owner")) {
          this.race = false;
          this.contenderWon = refreshes(
            this,
            createReadingStore(this, new Date(START_MS)),
            fencedDefinition(() => ({ label: "f", count: 1 })),
          );
        }
      }
    }

    const runtime = new ClaimRaceRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: ROOT },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.setNow(new Date(START_MS));
    runtime.race = true;

    // The contender's refresh is the one spawn: this render, which lost, starts none of its own.
    expect(
      storeAt(runtime)
        .open(fencedDefinition(() => ({ label: "f", count: 1 })))
        .current(INPUT),
    ).toBeNull();
    expect(runtime.contenderWon).toBe(true);
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);
    expect(handoffOf(runtime).generation).toBe("1");
    // The loser removed the owner it wrote before its claim collided: only the winner's remains.
    expect(namesEndingWith(runtime, ".owner")).toEqual([`1.${handoffOf(runtime).owner}.owner`]);
  });

  test("a settle pass backs off when a higher claim appeared while it was writing", () => {
    // The settle-pass back-off in src/readings/claims.ts.
    // The two claim-race cases above re-enter on the *owner* write, so the contender collides on
    // the same generation and loses to EEXIST: `latestGeneration === currentGeneration` on every
    // settle pass, and the back-off never evaluates true. This case re-enters on the *claim* write,
    // once the first claimant's claim is visible, with the contender's clock a full owner-TTL
    // ahead: the first claimant looks like it stalled between writing its owner and writing its
    // claim, so its owner reads as crashed. The contender therefore reclaims at the NEXT
    // generation and settles first, and the first claimant must yield rather than launch a second
    // refresh for the same entry.
    class SettleBackoffRuntime extends MockPlatformRuntime {
      race = false;
      contenderWon: boolean | null = null;

      override writeFileSync(filePath: string, data: string, options?: WriteFileSyncOptions): void {
        super.writeFileSync(filePath, data, options);
        if (this.race && filePath.endsWith(".claim")) {
          this.race = false;
          this.setNow(new Date(AFTER_TTL_MS));
          this.contenderWon = refreshes(
            this,
            createReadingStore(this, new Date(AFTER_TTL_MS)),
            fencedDefinition(() => ({ label: "f", count: 1 })),
          );
        }
      }
    }

    const runtime = new SettleBackoffRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: ROOT },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.setNow(new Date(START_MS));
    runtime.race = true;

    const first = createReadingStore(runtime, new Date(START_MS))
      .open(fencedDefinition(() => ({ label: "f", count: 1 })))
      .current(INPUT);

    expect(runtime.contenderWon).toBe(true);
    expect(first).toBeNull();
    // One spawn, the contender's: the first claimant yielded rather than launching a second.
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);
    expect(handoffOf(runtime).generation).toBe("2");
    expect(namesEndingWith(runtime, ".claim")).toEqual(["2.claim"]);
  });

  test("a claimant that backs off at settle removes its own owner", () => {
    // In the case above the contender's own settle reaps the first claimant's owner, which it reads
    // as crashed. Here the higher claim appears, written by a contender that has not settled
    // yet, so nothing but the backing-off claimant can remove the owner it wrote.
    const newerOwner = "00000000-0000-4000-8000-000000000002";

    class HigherClaimRuntime extends MockPlatformRuntime {
      race = false;

      override writeFileSync(filePath: string, data: string, options?: WriteFileSyncOptions): void {
        super.writeFileSync(filePath, data, options);
        if (!this.race || !filePath.endsWith(".claim")) {
          return;
        }
        this.race = false;
        const container = path.dirname(filePath);
        const newerOwnerName = `2.${newerOwner}.owner`;
        super.writeFileSync(path.join(container, newerOwnerName), newerOwner, {
          mode: 0o600,
          flag: "wx",
        });
        super.writeFileSync(path.join(container, "2.claim"), newerOwnerName, {
          mode: 0o600,
          flag: "wx",
        });
      }
    }

    const runtime = new HigherClaimRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: ROOT },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.setNow(new Date(START_MS));
    runtime.race = true;

    expect(
      renderOf(
        runtime,
        storeAt(runtime),
        fencedDefinition(() => ({ label: "f", count: 1 })),
      ),
    ).toEqual({ value: null, refreshed: false });
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);
    expect(namesEndingWith(runtime, ".claim")).toEqual(["1.claim", "2.claim"]);
    expect(namesEndingWith(runtime, ".owner")).toEqual([`2.${newerOwner}.owner`]);
  });

  test("competing stale-owner takeovers start only one replacement", () => {
    class TakeoverRaceRuntime extends MockPlatformRuntime {
      race = false;

      override writeFileSync(filePath: string, data: string, options?: WriteFileSyncOptions): void {
        super.writeFileSync(filePath, data, options);
        if (this.race && filePath.endsWith(".owner")) {
          this.race = false;
          createReadingStore(this, new Date(AFTER_TTL_MS))
            .open(fencedDefinition(() => ({ label: "f", count: 1 })))
            .current(INPUT);
        }
      }
    }

    const runtime = new TakeoverRaceRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: ROOT },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    const definition = fencedDefinition(() => ({ label: "f", count: 1 }));
    expect(refreshes(runtime, storeAt(runtime), definition)).toBe(true);
    runtime.race = true;

    // Two spawns in all: the first render's and the racing contender's, none from this render.
    expect(storeAt(runtime, AFTER_TTL_MS).open(definition).current(INPUT)).toBeNull();
    expect(runtime.getBackgroundSpawns()).toHaveLength(2);
    expect(handoffOf(runtime, 1).generation).toBe("2");
    expect(namesEndingWith(runtime, ".claim")).toEqual(["2.claim"]);
  });

  test("the claim a render's refresh takes is bounded by the definition's own ownerTtlMs", () => {
    // An owner 5 s old: live under a 10 s bound, crashed under a 1 s one. Neither is the 30 s
    // default, so a claim clock that ignored the definition would get one of the two wrong.
    const holds = fencedDefinition(() => ({ label: "f", count: 1 }), { ownerTtlMs: 10_000 });
    const runtime = toyRuntime();
    expect(refreshes(runtime, storeAt(runtime), holds)).toBe(true);
    expect(refreshes(runtime, storeAt(runtime, START_MS + 5000), holds)).toBe(false);
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);

    const reclaims = fencedDefinition(() => ({ label: "f", count: 1 }), { ownerTtlMs: 1000 });
    const other = toyRuntime();
    expect(refreshes(other, storeAt(other), reclaims)).toBe(true);
    expect(refreshes(other, storeAt(other, START_MS + 5000), reclaims)).toBe(true);
    expect(handoffOf(other, 1).generation).toBe("2");
  });

  test("acquireClaim refuses a claim a live owner holds, and reclaims it once the owner is past the TTL", () => {
    const runtime = toyRuntime();
    const container = storeAt(runtime).entryPath(
      fencedDefinition(() => null),
      INPUT,
    )!;
    runtime.mkdirSync(path.dirname(container), { recursive: true, mode: 0o700 });
    const clock = (nowMs: number) => ({ nowMs, ownerTtlMs: OWNER_TTL_MS });

    expect(acquireClaim(container, runtime, clock(START_MS))?.generation).toBe("1");
    // The owner is exactly at the bound: still live, so the claim is refused.
    expect(acquireClaim(container, runtime, clock(START_MS + OWNER_TTL_MS))).toBeNull();
    // One millisecond past it the owner counts as crashed, and the next generation is taken.
    expect(acquireClaim(container, runtime, clock(START_MS + OWNER_TTL_MS + 1))?.generation).toBe(
      "2",
    );
  });

  test("a claim that names no owner of its own generation holds nothing, so the next generation is taken and the sweep sees no live owner", () => {
    const runtime = toyRuntime();
    const store = storeAt(runtime);
    const definition = fencedDefinition(() => null);
    const clock = { nowMs: START_MS, ownerTtlMs: OWNER_TTL_MS };
    const owner = "00000000-0000-4000-8000-000000000001";
    const containers = [
      // A claimant killed, or a disk filled, between the claim's exclusive create and its write.
      { id: "empty", claim: "1.claim", content: "" },
      { id: "garbage", claim: "1.claim", content: "garbage" },
      { id: "another generation's owner", claim: "2.claim", content: `1.${owner}.owner` },
    ];

    const outcomes = containers.map(({ id, claim, content }) => {
      const container = store.entryPath(definition, { id })!;
      runtime.mkdirSync(container, { recursive: true, mode: 0o700 });
      // A fresh owner file sits beside each claim, so only the claim's content can make it dead.
      runtime.writeFileSync(path.join(container, `1.${owner}.owner`), owner, { mode: 0o600 });
      runtime.writeFileSync(path.join(container, claim), content, { mode: 0o600 });
      return {
        id,
        live: containerHasLiveOwner(container, runtime, clock),
        generation: acquireClaim(container, runtime, clock)?.generation,
      };
    });

    expect(outcomes).toEqual([
      { id: "empty", live: false, generation: "2" },
      { id: "garbage", live: false, generation: "2" },
      { id: "another generation's owner", live: false, generation: "3" },
    ]);
  });

  test("a generation-1 claim is not current once a generation-2 claim is visible, even listed first", () => {
    const newerOwner = "00000000-0000-4000-8000-000000000002";
    const runtime = new LowestGenerationFirstRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: ROOT } });
    runtime.setNow(new Date(START_MS));
    const container = storeAt(runtime).entryPath(
      fencedDefinition(() => null),
      INPUT,
    )!;
    runtime.mkdirSync(path.dirname(container), { recursive: true, mode: 0o700 });
    const first = acquireClaim(container, runtime, { nowMs: START_MS, ownerTtlMs: OWNER_TTL_MS })!;
    expect(first.generation).toBe("1");

    // A late contender's claim, visible before its settle has swept generation 1's away.
    const newerOwnerName = `2.${newerOwner}.owner`;
    runtime.writeFileSync(path.join(container, newerOwnerName), newerOwner, { mode: 0o600 });
    runtime.writeFileSync(path.join(container, "2.claim"), newerOwnerName, { mode: 0o600 });
    expect(runtime.readdirSync(container).filter((name) => name.endsWith(".claim"))).toEqual([
      "1.claim",
      "2.claim",
    ]);

    expect(claimIsCurrent(first, runtime)).toBe(false);
    expect(
      claimIsCurrent(
        {
          containerPath: container,
          generation: "2",
          owner: newerOwner,
          ownerPath: path.join(container, newerOwnerName),
        },
        runtime,
      ),
    ).toBe(true);
  });

  test("with ownerless claims 1 and 2 visible, the next acquisition takes generation 3 at once", () => {
    // A claimant killed between its claim write and its settle leaves generation 2's claim beside
    // generation 1's, and neither owner survives. A regression that started from generation 1
    // would collide with claim 2 on every pass; the disk fills after a few writes, so such a
    // regression ends in a refusal rather than spinning forever.
    class FillingDiskRuntime extends LowestGenerationFirstRuntime {
      writesLeft = Infinity;

      override writeFileSync(filePath: string, data: string, options?: WriteFileSyncOptions): void {
        if (this.writesLeft-- <= 0) {
          throw Object.assign(new Error(`ENOSPC: no space left on device, open '${filePath}'`), {
            code: "ENOSPC",
          });
        }
        super.writeFileSync(filePath, data, options);
      }
    }

    const runtime = new FillingDiskRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: ROOT } });
    runtime.setNow(new Date(START_MS));
    const container = storeAt(runtime).entryPath(
      fencedDefinition(() => null),
      INPUT,
    )!;
    runtime.mkdirSync(path.dirname(container), { recursive: true, mode: 0o700 });
    const clock = { nowMs: START_MS, ownerTtlMs: OWNER_TTL_MS };
    const first = acquireClaim(container, runtime, clock)!;
    runtime.unlinkSync(first.ownerPath);
    runtime.writeFileSync(
      path.join(container, "2.claim"),
      "2.00000000-0000-4000-8000-000000000002.owner",
      { mode: 0o600 },
    );
    expect(runtime.readdirSync(container)).toEqual(["1.claim", "2.claim"]);

    runtime.writesLeft = 8;
    expect(acquireClaim(container, runtime, clock)?.generation).toBe("3");
    expect(namesEndingWith(runtime, ".claim")).toEqual(["3.claim"]);
  }, 5000);

  // chmod does not deny root anything, so the container would be listable.
  test.skipIf(process.getuid?.() === 0)(
    "acquireClaim gives up on a container it may write but not list, instead of retrying forever",
    () => {
      // Its listing reads as empty, so every pass offers generation 1 against the claim already
      // there. The write limit is what ends a regression: it would otherwise never return.
      class LimitedWritesRuntime extends BunRuntimeAdapter {
        writes = 0;

        override writeFileSync(
          filePath: string,
          data: string,
          options?: WriteFileSyncOptions,
        ): void {
          if (++this.writes > 20) {
            throw new Error("too many writes");
          }
          super.writeFileSync(filePath, data, options);
        }
      }

      const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-unlistable-"));
      const container = path.join(root, "container");
      const runtime = new LimitedWritesRuntime();
      const clock = { nowMs: Date.now(), ownerTtlMs: OWNER_TTL_MS };
      try {
        fs.mkdirSync(container);
        fs.writeFileSync(path.join(container, "1.claim"), "");
        fs.chmodSync(container, 0o300);
        expect(acquireClaim(container, runtime, clock)).toBeNull();
        // One owner and one refused claim.
        expect(runtime.writes).toBe(2);
        fs.chmodSync(container, 0o700);
        expect(fs.readdirSync(container)).toEqual(["1.claim"]);
      } finally {
        fs.chmodSync(container, 0o700);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  /**
   * A clock step back (an NTP correction, a corrected date, a resumed VM) leaves every file written
   * before it with an mtime in the future. Read as a plain `now - mtime`, a crashed owner's age is
   * negative and therefore always inside the TTL, and its reading never refreshes again until real
   * time catches up.
   */
  test("acquireClaim takes over a crashed owner whose mtime is a day ahead", () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const runtime = toyRuntime();
    const container = storeAt(runtime).entryPath(
      fencedDefinition(() => null),
      INPUT,
    )!;
    runtime.mkdirSync(path.dirname(container), { recursive: true, mode: 0o700 });

    // The crashed refresh ran before the clock stepped back a day.
    runtime.setNow(new Date(START_MS + dayMs));
    expect(acquireClaim(container, runtime, clock(START_MS + dayMs))?.generation).toBe("1");
    runtime.setNow(new Date(START_MS));

    expect(acquireClaim(container, runtime, clock(START_MS))?.generation).toBe("2");
  });

  test("a refresh spawns past a crashed owner a day ahead, and settling reaps that owner", () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const runtime = toyRuntime();
    const definition = fencedDefinition(() => ({ label: "f", count: 1 }));
    expect(refreshes(runtime, storeAt(runtime, START_MS + dayMs), definition)).toBe(true);
    const crashed = handoffOf(runtime);

    expect(refreshes(runtime, storeAt(runtime), definition)).toBe(true);
    expect(runtime.getBackgroundSpawns()).toHaveLength(2);
    expect(handoffOf(runtime, 1).generation).toBe("2");
    // `settleClaim` treats the future-dated lower owner as past the TTL, so it does not linger.
    expect(namesEndingWith(runtime, ".owner")).toEqual([`2.${handoffOf(runtime, 1).owner}.owner`]);
    expect(namesEndingWith(runtime, ".owner")).not.toContain(`1.${crashed.owner}.owner`);
  });

  test("an owner exactly 5 000 ms ahead is still live and one 5 001 ms ahead is not", () => {
    // A TTL far beyond either offset, so only the forward bound can decide.
    const runtime = toyRuntime();
    const definition = fencedDefinition(() => null);
    const store = storeAt(runtime);
    const atBound = store.entryPath(definition, { id: "at-bound" })!;
    const pastBound = store.entryPath(definition, { id: "past-bound" })!;
    runtime.mkdirSync(path.dirname(atBound), { recursive: true, mode: 0o700 });

    runtime.setNow(new Date(START_MS + 5000));
    expect(acquireClaim(atBound, runtime, yearClock(START_MS + 5000))?.generation).toBe("1");
    runtime.setNow(new Date(START_MS + 5001));
    expect(acquireClaim(pastBound, runtime, yearClock(START_MS + 5001))?.generation).toBe("1");
    runtime.setNow(new Date(START_MS));

    expect(acquireClaim(atBound, runtime, yearClock(START_MS))).toBeNull();
    expect(acquireClaim(pastBound, runtime, yearClock(START_MS))?.generation).toBe("2");
  });

  test("mtimeAgeMs is age zero up to the forward bound and Infinity past it", () => {
    const n = Date.UTC(2026, 9, 18);
    expect(mtimeAgeMs(n, n)).toBe(0);
    expect(mtimeAgeMs(n, n - 10)).toBe(10);
    expect(mtimeAgeMs(n, n + 5000)).toBe(0);
    expect(mtimeAgeMs(n, n + 5001)).toBe(Infinity);
    expect(mtimeAgeMs(n, Number.NaN)).toBeNaN();
  });
});

/** A toy whose fingerprint is `source`, and whose `collect` can change it mid-collection. */
function fingerprintedDefinition(collect: () => Toy, fingerprint: () => string) {
  return fencedDefinition(collect, {
    freshness: { ttlMs: 500, staleMs: OWNER_TTL_MS, fingerprint },
  });
}

describe("ReadingStore handoff", () => {
  const collected = { label: "collected", count: 7 };

  test("a valid handoff collects and publishes under its own generation", async () => {
    const runtime = toyRuntime();
    const definition = fencedDefinition(() => collected);
    expect(refreshes(runtime, storeAt(runtime), definition)).toBe(true);
    const handoff = handoffOf(runtime);

    expect(await storeAt(runtime).runHandoff(definition, handoff)).toBe(true);
    expect(namesEndingWith(runtime, ".result.json")).toEqual([`1.${handoff.owner}.result.json`]);
    expect(renderOf(runtime, storeAt(runtime), definition)).toEqual({
      value: collected,
      refreshed: false,
    });
    // The worker's own owner is gone; the claim it settled is retained.
    expect(namesEndingWith(runtime, ".owner")).toEqual([]);
    expect(namesEndingWith(runtime, ".claim")).toEqual(["1.claim"]);
  });

  test("a handoff naming a cursor reading collects nothing and creates nothing", async () => {
    const runtime = toyRuntime();

    expect(
      await storeAt(runtime).runHandoff(toyDefinition(), {
        input: INPUT,
        generation: "1",
        owner: "00000000-0000-4000-8000-000000000001",
      }),
    ).toBe(false);
    expect(runtime.readdirSync(ROOT)).toEqual([]);
  });

  test("a handoff repairs the modes of a reading directory and container widened since the claim", async () => {
    const runtime = toyRuntime();
    const definition = fencedDefinition(() => collected);
    expect(refreshes(runtime, storeAt(runtime), definition)).toBe(true);
    const handoff = handoffOf(runtime);
    const readingDirectory = path.join(ROOT, "toy");
    const container = containerPath(runtime);
    runtime.mkdirSync(readingDirectory, { mode: 0o755 });
    runtime.mkdirSync(container, { mode: 0o755 });

    expect(await storeAt(runtime).runHandoff(definition, handoff)).toBe(true);
    expect(runtime.statSync(readingDirectory)?.mode).toBe(0o700);
    expect(runtime.statSync(container)?.mode).toBe(0o700);
  });

  test("a handoff whose container is removed during collection publishes nothing and recreates nothing", async () => {
    const runtime = toyRuntime();
    let container = "";
    const definition = fencedDefinition(() => {
      for (const name of runtime.readdirSync(container)) {
        runtime.unlinkSync(path.join(container, name));
      }
      runtime.rmdirSync(container);
      return collected;
    });
    expect(refreshes(runtime, storeAt(runtime), definition)).toBe(true);
    container = containerPath(runtime);

    expect(await storeAt(runtime).runHandoff(definition, handoffOf(runtime))).toBe(false);
    expect(runtime.lstatSync(container)).toBeNull();
  });

  test("a fenced reading without freshness is collected, published and served fresh", async () => {
    const runtime = toyRuntime();
    const { freshness: _, ...definition } = fencedDefinition(() => collected);
    expect(refreshes(runtime, storeAt(runtime), definition)).toBe(true);

    expect(await storeAt(runtime).runHandoff(definition, handoffOf(runtime))).toBe(true);
    expect(renderOf(runtime, storeAt(runtime), definition)).toEqual({
      value: collected,
      refreshed: false,
    });
  });

  test("a source change during collection reads stale, so the next render refreshes", async () => {
    // The stored fingerprint must be the one observed before `collect`, or a change
    // that lands mid-collection is recorded as the new value's evidence and the pre-change value
    // reads fresh until the TTL expires.
    const runtime = toyRuntime();
    let source = "v1";
    const definition = fingerprintedDefinition(
      () => {
        source = "v2";
        return collected;
      },
      () => source,
    );
    expect(refreshes(runtime, storeAt(runtime), definition)).toBe(true);

    expect(await storeAt(runtime).runHandoff(definition, handoffOf(runtime))).toBe(true);
    expect(renderOf(runtime, storeAt(runtime, START_MS + 1), definition)).toEqual({
      value: collected,
      refreshed: true,
    });
  });

  test.each([
    ["a mismatched input hash", (handoff: Handoff) => ({ ...handoff, input: { id: "beta" } })],
    ["a superseded generation", (handoff: Handoff) => ({ ...handoff, generation: "2" })],
    ["a malformed generation", (handoff: Handoff) => ({ ...handoff, generation: "0x1" })],
    [
      "a foreign owner",
      (handoff: Handoff) => ({ ...handoff, owner: "00000000-0000-4000-8000-000000000009" }),
    ],
    ["a malformed owner", (handoff: Handoff) => ({ ...handoff, owner: "nope" })],
    ["an undecodable input", (handoff: Handoff) => ({ ...handoff, input: 42 })],
  ])("a handoff with %s is refused before collecting", async (_label, corrupt) => {
    const runtime = toyRuntime();
    let collectCalls = 0;
    let fingerprintCalls = 0;
    const definition = fingerprintedDefinition(
      () => {
        collectCalls++;
        return collected;
      },
      () => {
        fingerprintCalls++;
        return "source";
      },
    );
    expect(refreshes(runtime, storeAt(runtime), definition)).toBe(true);
    fingerprintCalls = 0;

    expect(await storeAt(runtime).runHandoff(definition, corrupt(handoffOf(runtime)))).toBe(false);
    expect(collectCalls).toBe(0);
    expect(fingerprintCalls).toBe(0);
    expect(namesEndingWith(runtime, ".result.json")).toEqual([]);
    // The refused handoff never touched the live owner.
    expect(runtime.statSync(ownerPath(runtime, handoffOf(runtime)))).not.toBeNull();
  });

  test("a failed collect leaves prior results untouched and keeps its own owner", async () => {
    const runtime = toyRuntime();
    let fail = false;
    const definition = fencedDefinition(() => (fail ? null : collected));
    await seedFencedReading(runtime, storeAt(runtime), definition, INPUT, {
      label: "published",
      count: 1,
    });
    const published = namesEndingWith(runtime, ".result.json");

    fail = true;
    const later = storeAt(runtime, START_MS + 1000);
    expect(refreshes(runtime, later, definition)).toBe(true);
    const handoff = handoffOf(runtime);
    expect(await later.runHandoff(definition, handoff)).toBe(false);

    expect(namesEndingWith(runtime, ".result.json")).toEqual(published);
    // The owner stays, so the claim throttles the retry until it is `ownerTtlMs` old.
    expect(runtime.statSync(ownerPath(runtime, handoff))).not.toBeNull();
    expect(later.open(definition).current(INPUT)).toEqual({ label: "published", count: 1 });
  });

  test("a collector that throws is a refused handoff, not an unhandled rejection", async () => {
    const runtime = toyRuntime();
    const definition = fencedDefinition(() => {
      throw new Error("collector exploded");
    });
    expect(refreshes(runtime, storeAt(runtime), definition)).toBe(true);
    const handoff = handoffOf(runtime);

    expect(await storeAt(runtime).runHandoff(definition, handoff)).toBe(false);
    // A throw is a failed collection like a null, so it keeps its owner too.
    expect(runtime.statSync(ownerPath(runtime, handoff))).not.toBeNull();
  });

  test("a collection whose claim was superseded still removes its own owner", async () => {
    // The newer generation's owner is fresh, so no settle or prune reaps the older one: only this
    // child's release can remove it. A lost claim is not a failed collection.
    const runtime = toyRuntime();
    const newerOwner = "00000000-0000-4000-8000-000000000002";
    const newerOwnerName = `2.${newerOwner}.owner`;
    const definition = fencedDefinition(() => {
      const container = containerPath(runtime);
      runtime.writeFileSync(path.join(container, newerOwnerName), newerOwner, {
        mode: 0o600,
        flag: "wx",
      });
      runtime.writeFileSync(path.join(container, "2.claim"), newerOwnerName, {
        mode: 0o600,
        flag: "wx",
      });
      return collected;
    });
    expect(refreshes(runtime, storeAt(runtime), definition)).toBe(true);
    const handoff = handoffOf(runtime);

    expect(await storeAt(runtime).runHandoff(definition, handoff)).toBe(false);
    expect(namesEndingWith(runtime, ".result.json")).toEqual([]);
    expect(namesEndingWith(runtime, ".owner")).toEqual([newerOwnerName]);
  });

  test("a collection whose publish fails still removes its own owner", async () => {
    // The value was collected, so the failure is the store's, not the source's: no backoff.
    class FailingRenameRuntime extends MockPlatformRuntime {
      override renameSync(oldPath: string, newPath: string): void {
        if (newPath.endsWith(".result.json")) {
          throw new Error("EIO: rename failed");
        }
        super.renameSync(oldPath, newPath);
      }
    }
    const runtime = new FailingRenameRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: ROOT },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    const definition = fencedDefinition(() => collected);
    expect(refreshes(runtime, storeAt(runtime), definition)).toBe(true);
    const handoff = handoffOf(runtime);

    expect(await storeAt(runtime).runHandoff(definition, handoff)).toBe(false);
    expect(namesEndingWith(runtime, ".result.json")).toEqual([]);
    expect(runtime.statSync(ownerPath(runtime, handoff))).toBeNull();
  });

  test("an old worker cleanup cannot remove ownership taken over during collection", async () => {
    const runtime = toyRuntime();
    let takeOver = true;
    const definition = fencedDefinition(() => {
      if (takeOver) {
        takeOver = false;
        storeAt(runtime, AFTER_TTL_MS).open(definition).current(INPUT);
        runtime.setNow(new Date(AFTER_TTL_MS));
      }
      return collected;
    });
    expect(refreshes(runtime, storeAt(runtime), definition)).toBe(true);
    const oldHandoff = handoffOf(runtime);

    expect(await storeAt(runtime).runHandoff(definition, oldHandoff)).toBe(false);

    const newHandoff = handoffOf(runtime, 1);
    expect(newHandoff.generation).toBe("2");
    expect(runtime.statSync(ownerPath(runtime, oldHandoff))).toBeNull();
    expect(runtime.statSync(ownerPath(runtime, newHandoff))).not.toBeNull();
  });

  test("an old worker cannot publish over a newer generation", async () => {
    const runtime = toyRuntime();
    let takeOver = true;
    const definition = fencedDefinition(async () => {
      if (takeOver) {
        takeOver = false;
        const newer = storeAt(runtime, AFTER_TTL_MS);
        expect(refreshes(runtime, newer, definition)).toBe(true);
        expect(await newer.runHandoff(definition, handoffOf(runtime, 1))).toBe(true);
        return { label: "older", count: 1 };
      }
      return { label: "newer", count: 2 };
    });
    expect(refreshes(runtime, storeAt(runtime), definition)).toBe(true);
    const oldHandoff = handoffOf(runtime);

    expect(await storeAt(runtime).runHandoff(definition, oldHandoff)).toBe(false);

    expect(namesEndingWith(runtime, ".result.json")).toEqual([
      `2.${handoffOf(runtime, 1).owner}.result.json`,
    ]);
    expect(storeAt(runtime, AFTER_TTL_MS).open(definition).current(INPUT)).toEqual({
      label: "newer",
      count: 2,
    });
  });

  test("a takeover after collection prevents the superseded worker from publishing", async () => {
    const runtime = toyRuntime();
    let takeOver = true;
    const definition = fencedDefinition(() => {
      const value = { label: "exact", count: 3 };
      if (takeOver) {
        takeOver = false;
        storeAt(runtime, AFTER_TTL_MS).open(definition).current(INPUT);
      }
      return value;
    });
    expect(refreshes(runtime, storeAt(runtime), definition)).toBe(true);
    const oldHandoff = handoffOf(runtime);

    expect(await storeAt(runtime).runHandoff(definition, oldHandoff)).toBe(false);

    expect(namesEndingWith(runtime, ".result.json")).toEqual([]);
    expect(runtime.statSync(ownerPath(runtime, oldHandoff))).toBeNull();
    expect(runtime.statSync(ownerPath(runtime, handoffOf(runtime, 1)))).not.toBeNull();
  });

  test("a takeover during publication prevents the superseded result rename", async () => {
    class PublicationBoundaryRuntime extends MockPlatformRuntime {
      takeOver = false;
      resultRenames = 0;
      onTemporary?: () => void;

      override writeFileSync(filePath: string, data: string, options?: WriteFileSyncOptions): void {
        super.writeFileSync(filePath, data, options);
        if (this.takeOver && filePath.endsWith(".tmp")) {
          this.takeOver = false;
          this.onTemporary?.();
        }
      }

      override renameSync(oldPath: string, newPath: string): void {
        if (newPath.endsWith(".result.json")) {
          this.resultRenames++;
        }
        super.renameSync(oldPath, newPath);
      }
    }

    const runtime = new PublicationBoundaryRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: ROOT },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    const definition = fencedDefinition(() => collected);
    expect(refreshes(runtime, storeAt(runtime), definition)).toBe(true);
    const oldHandoff = handoffOf(runtime);
    runtime.onTemporary = () => {
      storeAt(runtime, AFTER_TTL_MS).open(definition).current(INPUT);
    };
    runtime.takeOver = true;

    expect(await storeAt(runtime).runHandoff(definition, oldHandoff)).toBe(false);

    expect(namesEndingWith(runtime, ".result.json")).toEqual([]);
    expect(namesEndingWith(runtime, ".tmp")).toEqual([]);
    expect(runtime.resultRenames).toBe(0);
    expect(runtime.statSync(ownerPath(runtime, handoffOf(runtime, 1)))).not.toBeNull();
  });

  test("publication pruning follows a concurrently settled newer generation", async () => {
    const newerOwner = "00000000-0000-4000-8000-000000000002";

    class PublicationPruneRaceRuntime extends MockPlatformRuntime {
      race = false;

      override renameSync(oldPath: string, newPath: string): void {
        super.renameSync(oldPath, newPath);
        if (!this.race || !newPath.endsWith(".result.json")) {
          return;
        }
        this.race = false;
        const container = path.dirname(newPath);
        const newerOwnerName = `2.${newerOwner}.owner`;
        const entry = super.readFileSync(newPath);
        super.writeFileSync(path.join(container, newerOwnerName), newerOwner, {
          mode: 0o600,
          flag: "wx",
        });
        super.writeFileSync(path.join(container, "2.claim"), newerOwnerName, {
          mode: 0o600,
          flag: "wx",
        });
        super.writeFileSync(path.join(container, `2.${newerOwner}.result.json`), entry, {
          mode: 0o600,
          flag: "wx",
        });
      }
    }

    const runtime = new PublicationPruneRaceRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: ROOT } });
    runtime.race = true;

    await seedFencedReading(
      runtime,
      storeAt(runtime),
      fencedDefinition(() => collected),
      INPUT,
      collected,
    );

    expect(namesEndingWith(runtime, ".claim")).toEqual(["2.claim"]);
    expect(namesEndingWith(runtime, ".result.json")).toEqual([`2.${newerOwner}.result.json`]);
    expect(namesEndingWith(runtime, ".owner")).toEqual([`2.${newerOwner}.owner`]);
  });

  test("with results 1 and 2 visible, the reader serves generation 2 even when it is listed last", async () => {
    // A publisher killed between its rename and its prune leaves the result it superseded beside it.
    const older = { label: "older", count: 1 };
    const runtime = new LowestGenerationFirstRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: ROOT } });
    runtime.setNow(new Date(START_MS));
    const definition = fencedDefinition(() => collected);
    await seedFencedReading(runtime, storeAt(runtime), definition, INPUT, older);
    const container = containerPath(runtime);
    const [olderName] = namesEndingWith(runtime, ".result.json");
    const olderEnvelope = runtime.readFileSync(path.join(container, olderName!));
    await seedFencedReading(runtime, storeAt(runtime), definition, INPUT, collected);
    runtime.writeFileSync(path.join(container, olderName!), olderEnvelope, { mode: 0o600 });

    const listed = runtime.readdirSync(container).filter((name) => name.endsWith(".result.json"));
    expect(listed).toHaveLength(2);
    expect(listed[0]).toBe(olderName);
    expect(listed[0]).toStartWith("1.");
    expect(listed[1]).toStartWith("2.");

    expect(latestResultPath(container, runtime)).toBe(path.join(container, listed[1]!));
    expect(renderOf(runtime, storeAt(runtime), definition)).toEqual({
      value: collected,
      refreshed: false,
    });
  });

  test("reverse completion of repeated generations leaves fixed bounded refresh state", async () => {
    const runtime = toyRuntime();
    let collectCalls = 0;
    const definition = fencedDefinition(() => {
      collectCalls++;
      return collected;
    });
    const generationCount = 12;

    for (let index = 0; index < generationCount; index++) {
      const at = START_MS + index * (OWNER_TTL_MS + 1);
      expect(refreshes(runtime, storeAt(runtime, at), definition)).toBe(true);
    }
    const handoffs = Array.from({ length: generationCount }, (_, index) =>
      handoffOf(runtime, index),
    );

    for (const handoff of handoffs.toReversed()) {
      await storeAt(runtime).runHandoff(definition, handoff);
    }

    expect(namesEndingWith(runtime, ".claim")).toHaveLength(1);
    expect(namesEndingWith(runtime, ".result.json")).toHaveLength(1);
    expect(namesEndingWith(runtime, ".owner")).toHaveLength(0);
    expect(collectCalls).toBe(1);
  });

  test("publication removes a stale unclaimed owner without deleting retained state", async () => {
    const orphanOwner = "00000000-0000-4000-8000-000000000099";
    const runtime = toyRuntime();
    const definition = fencedDefinition(() => collected);
    await seedFencedReading(runtime, storeAt(runtime), definition, INPUT, collected);
    runtime.writeFileSync(
      path.join(containerPath(runtime), `99.${orphanOwner}.owner`),
      orphanOwner,
      { mode: 0o600, flag: "wx" },
    );

    await seedFencedReading(runtime, storeAt(runtime, AFTER_TTL_MS), definition, INPUT, collected);

    expect(namesEndingWith(runtime, ".claim")).toEqual(["2.claim"]);
    expect(namesEndingWith(runtime, ".result.json")).toHaveLength(1);
    expect(namesEndingWith(runtime, ".owner")).toEqual([]);
  });

  test("(a) a stale container temp is removed along with the result, claim and read value intact", async () => {
    const tempUuid = "00000000-0000-4000-8000-000000000001";
    const runtime = toyRuntime();
    const definition = fencedDefinition(() => collected);
    await seedFencedReading(runtime, storeAt(runtime, START_MS), definition, INPUT, collected);

    runtime.writeFileSync(
      path.join(containerPath(runtime), `${tempUuid}.tmp`),
      '{"stale":"temp"}',
      { mode: 0o600, flag: "wx" },
    );

    await seedFencedReading(
      runtime,
      storeAt(runtime, START_MS + OWNER_TTL_MS + 1),
      definition,
      INPUT,
      collected,
    );

    expect(namesEndingWith(runtime, ".tmp")).toHaveLength(0);
    expect(namesEndingWith(runtime, ".claim")).toHaveLength(1);
    expect(namesEndingWith(runtime, ".result.json")).toHaveLength(1);
    expect(
      storeAt(runtime, START_MS + OWNER_TTL_MS + 1)
        .open(definition)
        .current(INPUT),
    ).toEqual(collected);
  });

  test("(b) a container temp written just before a publish at the same time survives", async () => {
    const tempUuid = "00000000-0000-4000-8000-000000000002";
    const runtime = toyRuntime();
    const definition = fencedDefinition(() => collected);
    await seedFencedReading(runtime, storeAt(runtime, START_MS), definition, INPUT, collected);

    runtime.writeFileSync(
      path.join(containerPath(runtime), `${tempUuid}.tmp`),
      '{"fresh":"temp"}',
      { mode: 0o600, flag: "wx" },
    );

    await seedFencedReading(runtime, storeAt(runtime, START_MS), definition, INPUT, collected);

    expect(namesEndingWith(runtime, ".tmp")).toHaveLength(1);
  });

  test("(c) non-matching names like notes.tmp or x.result.json.tmp survive past the TTL", async () => {
    const runtime = toyRuntime();
    const definition = fencedDefinition(() => collected);
    await seedFencedReading(runtime, storeAt(runtime, START_MS), definition, INPUT, collected);

    runtime.writeFileSync(path.join(containerPath(runtime), "notes.tmp"), '{"notes":"temp"}', {
      mode: 0o600,
      flag: "wx",
    });
    runtime.writeFileSync(
      path.join(containerPath(runtime), `x.${collected.label}.result.json.tmp`),
      '{"weird":"temp"}',
      { mode: 0o600, flag: "wx" },
    );

    await seedFencedReading(
      runtime,
      storeAt(runtime, START_MS + OWNER_TTL_MS + 1),
      definition,
      INPUT,
      collected,
    );

    expect(namesEndingWith(runtime, ".tmp")).toHaveLength(2);
    expect(namesEndingWith(runtime, "notes.tmp")).toHaveLength(1);
  });

  test("publication prunes an owner and a temp a day ahead, and keeps both 1 s ahead", async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const farOwner = "00000000-0000-4000-8000-0000000000a1";
    const farTemp = "00000000-0000-4000-8000-0000000000a2";
    const nearOwner = "00000000-0000-4000-8000-0000000000b1";
    const nearTemp = "00000000-0000-4000-8000-0000000000b2";
    // A TTL far beyond either offset, so only the forward bound can decide.
    const definition = fencedDefinition(() => collected, { ownerTtlMs: 365 * dayMs });
    const runtime = toyRuntime();
    await seedFencedReading(runtime, storeAt(runtime), definition, INPUT, collected);
    const container = containerPath(runtime);

    // Generations above any claim, so `settleClaim` (which reclaims only lower owners) leaves them
    // to `pruneSupersededClaims`, and neither is the retained owner.
    runtime.setNow(new Date(START_MS + dayMs));
    runtime.writeFileSync(path.join(container, `99.${farOwner}.owner`), farOwner, { mode: 0o600 });
    runtime.writeFileSync(path.join(container, `${farTemp}.tmp`), "{}", { mode: 0o600 });
    runtime.setNow(new Date(START_MS + 1000));
    runtime.writeFileSync(path.join(container, `98.${nearOwner}.owner`), nearOwner, {
      mode: 0o600,
    });
    runtime.writeFileSync(path.join(container, `${nearTemp}.tmp`), "{}", { mode: 0o600 });

    expect(await seedFencedReading(runtime, storeAt(runtime), definition, INPUT, collected)).toBe(
      true,
    );

    expect(namesEndingWith(runtime, ".claim")).toEqual(["2.claim"]);
    expect(namesEndingWith(runtime, ".owner")).toEqual([`98.${nearOwner}.owner`]);
    expect(namesEndingWith(runtime, ".tmp")).toEqual([`${nearTemp}.tmp`]);
  });

  /*
   * An owner exactly at the TTL still counts as live to acquisition (see "acquireClaim refuses a
   * claim a live owner holds..."), so cleanup removes owners and temps only once they are strictly
   * past it, never on the same instant acquisition would refuse.
   */
  test("publication keeps an unclaimed owner and a temp exactly at the owner TTL, and prunes both a millisecond later", async () => {
    const strayOwner = "00000000-0000-4000-8000-0000000000c1";
    const strayTemp = "00000000-0000-4000-8000-0000000000c2";
    const runtime = toyRuntime();
    const definition = fencedDefinition(() => collected);
    await seedFencedReading(runtime, storeAt(runtime), definition, INPUT, collected);
    const container = containerPath(runtime);
    // A generation above every claim, so settling leaves it to publication's pruning.
    runtime.writeFileSync(path.join(container, `99.${strayOwner}.owner`), strayOwner, {
      mode: 0o600,
    });
    runtime.writeFileSync(path.join(container, `${strayTemp}.tmp`), "{}", { mode: 0o600 });

    const atTtl = START_MS + OWNER_TTL_MS;
    await seedFencedReading(runtime, storeAt(runtime, atTtl), definition, INPUT, collected);
    expect(namesEndingWith(runtime, ".owner")).toEqual([`99.${strayOwner}.owner`]);
    expect(namesEndingWith(runtime, ".tmp")).toEqual([`${strayTemp}.tmp`]);

    await seedFencedReading(runtime, storeAt(runtime, atTtl + 1), definition, INPUT, collected);
    expect(namesEndingWith(runtime, ".owner")).toEqual([]);
    expect(namesEndingWith(runtime, ".tmp")).toEqual([]);
  });

  test("settling keeps a lower owner exactly at the owner TTL or a second old, and reaps one past it", () => {
    const atTtlOwner = "00000000-0000-4000-8000-0000000000d1";
    const recentOwner = "00000000-0000-4000-8000-0000000000d2";
    const runtime = toyRuntime();
    const container = storeAt(runtime).entryPath(
      fencedDefinition(() => null),
      INPUT,
    )!;
    runtime.mkdirSync(path.dirname(container), { recursive: true, mode: 0o700 });
    const clock = (nowMs: number) => ({ nowMs, ownerTtlMs: OWNER_TTL_MS });
    const crashed = acquireClaim(container, runtime, clock(START_MS))!;
    const settleAt = START_MS + OWNER_TTL_MS + 1;
    runtime.setNow(new Date(settleAt - OWNER_TTL_MS));
    runtime.writeFileSync(path.join(container, `1.${atTtlOwner}.owner`), atTtlOwner, {
      mode: 0o600,
    });
    runtime.setNow(new Date(settleAt - 1000));
    runtime.writeFileSync(path.join(container, `1.${recentOwner}.owner`), recentOwner, {
      mode: 0o600,
    });

    runtime.setNow(new Date(settleAt));
    const next = acquireClaim(container, runtime, clock(settleAt))!;

    expect(next.generation).toBe("2");
    expect(namesEndingWith(runtime, ".owner")).not.toContain(`1.${crashed.owner}.owner`);
    expect(namesEndingWith(runtime, ".owner")).toEqual([
      `1.${atTtlOwner}.owner`,
      `1.${recentOwner}.owner`,
      `2.${next.owner}.owner`,
    ]);
  });

  test("a reader retries once when its selected result is pruned for a newer result", async () => {
    class ConcurrentReadPruneRuntime extends MockPlatformRuntime {
      race = false;
      onSelect?: () => void;
      /** Run once, inside the next result rename, before that rename lands. */
      duringPublication?: () => void;

      override readFileSync(filePath: string): string {
        if (this.race && filePath.endsWith(".result.json")) {
          this.race = false;
          this.unlinkSync(filePath);
          this.onSelect?.();
        }
        return super.readFileSync(filePath);
      }

      override renameSync(oldPath: string, newPath: string): void {
        const during = this.duringPublication;
        if (!during || !newPath.endsWith(".result.json")) {
          super.renameSync(oldPath, newPath);
          return;
        }
        this.duringPublication = undefined;
        // A publication is asynchronous, so it cannot be started from inside a synchronous read.
        // The race is run the other way round: the reader runs inside the newer publication, has
        // already selected the older result, and the newer one lands before it reads.
        this.onSelect = () => super.renameSync(oldPath, newPath);
        this.race = true;
        during();
      }
    }

    const runtime = new ConcurrentReadPruneRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: ROOT },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.setNow(new Date(START_MS));
    let collections = 0;
    const definition = fencedDefinition(() => {
      collections += 1;
      return collected;
    });
    await seedFencedReading(runtime, storeAt(runtime), definition, INPUT, {
      label: "older",
      count: 1,
    });
    let observed: unknown;
    runtime.duringPublication = () => {
      observed = storeAt(runtime).open(definition).current(INPUT);
    };
    await seedFencedReading(runtime, storeAt(runtime), definition, INPUT, {
      label: "newer",
      count: 2,
    });

    expect(observed).toEqual({ label: "newer", count: 2 });
    // "Retries *once*" is the whole claim: the race must resolve into the newer result, not
    // degrade into a cold miss that collects again and hands off another refresh. Without these
    // two the test passes against a reader that gives up and starts over.
    expect(collections).toBe(0);
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);
  });

  test("a newest result no read can open is a miss after one retry, and the next publish repairs the reading", async () => {
    // A `sudo agent-statusbar ...` run leaves a generation this user cannot read. Here a directory stands
    // at the newest result's name, which no read opens, however often it is retried.
    //
    // The read is synchronous, so Bun's own test timeout cannot interrupt a reader that retries
    // forever. The test keeps its own deadline instead, from inside the read: past it, the
    // unreadable result is taken away so that the loop can end, and the test fails on the deadline.
    const DEADLINE_MS = 2000;
    const sudoOwner = "00000000-0000-4000-8000-0000000000ff";

    class UnreadableNewestRuntime extends MockPlatformRuntime {
      unreadable: string | null = null;
      deadline = Infinity;
      reads = 0;
      overran = false;

      override readFileSync(filePath: string): string {
        if (filePath === this.unreadable) {
          this.reads++;
          if (performance.now() > this.deadline) {
            this.overran = true;
            this.unlinkSync(filePath);
          }
        }
        return super.readFileSync(filePath);
      }
    }

    const runtime = new UnreadableNewestRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: ROOT },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.setNow(new Date(START_MS));
    const definition = fencedDefinition(() => collected);
    await seedFencedReading(runtime, storeAt(runtime), definition, INPUT, {
      label: "older",
      count: 1,
    });
    const container = containerPath(runtime);
    const unreadable = path.join(container, `2.${sudoOwner}.result.json`);
    runtime.writeFileSync(path.join(container, "2.claim"), `2.${sudoOwner}.owner`, {
      mode: 0o600,
      flag: "wx",
    });
    runtime.mkdirSync(unreadable, { mode: 0o700 });
    expect(latestResultPath(container, runtime)).toBe(unreadable);
    runtime.unreadable = unreadable;
    runtime.deadline = performance.now() + DEADLINE_MS;

    const render = renderOf(runtime, storeAt(runtime), definition);

    expect(runtime.overran, `the reader was still retrying after ${DEADLINE_MS} ms`).toBe(false);
    expect(runtime.reads).toBe(2);
    // It does not fall back to the older generation, and it hands off exactly one refresh.
    expect(render).toEqual({ value: null, refreshed: true });
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);

    const handoff = handoffOf(runtime);
    expect(handoff.generation).toBe("3");
    expect(await storeAt(runtime).runHandoff(definition, handoff)).toBe(true);
    expect(renderOf(runtime, storeAt(runtime), definition)).toEqual({
      value: collected,
      refreshed: false,
    });
    expect(namesEndingWith(runtime, ".claim")).toEqual(["3.claim"]);
    expect(namesEndingWith(runtime, ".result.json")).toEqual([`3.${handoff.owner}.result.json`]);
  });

  test("a publication temp listed but gone before it is stat'd stops neither the publish, nor its prune, nor its sweep", async () => {
    // A concurrent publisher renamed its `<uuid>.tmp` between this pass's `readdir` and its `lstat`.
    const runtime = toyRuntime();
    const definition = fencedDefinition(() => collected);
    await seedFencedReading(runtime, storeAt(runtime), definition, INPUT, {
      label: "older",
      count: 1,
    });
    // A declared reading directory, for the post-publish sweep to leave its marker in.
    runtime.mkdirSync(path.join(ROOT, "command"), { recursive: true, mode: 0o700 });
    listGhost(runtime, containerPath(runtime), "00000000-0000-4000-8000-0000000000ee.tmp");
    // Past the 500 ms TTL, so the render serves the older value and refreshes.
    const later = START_MS + 1000;
    expect(refreshes(runtime, storeAt(runtime, later), definition)).toBe(true);
    const handoff = handoffOf(runtime);

    expect(await storeAt(runtime, later).runHandoff(definition, handoff)).toBe(true);

    expect(namesEndingWith(runtime, ".claim")).toEqual(["2.claim"]);
    expect(namesEndingWith(runtime, ".result.json")).toEqual([`2.${handoff.owner}.result.json`]);
    expect(runtime.statSync(path.join(ROOT, "command", ".swept"))).not.toBeNull();
    expect(renderOf(runtime, storeAt(runtime, later), definition)).toEqual({
      value: collected,
      refreshed: false,
    });
  });
});

const argument = (command: Array<string>, flag: string): string =>
  command[command.indexOf(flag) + 1]!;

/**
 * A failed collection keeps its owner, so a reading whose source keeps failing forks
 * one detached child per owner TTL instead of one per render. On a real filesystem, because the
 * backoff is measured from the owner file's real mtime.
 */
describe("ReadingStore failed-collection backoff on a real filesystem", () => {
  test.each([
    ["returns null", (): Toy | null => null],
    [
      "throws",
      (): Toy | null => {
        throw new Error("collector exploded");
      },
    ],
  ])(
    "a collector that %s is retried once per owner TTL, not once per render",
    async (_label, collect) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-failed-collect-"));
      try {
        const base = new BunRuntimeAdapter();
        const spawns: Array<Array<string>> = [];
        const runtime = withRuntime(base, {
          env: (name) => (name === "AGENT_STATUSBAR_CACHE_DIR" ? root : base.env(name)),
          spawnSelfBackground: (args) => {
            spawns.push([...args]);
            return true;
          },
        });
        const definition = fencedDefinition(collect);

        /** One render, then the detached child it started, if it started one. */
        async function round(nowMs: number): Promise<void> {
          const before = spawns.length;
          expect(
            createReadingStore(runtime, new Date(nowMs)).open(definition).current(INPUT),
          ).toBeNull();
          if (spawns.length === before) {
            return;
          }
          const command = spawns.at(-1)!;
          const handoff = {
            input: JSON.parse(argument(command, "--input")),
            generation: argument(command, "--generation"),
            owner: argument(command, "--owner"),
          };
          expect(
            await createReadingStore(runtime, new Date(nowMs)).runHandoff(definition, handoff),
          ).toBe(false);
        }

        for (let index = 0; index < 5; index++) {
          await round(Date.now());
        }
        expect(spawns).toHaveLength(1);

        const directory = path.join(root, "toy");
        const container = path.join(directory, fs.readdirSync(directory)[0]!);
        const first = spawns[0]!;
        const ownerFile = path.join(
          container,
          `${argument(first, "--generation")}.${argument(first, "--owner")}.owner`,
        );
        // Anchored to the owner's own write, which lands a little after the first round's clock.
        const ownerWrittenMs = Math.ceil(fs.statSync(ownerFile).mtimeMs);
        await round(ownerWrittenMs + OWNER_TTL_MS + 1);
        expect(spawns).toHaveLength(2);
        expect(argument(spawns[1]!, "--generation")).toBe("2");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

/** A mode the store never sets, so a followed link shows up as 0o700. */
const LINK_TARGET_MODE = 0o751;

/** The real adapter with its cache root at `root`, and detached refreshes recorded, not launched. */
function realCache(root: string) {
  const base = new BunRuntimeAdapter();
  const spawns: Array<Array<string>> = [];
  const runtime = withRuntime(base, {
    env: (name) => (name === "AGENT_STATUSBAR_CACHE_DIR" ? root : base.env(name)),
    spawnSelfBackground: (args) => {
      spawns.push([...args]);
      return true;
    },
  });
  return { runtime, spawns };
}

function handoffFrom(command: Array<string>): Handoff {
  return {
    input: JSON.parse(argument(command, "--input")),
    generation: argument(command, "--generation"),
    owner: argument(command, "--owner"),
  };
}

/** A directory outside the cache at a mode the store never sets, or nothing for a dangling link. */
function makeTarget(target: string, kind: "a directory" | "nothing"): void {
  if (kind === "a directory") {
    fs.mkdirSync(target);
    fs.chmodSync(target, LINK_TARGET_MODE);
  }
}

function expectUntouched(target: string, kind: "a directory" | "nothing"): void {
  if (kind === "a directory") {
    expect(fs.statSync(target).mode & 0o777).toBe(LINK_TARGET_MODE);
    expect(fs.readdirSync(target)).toEqual([]);
  } else {
    expect(fs.existsSync(target)).toBe(false);
  }
}

function withBase(run: (base: string) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-linked-store-"));
    try {
      await run(base);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  };
}

/**
 * A symbolic link where one of the store's own directories belongs is refused, not followed.
 *
 * On a real file system, because the mock runtime does not enforce modes and its `mkdirSync`
 * replaces a link entry rather than following it. Every target is set to 0o751 first: a mode the
 * store would never choose, so a follow shows up as 0o700.
 */
describe("ReadingStore symbolic links where its own directories belong", () => {
  test.each(["a directory", "nothing"] as const)(
    "a fenced reading directory that links to %s is not created through, chmodded or written",
    (kind) =>
      withBase(async (base) => {
        const root = path.join(base, "cache");
        const target = path.join(base, "outside");
        const link = path.join(root, "git-status");
        fs.mkdirSync(root);
        makeTarget(target, kind);
        fs.symlinkSync(target, link);
        const { runtime, spawns } = realCache(root);
        const definition = fencedDefinition(() => ({ label: "f", count: 1 }), {
          name: "git-status",
        });

        expect(createReadingStore(runtime, new Date()).open(definition).current(INPUT)).toBeNull();
        expectUntouched(target, kind);
        expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
        expect(spawns).toEqual([]);
        // The detached child refuses the same link, whatever its argv says.
        const handoff = { input: INPUT, generation: "1", owner: crypto.randomUUID() };
        expect(await createReadingStore(runtime, new Date()).runHandoff(definition, handoff)).toBe(
          false,
        );

        expectUntouched(target, kind);
        expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      })(),
  );

  test.each(["a directory", "nothing"] as const)(
    "a cursor reading directory that links to %s is not created through, chmodded or written",
    (kind) =>
      withBase((base) => {
        const root = path.join(base, "cache");
        const target = path.join(base, "outside");
        const link = path.join(root, "transcript-scan");
        fs.mkdirSync(root);
        makeTarget(target, kind);
        fs.symlinkSync(target, link);
        const { runtime } = realCache(root);
        const definition = toyDefinition({ name: "transcript-scan" });

        const store = createReadingStore(runtime, new Date());
        expect(() => store.open(definition).publish(INPUT, { label: "c", count: 1 })).not.toThrow();

        expectUntouched(target, kind);
        expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      })(),
  );

  test(
    "a refresh of an entry container that links elsewhere takes no claim there",
    withBase(async (base) => {
      const root = path.join(base, "cache");
      const target = path.join(base, "outside");
      const { runtime, spawns } = realCache(root);
      const definition = fencedDefinition(() => ({ label: "f", count: 1 }), {
        name: "git-status",
      });
      expect(
        await seedFencedReading(
          runtime,
          createReadingStore(runtime, new Date()),
          definition,
          INPUT,
          { label: "f", count: 1 },
        ),
      ).toBe(true);
      const container = createReadingStore(runtime, new Date()).entryPath(definition, INPUT)!;
      fs.rmSync(container, { recursive: true });
      makeTarget(target, "a directory");
      fs.symlinkSync(target, container);

      expect(createReadingStore(runtime, new Date()).open(definition).current(INPUT)).toBeNull();

      expect(spawns).toEqual([]);
      expectUntouched(target, "a directory");
      expect(fs.lstatSync(container).isSymbolicLink()).toBe(true);
    }),
  );

  test(
    "an entry container replaced by a link while its refresh collects is not published into",
    withBase(async (base) => {
      const root = path.join(base, "cache");
      const target = path.join(base, "outside");
      const { runtime, spawns } = realCache(root);
      let container = "";
      // The swap happens mid-collection: the claim's files move with the directory, so the claim
      // still reads as current through the link and only the publish is left to refuse it.
      const definition = fencedDefinition(
        () => {
          fs.renameSync(container, target);
          fs.chmodSync(target, LINK_TARGET_MODE);
          fs.symlinkSync(target, container);
          return { label: "f", count: 1 };
        },
        { name: "git-status" },
      );
      expect(createReadingStore(runtime, new Date()).open(definition).current(INPUT)).toBeNull();
      expect(spawns).toHaveLength(1);
      container = createReadingStore(runtime, new Date()).entryPath(definition, INPUT)!;

      expect(
        await createReadingStore(runtime, new Date()).runHandoff(
          definition,
          handoffFrom(spawns[0]!),
        ),
      ).toBe(false);

      expect(fs.statSync(target).mode & 0o777).toBe(LINK_TARGET_MODE);
      expect(fs.readdirSync(target).filter((name) => !name.endsWith(".claim"))).toEqual([]);
      expect(fs.lstatSync(container).isSymbolicLink()).toBe(true);
    }),
  );

  test(
    "a cache root that is itself a link is read and written through",
    withBase(async (base) => {
      const root = path.join(base, "cache");
      const elsewhere = path.join(base, "elsewhere");
      fs.mkdirSync(elsewhere);
      fs.symlinkSync(elsewhere, root);
      const { runtime, spawns } = realCache(root);
      const fenced = fencedDefinition(() => ({ label: "f", count: 1 }), { name: "git-status" });
      const cursor = toyDefinition({ name: "transcript-scan" });

      createReadingStore(runtime, new Date()).open(cursor).publish(INPUT, { label: "c", count: 2 });
      expect(createReadingStore(runtime, new Date()).open(fenced).current(INPUT)).toBeNull();
      expect(spawns).toHaveLength(1);
      expect(
        await createReadingStore(runtime, new Date()).runHandoff(fenced, handoffFrom(spawns[0]!)),
      ).toBe(true);

      const later = createReadingStore(runtime, new Date());
      expect(later.open(fenced).current(INPUT)).toEqual({ label: "f", count: 1 });
      expect(later.open(cursor).read(INPUT)).toMatchObject({
        state: "fresh",
        value: { label: "c", count: 2 },
      });
      for (const name of ["git-status", "transcript-scan"]) {
        const directory = path.join(elsewhere, name);
        expect(fs.lstatSync(directory).isDirectory()).toBe(true);
        expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
        expect(fs.readdirSync(directory).length).toBeGreaterThan(0);
      }
      expect(fs.lstatSync(root).isSymbolicLink()).toBe(true);
    }),
  );

  test(
    "a fenced reading directory left at 0o755 is still repaired to 0o700 by a refresh",
    withBase((base) => {
      const root = path.join(base, "cache");
      const directory = path.join(root, "git-status");
      fs.mkdirSync(directory, { recursive: true });
      fs.chmodSync(directory, 0o755);
      const { runtime, spawns } = realCache(root);
      const definition = fencedDefinition(() => ({ label: "f", count: 1 }), {
        name: "git-status",
      });

      expect(createReadingStore(runtime, new Date()).open(definition).current(INPUT)).toBeNull();

      expect(spawns).toHaveLength(1);
      expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
    }),
  );
});
