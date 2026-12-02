import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BunRuntimeAdapter, withRuntime } from "../../src/platform/platformRuntime";
import type { FileStat, PlatformRuntime } from "../../src/platform/platformRuntime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import {
  INPUT,
  OWNER_TTL_MS,
  ROOT,
  START_MS,
  fencedDefinition,
  handoffOf,
  listGhost,
  refreshes,
  renderOf,
  seedFencedReading,
  storeAt,
  toyDefinition,
  toyRuntime,
} from "../helpers/readings";
import { acquireClaim } from "../../src/readings/claims";
import { READINGS } from "../../src/readings/registry";
import type { ReadingStore } from "../../src/readings/registry";
import { createReadingStore } from "../../src/readings/store";

describe("ReadingStore inspect", () => {
  test("counts entries per reading and reports the override", () => {
    const runtime = toyRuntime();
    const store = storeAt(runtime);
    const definition = toyDefinition({ name: "git-status" });
    store.open(definition).publish({ id: "alpha" }, { label: "a", count: 1 });
    store.open(definition).publish({ id: "beta" }, { label: "b", count: 2 });
    store.open(toyDefinition({ name: "command" })).publish(INPUT, { label: "c", count: 3 });

    const inspected = storeAt(runtime, START_MS + 250).inspect();
    expect(inspected.root).toBe(ROOT);
    expect(inspected.overridden).toBe(true);
    expect(inspected.readings.map((reading) => reading.name)).toEqual(["command", "git-status"]);
    const gitStatus = inspected.readings.find((reading) => reading.name === "git-status")!;
    expect(gitStatus.entries).toBe(2);
    expect(gitStatus.insecure).toBe(0);
    expect(gitStatus.stale).toBe(0);
    expect(inspected.orphans).toEqual([]);
  });

  test("counts fenced claim state as entries and reports a default root as not overridden", async () => {
    const runtime = toyRuntime({ XDG_CACHE_HOME: "/xdg" });
    const store = createReadingStore(runtime, new Date(START_MS));
    await seedFencedReading(
      runtime,
      store,
      fencedDefinition(() => ({ label: "f", count: 1 }), { name: "git-status" }),
      INPUT,
      { label: "f", count: 1 },
    );

    const inspected = store.inspect();
    expect(inspected.root).toBe("/xdg/agent-statusbar");
    expect(inspected.overridden).toBe(false);
    // One immutable claim plus one published result; the owner was released.
    expect(inspected.readings).toEqual([
      {
        name: "git-status",
        entries: 2,
        insecure: 0,
        stale: 0,
      },
    ]);
  });

  test("reports files and directories wider than the store's own modes as insecure", () => {
    const runtime = toyRuntime();
    storeAt(runtime)
      .open(toyDefinition({ name: "command" }))
      .publish(INPUT, { label: "a", count: 1 });
    runtime.writeFileSync(path.join(ROOT, "command", "stray.json"), "{}", { mode: 0o644 });
    runtime.mkdirSync(path.join(ROOT, "command", "stray-dir"), { recursive: true, mode: 0o755 });
    runtime.writeFileSync(path.join(ROOT, "command", "unknown.json"), "{}");

    const command = storeAt(runtime).inspect().readings[0]!;
    expect(command.name).toBe("command");
    expect(command.entries).toBe(3);
    // A runtime that cannot report a mode contributes nothing rather than a false alarm.
    expect(command.insecure).toBe(2);
  });

  test("names a file at a declared reading's name as an orphan, not a reading", () => {
    const runtime = toyRuntime();
    storeAt(runtime)
      .open(toyDefinition({ name: "command" }))
      .publish(INPUT, { label: "c", count: 1 });
    // While a file holds the name, `git-status`'s directory can never be created, so the reading
    // is never stored again; `doctor` can only report and remove it if `inspect` names it.
    runtime.writeFileSync(path.join(ROOT, "git-status"), "", { mode: 0o600 });

    const inspected = storeAt(runtime).inspect();
    expect(inspected.orphans).toEqual([{ name: "git-status", directory: false }]);
    expect(inspected.readings.map((reading) => reading.name)).toEqual(["command"]);
    expect(inspected.symlinks).toEqual([]);
  });

  test("a link at a declared reading's name is still named as a link, never as an orphan", () => {
    const runtime = toyRuntime();
    runtime.mkdirSync("/victim", { recursive: true, mode: 0o700 });
    runtime.symlinkSync("/victim", path.join(ROOT, "git-status"));

    const inspected = storeAt(runtime).inspect();
    expect(inspected.symlinks).toEqual(["git-status"]);
    expect(inspected.orphans).toEqual([]);
    expect(inspected.readings).toEqual([]);
  });

  test.each(["the root", "a reading directory", "a container"] as const)(
    "a name listed in %s but gone before it is stat'd is skipped, and everything else is counted as before",
    async (level) => {
      const runtime = toyRuntime();
      const store = storeAt(runtime);
      store.open(toyDefinition({ name: "command" })).publish(INPUT, { label: "c", count: 1 });
      const fenced = fencedDefinition(() => ({ label: "f", count: 1 }), { name: "git-status" });
      await seedFencedReading(runtime, store, fenced, INPUT, { label: "f", count: 1 });
      const before = storeAt(runtime).inspect();
      // One cursor entry; one claim and one published result.
      expect(before.readings.map(({ name, entries }) => [name, entries])).toEqual([
        ["command", 1],
        ["git-status", 2],
      ]);

      const ghosts = {
        "the root": [ROOT, "width.json"],
        "a reading directory": [path.join(ROOT, "command"), `${"b".repeat(64)}.json`],
        "a container": [
          store.entryPath(fenced, INPUT)!,
          "00000000-0000-4000-8000-0000000000ee.tmp",
        ],
      } as const;
      const [directory, ghost] = ghosts[level];
      listGhost(runtime, directory, ghost);

      expect(storeAt(runtime).inspect()).toEqual(before);
    },
  );

  test("an empty root reports no readings", () => {
    const runtime = toyRuntime();
    expect(storeAt(runtime).inspect()).toEqual({
      root: ROOT,
      overridden: true,
      readings: [],
      orphans: [],
      symlinks: [],
    });
  });
});

/**
 * List `directory` with its newest file first or last, whatever order it was written in: a real
 * `readdir` promises neither, so a walk that took the first-listed or the last-listed mtime for
 * the newest would pass against whichever order a fixture happened to produce.
 */
function listByAge(
  runtime: MockPlatformRuntime,
  directory: string,
  newest: "first" | "last",
): void {
  const readdirSync = runtime.readdirSync.bind(runtime);
  runtime.readdirSync = (dirPath: string) => {
    const names = readdirSync(dirPath);
    if (dirPath !== directory) {
      return names;
    }
    const mtimeMs = (name: string) => runtime.lstatSync(path.join(dirPath, name))!.mtimeMs;
    return names.toSorted((a, b) =>
      newest === "first" ? mtimeMs(b) - mtimeMs(a) : mtimeMs(a) - mtimeMs(b),
    );
  };
}

/**
 * The sweep.
 *
 * `pruneSupersededClaims` only drops generations below a settled one *within* one container, so
 * without the sweep a container whose refresh was killed keeps its claim and its owner forever,
 * and every worktree, temp checkout and deleted repository leaves an entry nothing will read
 * again. Each case below names the obligation it pins rather than the
 * mechanism it exercises, because the mechanism is one directory walk and the obligations are the
 * whole design.
 */
describe("ReadingStore sweep", () => {
  const HOUR_MS = 60 * 60 * 1000;
  const DAY_MS = 24 * HOUR_MS;
  const RETENTION_MS = 7 * DAY_MS;
  /** Far enough from the epoch that a seven-day-old mtime is still a positive number. */
  const SWEEP_NOW_MS = Date.UTC(2026, 7, 26, 12, 0, 0);
  /** A shipped reading name: `inspect` reports only directories this build defines. */
  const READING = "git-status";
  const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const HEX = "a".repeat(64);

  function readingDirectory(): string {
    return path.join(ROOT, READING);
  }

  function sweepRuntime(): MockPlatformRuntime {
    const runtime = new MockPlatformRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: ROOT },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.setNow(new Date(SWEEP_NOW_MS));
    runtime.mkdirSync(readingDirectory(), { recursive: true, mode: 0o700 });
    return runtime;
  }

  function sweepStore(runtime: MockPlatformRuntime): ReadingStore {
    runtime.setNow(new Date(SWEEP_NOW_MS));
    return createReadingStore(runtime, new Date(SWEEP_NOW_MS));
  }

  /** Write `filePath` with an mtime `ageMs` in the past, then put the clock back. */
  function writeAged(
    runtime: MockPlatformRuntime,
    filePath: string,
    contents: string,
    ageMs: number,
  ): void {
    runtime.setNow(new Date(SWEEP_NOW_MS - ageMs));
    runtime.writeFileSync(filePath, contents, { mode: 0o600 });
    runtime.setNow(new Date(SWEEP_NOW_MS));
  }

  /** A cursor entry: one `<hash>.json` whose mtime is the last time anything touched that key. */
  function seedCursor(runtime: MockPlatformRuntime, name: string, ageMs: number): string {
    const filePath = path.join(readingDirectory(), `${name}.json`);
    writeAged(runtime, filePath, "{}", ageMs);
    return filePath;
  }

  /**
   * A fenced container in one of the three states the policy distinguishes: settled (a published
   * result), unsettled (a claim and an owner and nothing else, as a killed refresh leaves it), or held
   * (an owner that has touched disk inside the reclaim bound, i.e. a refresh in flight).
   */
  function seedContainer(
    runtime: MockPlatformRuntime,
    name: string,
    ageMs: number,
    state: "settled" | "unsettled" | "held",
  ): string {
    const container = path.join(readingDirectory(), name);
    runtime.setNow(new Date(SWEEP_NOW_MS - ageMs));
    runtime.mkdirSync(container, { recursive: true, mode: 0o700 });
    runtime.setNow(new Date(SWEEP_NOW_MS));
    writeAged(runtime, path.join(container, "1.claim"), `1.${OWNER}.owner`, ageMs);
    writeAged(
      runtime,
      path.join(container, `1.${OWNER}.owner`),
      OWNER,
      state === "held" ? 0 : ageMs,
    );
    if (state === "settled") {
      writeAged(runtime, path.join(container, `1.${OWNER}.result.json`), '{"v":1}', ageMs);
    }
    return container;
  }

  /**
   * An unsettled container that has seen one generation per entry of `ageMsByGeneration`, each
   * generation's claim and owner aged on their own: a refresh that crashed, then one relaunched
   * beside it. The container directory is as old as its oldest generation.
   */
  function seedGenerations(
    runtime: MockPlatformRuntime,
    name: string,
    ageMsByGeneration: ReadonlyArray<number>,
  ): string {
    const container = path.join(readingDirectory(), name);
    runtime.setNow(new Date(SWEEP_NOW_MS - Math.max(...ageMsByGeneration)));
    runtime.mkdirSync(container, { recursive: true, mode: 0o700 });
    runtime.setNow(new Date(SWEEP_NOW_MS));
    ageMsByGeneration.forEach((ageMs, index) => {
      const ownerName = `${index + 1}.${OWNER}.owner`;
      writeAged(runtime, path.join(container, `${index + 1}.claim`), ownerName, ageMs);
      writeAged(runtime, path.join(container, ownerName), OWNER, ageMs);
    });
    return container;
  }

  function entries(runtime: MockPlatformRuntime): Array<string> {
    return runtime.readdirSync(readingDirectory()).sort();
  }

  test("a settled container outlives the unsettled bound and dies at the retention bound", () => {
    const runtime = sweepRuntime();
    seedContainer(runtime, "recent", 61 * 60 * 1000, "settled");
    seedContainer(runtime, "dormant", RETENTION_MS + 1000, "settled");

    const removed = sweepStore(runtime).sweep(READING);

    // Three files: the claim (44 bytes), the released-owner file (36) and the published result (7).
    expect(removed).toEqual({ files: 3, containers: 1, bytes: 87 });
    expect(entries(runtime)).toEqual([".swept", "recent"]);
  });

  test("a container whose owner is live is never reaped, whatever its age", () => {
    // Only the live-owner veto can keep the container here: the sweep ages it as condemned.
    const runtime = vetoOnlyRuntime(READING);
    runtime.mkdirSync(readingDirectory(), { recursive: true, mode: 0o700 });
    // Older than both bounds, but a worker touched its owner file a moment ago: the store must
    // not delete a claim out from under a refresh that is still collecting into it.
    const held = seedContainer(runtime, "held", RETENTION_MS + DAY_MS, "held");

    expect(sweepStore(runtime).sweep(READING)).toEqual({ files: 0, containers: 0, bytes: 0 });
    expect(runtime.statSync(path.join(held, "1.claim"))).not.toBeNull();
  });

  test("one entry that will not unlink does not stop the others being removed", () => {
    const runtime = sweepRuntime();
    const doomed = seedCursor(runtime, "doomed", RETENTION_MS + 1000);
    seedCursor(runtime, "alpha", RETENTION_MS + 1000);
    seedCursor(runtime, "beta", RETENTION_MS + 1000);
    const store = sweepStore(runtime);
    const unlinkSync = runtime.unlinkSync.bind(runtime);
    runtime.unlinkSync = (filePath: string) => {
      if (filePath === doomed) {
        throw new Error("EACCES");
      }
      unlinkSync(filePath);
    };

    const removed = store.sweep(READING);

    expect(removed.files).toBe(2);
    expect(entries(runtime)).toEqual([".swept", "doomed.json"]);
  });

  test.each(["a reading directory", "a container"] as const)(
    "a name listed in %s but gone before it is stat'd is skipped, and the rest is swept as usual",
    (level) => {
      const runtime = sweepRuntime();
      const kept = seedCursor(runtime, "kept", HOUR_MS);
      const dormant = seedCursor(runtime, "dormant", RETENTION_MS + DAY_MS);
      const killed = seedContainer(runtime, "killed", 2 * HOUR_MS, "unsettled");
      if (level === "a reading directory") {
        listGhost(runtime, readingDirectory(), `${HEX}.json`);
      } else {
        listGhost(runtime, killed, `${OWNER}.tmp`);
      }

      const removed = sweepStore(runtime).sweep(READING, { force: true });

      // The dormant cursor, and the killed container's claim and owner.
      expect(removed).toEqual({ files: 3, containers: 1, bytes: expect.any(Number) });
      expect(runtime.statSync(dormant)).toBeNull();
      expect(runtime.statSync(killed)).toBeNull();
      expect(runtime.statSync(kept)).not.toBeNull();
    },
  );

  test.each(["first", "last"] as const)(
    "an unsettled container is as young as its newest file, listed %s: a relaunch past its owner TTL keeps a crashed generation beside it for the hour",
    (newest) => {
      // Past the reading's declared owner TTL, so no live owner vetoes the sweep; only the
      // container's age, taken from its newest file, can keep it.
      const relaunchAgeMs = 30 * 60 * 1000;
      expect(relaunchAgeMs).toBeGreaterThan(READINGS.gitStatus.ownerTtlMs);
      expect(relaunchAgeMs).toBeLessThan(HOUR_MS);
      const runtime = sweepRuntime();
      const container = seedGenerations(runtime, "relaunched", [2 * HOUR_MS, relaunchAgeMs]);
      listByAge(runtime, container, newest);
      const listed = runtime.readdirSync(container);
      expect(listed.at(newest === "first" ? 0 : -1)).toStartWith("2.");
      expect(listed.at(newest === "first" ? -1 : 0)).toStartWith("1.");

      const store = sweepStore(runtime);
      expect(store.inspect().readings).toEqual([
        expect.objectContaining({
          name: READING,
          entries: 4,
          stale: 0,
        }),
      ]);
      expect(store.sweep(READING, { force: true })).toEqual({ files: 0, containers: 0, bytes: 0 });
      expect(runtime.readdirSync(container).toSorted()).toEqual([
        `1.${OWNER}.owner`,
        "1.claim",
        `2.${OWNER}.owner`,
        "2.claim",
      ]);

      // The control: the same container with its relaunch past the hour is reaped whole.
      const lapsedRuntime = sweepRuntime();
      const lapsed = seedGenerations(lapsedRuntime, "relaunched", [2 * HOUR_MS, HOUR_MS + 1000]);
      listByAge(lapsedRuntime, lapsed, newest);
      expect(sweepStore(lapsedRuntime).inspect().readings[0]!.stale).toBe(1);
      expect(sweepStore(lapsedRuntime).sweep(READING, { force: true })).toEqual({
        files: 4,
        containers: 1,
        bytes: expect.any(Number),
      });
    },
  );

  test("an empty container is as old as its own mtime: kept at a minute, reaped just past the unsettled hour", () => {
    const runtime = sweepRuntime();
    runtime.setNow(new Date(SWEEP_NOW_MS - 60 * 1000));
    runtime.mkdirSync(path.join(readingDirectory(), "young"), { recursive: true, mode: 0o700 });
    runtime.setNow(new Date(SWEEP_NOW_MS - HOUR_MS - 1));
    runtime.mkdirSync(path.join(readingDirectory(), "old"), { recursive: true, mode: 0o700 });

    const store = sweepStore(runtime);
    expect(store.inspect().readings[0]!.stale).toBe(1);
    expect(store.sweep(READING, { force: true })).toEqual({ files: 0, containers: 1, bytes: 0 });
    expect(entries(runtime)).toEqual([".swept", "young"]);
  });

  test("a condemned container holding nested directories is removed whole, deepest directory first", () => {
    const runtime = sweepRuntime();
    const container = path.join(readingDirectory(), "nested");
    const sub = path.join(container, "sub");
    const deeper = path.join(sub, "deeper");
    // Two levels below the container: with one, deepest-first and shallowest-first are one order.
    runtime.setNow(new Date(SWEEP_NOW_MS - 2 * HOUR_MS));
    for (const directory of [container, sub, deeper]) {
      runtime.mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    runtime.setNow(new Date(SWEEP_NOW_MS));
    writeAged(runtime, path.join(container, "1.claim"), `1.${OWNER}.owner`, 2 * HOUR_MS);
    writeAged(runtime, path.join(deeper, "x"), "nested", 2 * HOUR_MS);

    const removed = sweepStore(runtime).sweep(READING, { force: true });

    // 44 bytes of claim (`1.` + a 36-character owner + `.owner`) and 6 of `nested`.
    expect(removed).toEqual({ files: 2, containers: 3, bytes: 50 });
    expect(runtime.lstatSync(container)).toBeNull();
  });

  test("an unsettled container exactly UNSETTLED_MS old is kept, and one a millisecond older is reaped", () => {
    const runtime = sweepRuntime();
    seedContainer(runtime, "bound", HOUR_MS, "unsettled");
    const past = seedContainer(runtime, "past", HOUR_MS + 1, "unsettled");

    const removed = sweepStore(runtime).sweep(READING, { force: true });

    expect(removed).toEqual({ files: 2, containers: 1, bytes: 80 });
    expect(runtime.lstatSync(past)).toBeNull();
    expect(entries(runtime)).toEqual([".swept", "bound"]);
  });

  test("a cursor entry exactly RETENTION_MS old and a cursor temp exactly UNSETTLED_MS old are kept, and a millisecond older each is reaped", () => {
    const runtime = sweepRuntime();
    const temp = (uuid: string) => path.join(readingDirectory(), `.${HEX}.${uuid}.tmp`);
    seedCursor(runtime, "bound", RETENTION_MS);
    seedCursor(runtime, "past", RETENTION_MS + 1);
    writeAged(runtime, temp("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"), "{}", HOUR_MS);
    writeAged(runtime, temp("cccccccc-cccc-4ccc-8ccc-cccccccccccc"), "{}", HOUR_MS + 1);

    const removed = sweepStore(runtime).sweep(READING, { force: true });

    expect(removed).toEqual({ files: 2, containers: 0, bytes: 4 });
    expect(entries(runtime)).toEqual([
      `.${HEX}.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.tmp`,
      ".swept",
      "bound.json",
    ]);
  });

  test("only a dot-named .tmp is a cursor temp on the hour clock: a .keep and an undotted <uuid>.tmp wait for retention", () => {
    const runtime = sweepRuntime();
    const keep = path.join(readingDirectory(), ".keep");
    const undotted = path.join(readingDirectory(), `${OWNER}.tmp`);
    const cursorTemp = path.join(readingDirectory(), `.${HEX}.${OWNER}.tmp`);
    for (const filePath of [keep, undotted, cursorTemp]) {
      writeAged(runtime, filePath, "{}", 2 * HOUR_MS);
    }

    const removed = sweepStore(runtime).sweep(READING, { force: true });

    expect(removed).toEqual({ files: 1, containers: 0, bytes: 2 });
    expect(runtime.lstatSync(cursorTemp)).toBeNull();
    expect(entries(runtime)).toEqual([".keep", ".swept", `${OWNER}.tmp`]);
  });

  test("the hourly marker throttles the next sweep, force overrides it, and it is 0600", () => {
    const runtime = sweepRuntime();
    seedCursor(runtime, "first", RETENTION_MS + 1000);
    expect(sweepStore(runtime).sweep(READING).files).toBe(1);

    const markerPath = path.join(readingDirectory(), ".swept");
    expect(runtime.statSync(markerPath)?.mode).toBe(0o600);
    expect(runtime.statSync(markerPath)?.size).toBe(0);

    seedCursor(runtime, "second", RETENTION_MS + 1000);
    // A second child publishes minutes later. The directory was walked; walking it again is waste.
    const laterMs = SWEEP_NOW_MS + 59 * 60 * 1000;
    runtime.setNow(new Date(laterMs));
    const throttled = createReadingStore(runtime, new Date(laterMs));
    expect(throttled.sweep(READING)).toEqual({ files: 0, containers: 0, bytes: 0 });
    expect(runtime.statSync(path.join(readingDirectory(), "second.json"))).not.toBeNull();

    // `doctor --fix` is a person asking, not a child; the marker does not apply to it.
    expect(throttled.sweep(READING, { force: true }).files).toBe(1);
    expect(runtime.statSync(path.join(readingDirectory(), "second.json"))).toBeNull();
  });

  test("a sweep reaps a cursor and a settled container a day ahead, not a live owner 1 s ahead", () => {
    const runtime = sweepRuntime();
    // Written before the clock stepped back a day, so every mtime is in the future.
    seedCursor(runtime, "future", -DAY_MS);
    seedContainer(runtime, "future-settled", -DAY_MS, "settled");
    // Dormant for longer than either bound, but its owner was touched a second "from now":
    // inside the forward bound, so it is a refresh in flight and the veto holds.
    const held = seedContainer(runtime, "held", RETENTION_MS + DAY_MS, "held");
    writeAged(runtime, path.join(held, `1.${OWNER}.owner`), OWNER, -1000);

    const removed = sweepStore(runtime).sweep(READING);

    expect(removed).toEqual({ files: 4, containers: 1, bytes: expect.any(Number) });
    expect(entries(runtime)).toEqual([".swept", "held"]);
    expect(runtime.statSync(path.join(held, "1.claim"))).not.toBeNull();
  });

  test("a .swept marker exactly SWEEP_INTERVAL_MS old no longer throttles, and one a millisecond younger does", () => {
    const markerPath = path.join(readingDirectory(), ".swept");

    const lapsed = sweepRuntime();
    writeAged(lapsed, markerPath, "", HOUR_MS);
    seedCursor(lapsed, "dormant", RETENTION_MS + 1000);
    expect(sweepStore(lapsed).sweep(READING)).toEqual({ files: 1, containers: 0, bytes: 2 });

    const throttling = sweepRuntime();
    writeAged(throttling, markerPath, "", HOUR_MS - 1);
    const dormant = seedCursor(throttling, "dormant", RETENTION_MS + 1000);
    expect(sweepStore(throttling).sweep(READING)).toEqual({ files: 0, containers: 0, bytes: 0 });
    expect(throttling.lstatSync(dormant)).not.toBeNull();
  });

  test("a .swept marker a day ahead does not throttle a sweep, and one 1 s ahead does", () => {
    const markerPath = path.join(readingDirectory(), ".swept");

    const stepped = sweepRuntime();
    writeAged(stepped, markerPath, "", -DAY_MS);
    seedCursor(stepped, "dormant", RETENTION_MS + 1000);
    expect(sweepStore(stepped).sweep(READING).files).toBe(1);

    const concurrent = sweepRuntime();
    writeAged(concurrent, markerPath, "", -1000);
    seedCursor(concurrent, "dormant", RETENTION_MS + 1000);
    expect(sweepStore(concurrent).sweep(READING)).toEqual({ files: 0, containers: 0, bytes: 0 });
    expect(concurrent.statSync(path.join(readingDirectory(), "dormant.json"))).not.toBeNull();
  });

  test("a handoff that publishes reaps a stale sibling in the same reading directory", async () => {
    const runtime = sweepRuntime();
    const stale = seedContainer(runtime, "stale", RETENTION_MS + DAY_MS, "settled");
    const definition = fencedDefinition(() => ({ label: "fresh", count: 1 }), { name: READING });
    const store = sweepStore(runtime);

    expect(refreshes(runtime, store, definition)).toBe(true);
    const handoff = handoffOf(runtime);
    expect(await store.runHandoff(definition, handoff)).toBe(true);

    // The detached child is where the sweep runs: the parent render is already gone.
    expect(runtime.statSync(stale)).toBeNull();
    expect(renderOf(runtime, store, definition)).toEqual({
      value: { label: "fresh", count: 1 },
      refreshed: false,
    });
  });

  test("a handoff whose result rename fails reports false, leaves no temp, and sweeps nothing", async () => {
    const runtime = sweepRuntime();
    const stale = seedContainer(runtime, "stale", RETENTION_MS + DAY_MS, "settled");
    const definition = fencedDefinition(() => ({ label: "fresh", count: 1 }), { name: READING });
    const store = sweepStore(runtime);
    expect(refreshes(runtime, store, definition)).toBe(true);
    const handoff = handoffOf(runtime);
    const renameSync = runtime.renameSync.bind(runtime);
    runtime.renameSync = (oldPath: string, newPath: string) => {
      if (newPath.endsWith(".result.json")) {
        throw new Error("EIO");
      }
      renameSync(oldPath, newPath);
    };

    expect(await store.runHandoff(definition, handoff)).toBe(false);

    const containers = entries(runtime).filter((name) => /^[0-9a-f]{64}$/.test(name));
    expect(containers).toHaveLength(1);
    const container = path.join(readingDirectory(), containers[0]!);
    expect(runtime.readdirSync(container).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    // Nothing was published, so the unattended sweep never ran.
    expect(runtime.lstatSync(stale)).not.toBeNull();
    expect(runtime.lstatSync(path.join(readingDirectory(), ".swept"))).toBeNull();
  });

  test("a slow handoff preserves concurrent writes and sweeps by its post-collect clock", async () => {
    const runtime = sweepRuntime();
    // These cross their retention bounds during collection, rather than before it starts.
    const staleCursor = seedCursor(runtime, "stale", RETENTION_MS - 5000);
    const staleContainer = seedContainer(runtime, "stale", RETENTION_MS - 5000, "settled");
    const staleTemp = path.join(readingDirectory(), ".stale.tmp");
    writeAged(runtime, staleTemp, "{}", HOUR_MS - 5000);
    const held = seedContainer(runtime, "held", RETENTION_MS + DAY_MS, "unsettled");
    const freshCursor = path.join(ROOT, "transcript-scan", "fresh.json");
    const freshTemp = path.join(readingDirectory(), ".fresh.tmp");
    const freshContainer = path.join(readingDirectory(), "fresh");
    let liveOwner = "";
    let source = "before";
    const definition = fencedDefinition(
      () => {
        runtime.setNow(new Date(SWEEP_NOW_MS + 6000));
        runtime.writeFileSync(freshCursor, "{}", { mode: 0o600 });
        runtime.writeFileSync(freshTemp, "{}", { mode: 0o600 });
        runtime.writeFileSync(path.join(freshContainer, `1.${OWNER}.result.json`), "{}", {
          mode: 0o600,
        });
        const claim = acquireClaim(held, runtime, {
          nowMs: SWEEP_NOW_MS + 6000,
          ownerTtlMs: OWNER_TTL_MS,
        });
        expect(claim).not.toBeNull();
        liveOwner = claim!.ownerPath;
        source = "after";
        runtime.setNow(new Date(SWEEP_NOW_MS + 10_000));
        return { label: "fresh", count: 1 };
      },
      { name: READING, freshness: { ttlMs: 500, fingerprint: () => source } },
    );
    const store = sweepStore(runtime);
    expect(refreshes(runtime, store, definition)).toBe(true);
    const handoff = handoffOf(runtime);

    expect(await store.runHandoff(definition, handoff)).toBe(true);

    for (const kept of [freshCursor, freshTemp, freshContainer, held, liveOwner]) {
      expect(runtime.statSync(kept)).not.toBeNull();
    }
    for (const stale of [staleCursor, staleContainer, staleTemp]) {
      expect(runtime.statSync(stale)).toBeNull();
    }
    const published = path.join(
      store.entryPath(definition, INPUT)!,
      `${handoff.generation}.${handoff.owner}.result.json`,
    );
    expect(JSON.parse(runtime.readFileSync(published))).toMatchObject({
      at: SWEEP_NOW_MS,
      fp: "before",
    });
  });

  test("a sweep marker written during a slow collect still throttles that directory", async () => {
    const runtime = sweepRuntime();
    const dormant = seedCursor(runtime, "dormant", RETENTION_MS + DAY_MS);
    const marker = path.join(readingDirectory(), ".swept");
    const definition = fencedDefinition(
      () => {
        runtime.setNow(new Date(SWEEP_NOW_MS + 6000));
        runtime.writeFileSync(marker, "", { mode: 0o600 });
        runtime.setNow(new Date(SWEEP_NOW_MS + 10_000));
        return { label: "fresh", count: 1 };
      },
      { name: READING },
    );
    const store = sweepStore(runtime);
    expect(refreshes(runtime, store, definition)).toBe(true);

    expect(await store.runHandoff(definition, handoffOf(runtime))).toBe(true);

    expect(runtime.statSync(dormant)).not.toBeNull();
    expect(runtime.statSync(marker)?.mtimeMs).toBe(SWEEP_NOW_MS + 6000);
  });

  test("publication prunes owners and temps by the post-collect clock", async () => {
    const runtime = sweepRuntime();
    const freshOwner = `99.${OWNER}.owner`;
    const freshTemp = `${OWNER}.tmp`;
    const staleOwner = `98.${OWNER}.owner`;
    const staleTemp = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.tmp";
    const definition = fencedDefinition(
      () => {
        runtime.setNow(new Date(SWEEP_NOW_MS + 6000));
        runtime.writeFileSync(path.join(container, freshOwner), OWNER, { mode: 0o600 });
        runtime.writeFileSync(path.join(container, freshTemp), "{}", { mode: 0o600 });
        runtime.setNow(new Date(SWEEP_NOW_MS + 10_000));
        return { label: "fresh", count: 1 };
      },
      { name: READING, ownerTtlMs: OWNER_TTL_MS },
    );
    const store = sweepStore(runtime);
    expect(refreshes(runtime, store, definition)).toBe(true);
    const container = store.entryPath(definition, INPUT)!;
    writeAged(runtime, path.join(container, staleOwner), OWNER, OWNER_TTL_MS - 5000);
    writeAged(runtime, path.join(container, staleTemp), "{}", OWNER_TTL_MS - 5000);

    expect(await store.runHandoff(definition, handoffOf(runtime))).toBe(true);

    expect(runtime.statSync(path.join(container, freshOwner))).not.toBeNull();
    expect(runtime.statSync(path.join(container, freshTemp))).not.toBeNull();
    expect(runtime.statSync(path.join(container, staleOwner))).toBeNull();
    expect(runtime.statSync(path.join(container, staleTemp))).toBeNull();
  });

  test("a publishing child reaps every known reading, not only the one it refreshed", async () => {
    const runtime = sweepRuntime();
    // Cursors never reach `runHandoff` (they publish straight to their files), so a child that
    // swept only its own directory would leave this one to grow for the life of the cache.
    const cursor = "transcript-scan";
    const dormant = path.join(ROOT, cursor, "dormant.json");
    runtime.setNow(new Date(SWEEP_NOW_MS - RETENTION_MS - DAY_MS));
    runtime.mkdirSync(path.join(ROOT, cursor), { recursive: true, mode: 0o700 });
    runtime.writeFileSync(dormant, "{}", { mode: 0o600 });
    runtime.setNow(new Date(SWEEP_NOW_MS));
    const definition = fencedDefinition(() => ({ label: "fresh", count: 1 }), { name: READING });
    const store = sweepStore(runtime);

    expect(refreshes(runtime, store, definition)).toBe(true);
    expect(await store.runHandoff(definition, handoffOf(runtime))).toBe(true);

    expect(runtime.statSync(dormant)).toBeNull();
    // Each directory carries its own marker, so the hourly throttle is per reading.
    expect(runtime.statSync(path.join(ROOT, cursor, ".swept"))).not.toBeNull();
  });

  test("the render path never sweeps: a fresh answer and a refresh leave every stale entry", async () => {
    const runtime = sweepRuntime();
    const definition = fencedDefinition(() => ({ label: "live", count: 1 }), { name: READING });

    // Seeding goes through the production handoff, which sweeps after it publishes. It runs before
    // the stale entries exist, and its marker is cleared, so the assertions below are about the
    // render path alone.
    await seedFencedReading(runtime, sweepStore(runtime), definition, INPUT, {
      label: "live",
      count: 1,
    });
    runtime.unlinkSync(path.join(readingDirectory(), ".swept"));

    const staleCursor = seedCursor(runtime, "cursor", RETENTION_MS + DAY_MS);
    const staleContainer = seedContainer(runtime, "container", RETENTION_MS + DAY_MS, "settled");
    const unsettled = seedContainer(runtime, "unsettled", DAY_MS, "unsettled");

    const render = sweepStore(runtime);
    // Both have to be shown to have happened: the registry's fail-soft collection and the store's
    // own catches swallow throws, so "no exception" would prove nothing about whether anything ran. The
    // second input is a miss, so it is the render's refresh path that runs.
    expect(renderOf(runtime, render, definition)).toEqual({
      value: { label: "live", count: 1 },
      refreshed: false,
    });
    expect(renderOf(runtime, render, definition, { id: "cold" })).toEqual({
      value: null,
      refreshed: true,
    });
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);

    expect(runtime.statSync(staleCursor)).not.toBeNull();
    expect(runtime.statSync(path.join(staleContainer, `1.${OWNER}.result.json`))).not.toBeNull();
    expect(runtime.statSync(path.join(unsettled, "1.claim"))).not.toBeNull();
    expect(entries(runtime)).not.toContain(".swept");
  });

  test("inspect reports what the sweep would remove, and names root entries that are not readings", () => {
    const runtime = sweepRuntime();
    seedCursor(runtime, "fresh", HOUR_MS);
    seedCursor(runtime, "dormant", RETENTION_MS + DAY_MS);
    seedContainer(runtime, "killed", 2 * HOUR_MS, "unsettled");
    // Leftovers of older builds' caches: root entries this build does not declare.
    runtime.mkdirSync(path.join(ROOT, "transcript"), { recursive: true, mode: 0o700 });
    runtime.writeFileSync(path.join(ROOT, "transcript", "old.json"), "{}", { mode: 0o600 });
    runtime.writeFileSync(path.join(ROOT, "width.json"), "{}", { mode: 0o600 });

    const inspected = sweepStore(runtime).inspect();

    const reading = inspected.readings.find((entry) => entry.name === READING)!;
    expect(reading.stale).toBe(2);
    // The `.swept` marker is store bookkeeping, not a cached entry, so it is not counted; nothing
    // has swept here yet, and the two cursors plus the container's two files are what is left.
    expect(reading.entries).toBe(4);
    expect(inspected.orphans).toEqual([
      { name: "transcript", directory: true },
      { name: "width.json", directory: false },
    ]);
  });

  test("the sweep marker is not counted as a cached entry by inspect", () => {
    const runtime = sweepRuntime();
    seedCursor(runtime, "kept", HOUR_MS);
    const store = sweepStore(runtime);
    expect(store.inspect().readings[0]!.entries).toBe(1);

    store.sweep(READING);

    expect(runtime.statSync(path.join(readingDirectory(), ".swept"))).not.toBeNull();
    expect(sweepStore(runtime).inspect().readings[0]!.entries).toBe(1);
  });

  /**
   * A runtime on which only the live-owner veto can keep a held container.
   *
   * Where `stat` and `lstat` agree, the veto is never observable on its own: an owner touched
   * inside any declared owner TTL is also inside `UNSETTLED_MS`, so the container-age bound keeps
   * its container anyway (see `staleEntries`). Here `lstat`, which the sweep ages a container by,
   * reports every owner under `agedReading` two hours old, while `stat`, which the veto reads,
   * still reports its real age, so the container is condemned unless its owner counts as live.
   */
  function vetoOnlyRuntime(agedReading: string): MockPlatformRuntime {
    class AgedOwnerRuntime extends MockPlatformRuntime {
      override lstatSync(filePath: string): FileStat | null {
        const stat = super.lstatSync(filePath);
        const aged =
          filePath.startsWith(path.join(ROOT, agedReading, "/")) && filePath.endsWith(".owner");
        return stat && aged ? { ...stat, mtimeMs: SWEEP_NOW_MS - 2 * HOUR_MS } : stat;
      }
    }
    const runtime = new AgedOwnerRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: ROOT },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.setNow(new Date(SWEEP_NOW_MS));
    return runtime;
  }

  /** An unsettled container in `reading` two hours old, whose owner was touched `ownerAgeMs` ago. */
  function heldContainer(
    runtime: MockPlatformRuntime,
    reading: string,
    ownerAgeMs: number,
  ): string {
    const container = path.join(ROOT, reading, HEX);
    runtime.setNow(new Date(SWEEP_NOW_MS - 2 * HOUR_MS));
    // The mock records only the directories it is asked for, and the sweep lstats this one.
    runtime.mkdirSync(path.join(ROOT, reading), { recursive: true, mode: 0o700 });
    runtime.mkdirSync(container, { recursive: true, mode: 0o700 });
    runtime.setNow(new Date(SWEEP_NOW_MS));
    writeAged(runtime, path.join(container, "1.claim"), `1.${OWNER}.owner`, 2 * HOUR_MS);
    writeAged(runtime, path.join(container, `1.${OWNER}.owner`), OWNER, ownerAgeMs);
    return container;
  }

  test("sweep, given only a name, holds a container for that reading's declared owner TTL", () => {
    // 45 s: past the 30 s default, inside the command reading's declared 60 s.
    const ownerAgeMs = 45_000;
    expect(READINGS.command.ownerTtlMs).toBeGreaterThan(ownerAgeMs);
    expect(READINGS.gitStatus.ownerTtlMs).toBeLessThan(ownerAgeMs);
    const runtime = vetoOnlyRuntime(READINGS.command.name);
    const held = heldContainer(runtime, READINGS.command.name, ownerAgeMs);

    const store = sweepStore(runtime);
    // `inspect` asks the same predicate, so `doctor` counts what `--fix` would remove.
    expect(store.inspect().readings).toEqual([
      expect.objectContaining({ name: "command", stale: 0 }),
    ]);
    expect(store.sweep(READINGS.command.name, { force: true })).toEqual({
      files: 0,
      containers: 0,
      bytes: 0,
    });
    expect(runtime.statSync(path.join(held, "1.claim"))).not.toBeNull();

    // The control: the same owner past the declared TTL no longer vetoes, and the age bound reaps.
    const lapsed = vetoOnlyRuntime(READINGS.command.name);
    heldContainer(lapsed, READINGS.command.name, READINGS.command.ownerTtlMs + 1);
    expect(sweepStore(lapsed).inspect().readings[0]!.stale).toBe(1);
    expect(sweepStore(lapsed).sweep(READINGS.command.name, { force: true }).containers).toBe(1);
  });

  test("a publishing child sweeps each other reading under that reading's declared owner TTL", async () => {
    const runtime = vetoOnlyRuntime(READINGS.command.name);
    const held = heldContainer(runtime, READINGS.command.name, 45_000);
    // A refresh of another reading, whose own owner TTL is the 30 s default.
    const definition = fencedDefinition(() => ({ label: "fresh", count: 1 }), { name: READING });
    const store = sweepStore(runtime);

    expect(refreshes(runtime, store, definition)).toBe(true);
    expect(await store.runHandoff(definition, handoffOf(runtime))).toBe(true);

    // The command directory was swept (its marker says so), and its held container survived.
    expect(runtime.statSync(path.join(ROOT, READINGS.command.name, ".swept"))).not.toBeNull();
    expect(runtime.statSync(path.join(held, "1.claim"))).not.toBeNull();
  });

  test("a name this build does not declare is not a reading directory, so nothing is swept there", () => {
    const runtime = sweepRuntime();
    const foreign = path.join(ROOT, "not-a-reading");
    runtime.setNow(new Date(SWEEP_NOW_MS - RETENTION_MS - DAY_MS));
    runtime.mkdirSync(foreign, { recursive: true, mode: 0o700 });
    runtime.writeFileSync(path.join(foreign, "dormant.json"), "{}", { mode: 0o600 });
    runtime.setNow(new Date(SWEEP_NOW_MS));

    expect(sweepStore(runtime).sweep("not-a-reading", { force: true })).toEqual({
      files: 0,
      containers: 0,
      bytes: 0,
    });
    expect(runtime.readdirSync(foreign)).toEqual(["dormant.json"]);
  });

  test("an inert store sweeps nothing rather than guessing at a root", () => {
    class HomelessRuntime extends MockPlatformRuntime {
      override homedir(): string {
        return "";
      }
    }
    const store = createReadingStore(new HomelessRuntime(), new Date(SWEEP_NOW_MS));
    expect(store.sweep(READING)).toEqual({ files: 0, containers: 0, bytes: 0 });
  });
});

/** A real adapter whose cache root is `root` and nothing else changed. */
function rooted(root: string): PlatformRuntime {
  const base = new BunRuntimeAdapter();
  return withRuntime(base, {
    env: (name) => (name === "AGENT_STATUSBAR_CACHE_DIR" ? root : base.env(name)),
  });
}

/** Backdate a path so the policy sees it as dormant. */
function age(target: string, ageMs: number): void {
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(target, when, when);
}

/**
 * The sweep against a real filesystem, to pin the adapter semantics beneath the mock.
 *
 * `MockPlatformRuntime` follows a recorded final directory link, but not links in intermediate
 * path components, so recursive child paths are proved against the host filesystem here.
 */
describe("ReadingStore sweep on a real filesystem", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const RETENTION_MS = 7 * DAY_MS;
  const HEX = "a".repeat(64);

  async function withTemp(
    body: (root: string, victim: string) => void | Promise<void>,
  ): Promise<void> {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-sweep-links-"));
    try {
      const root = path.join(temporary, "cache");
      const victim = path.join(temporary, "victim");
      fs.mkdirSync(path.join(root, "git-status"), { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.join(victim, "sub"), { recursive: true });
      fs.writeFileSync(path.join(victim, "important.txt"), "do not delete");
      fs.writeFileSync(path.join(victim, "sub", "nested.txt"), "nor this");
      // The victim is backdated too. Without this the age check alone would spare it and the case
      // would pass against a link-following sweep, pinning nothing.
      for (const target of [
        path.join(victim, "sub", "nested.txt"),
        path.join(victim, "sub"),
        path.join(victim, "important.txt"),
        victim,
      ]) {
        age(target, RETENTION_MS + 30 * DAY_MS);
      }
      await body(root, victim);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }

  test("a symlinked entry and a symlinked container are never swept, and their targets survive", async () => {
    await withTemp((root, victim) => {
      const reading = path.join(root, "git-status");
      // Both link shapes an attacker or an absent-minded user can leave behind: one named like a
      // fenced container, one named like a cursor entry. Through `statSync` both look ordinary.
      const linkedContainer = path.join(reading, HEX);
      const linkedEntry = path.join(reading, `${HEX.replaceAll("a", "b")}.json`);
      fs.symlinkSync(victim, linkedContainer);
      fs.symlinkSync(path.join(victim, "important.txt"), linkedEntry);
      // A real dormant entry, so a sweep that removes nothing at all cannot pass this test.
      const doomed = path.join(reading, `${HEX.replaceAll("a", "c")}.json`);
      fs.writeFileSync(doomed, "{}", { mode: 0o600 });
      for (const target of [linkedContainer, linkedEntry, doomed]) {
        fs.lutimesSync(
          target,
          new Date(Date.now() - RETENTION_MS - DAY_MS),
          new Date(Date.now() - RETENTION_MS - DAY_MS),
        );
      }

      const removed = createReadingStore(rooted(root), new Date()).sweep("git-status", {
        force: true,
      });

      expect(removed).toEqual({ files: 1, containers: 0, bytes: 2 });
      expect(fs.existsSync(doomed)).toBe(false);
      // The links are still links, and everything they point at is still there.
      expect(fs.lstatSync(linkedContainer).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(linkedEntry).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(victim, "important.txt"), "utf8")).toBe("do not delete");
      expect(fs.readFileSync(path.join(victim, "sub", "nested.txt"), "utf8")).toBe("nor this");
    });
  });

  test("a container holding a symlink is left whole rather than half-emptied", async () => {
    await withTemp((root, victim) => {
      const container = path.join(root, "git-status", HEX);
      const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      fs.mkdirSync(container, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(container, "1.claim"), `1.${owner}.owner`, { mode: 0o600 });
      fs.writeFileSync(path.join(container, `1.${owner}.owner`), owner, { mode: 0o600 });
      fs.symlinkSync(path.join(victim, "important.txt"), path.join(container, "escape"));
      for (const name of fs.readdirSync(container)) {
        const when = new Date(Date.now() - RETENTION_MS - DAY_MS);
        fs.lutimesSync(path.join(container, name), when, when);
      }
      age(container, RETENTION_MS + DAY_MS);

      const removed = createReadingStore(rooted(root), new Date()).sweep("git-status", {
        force: true,
      });

      // Unlinking the two real files and then failing to `rmdir` would report a removal that did
      // not happen; the veto is decided before anything is unlinked.
      expect(removed).toEqual({ files: 0, containers: 0, bytes: 0 });
      expect(fs.existsSync(path.join(container, "1.claim"))).toBe(true);
      expect(fs.readFileSync(path.join(victim, "important.txt"), "utf8")).toBe("do not delete");
    });
  });

  test("(d) a symlinked container temp survives after publish, and its target survives unchanged", async () => {
    await withTemp(async (root, victim) => {
      const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const collected = { label: "test", count: 1 };
      const runtime = rooted(root);
      const definition = fencedDefinition(() => collected, { name: "git-status" });

      const store = createReadingStore(runtime, new Date());
      await seedFencedReading(runtime, store, definition, { id: "alpha" }, collected);

      const entryPath = store.entryPath(definition, { id: "alpha" })!;
      const tempLink = path.join(entryPath, `${OWNER}.tmp`);

      fs.symlinkSync(path.join(victim, "important.txt"), tempLink);

      // Past every age bound, so only the link rule can spare the link and its target.
      fs.lutimesSync(
        tempLink,
        new Date(Date.now() - RETENTION_MS - DAY_MS),
        new Date(Date.now() - RETENTION_MS - DAY_MS),
      );
      fs.utimesSync(
        path.join(victim, "important.txt"),
        new Date(Date.now() - RETENTION_MS - DAY_MS),
        new Date(Date.now() - RETENTION_MS - DAY_MS),
      );

      // Publish again to trigger pruneSupersededClaims
      const store2 = createReadingStore(runtime, new Date());
      await seedFencedReading(runtime, store2, definition, { id: "alpha" }, collected);

      expect(fs.lstatSync(tempLink).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(victim, "important.txt"), "utf8")).toBe("do not delete");
    });
  });

  test("inspect names a symlink instead of counting it as a cached entry", async () => {
    await withTemp((root, victim) => {
      fs.symlinkSync(victim, path.join(root, "oldcache"));
      fs.symlinkSync(victim, path.join(root, "git-status", HEX));
      fs.writeFileSync(path.join(root, "git-status", `${HEX.replaceAll("a", "d")}.json`), "{}", {
        mode: 0o600,
      });

      const inspected = createReadingStore(rooted(root), new Date()).inspect();

      expect(inspected.symlinks).toEqual([path.join("git-status", HEX), "oldcache"].sort());
      // The link is neither an entry of `git-status` nor an orphan offered for deletion.
      expect(inspected.readings).toEqual([
        {
          name: "git-status",
          entries: 1,
          insecure: 0,
          stale: 0,
        },
      ]);
      expect(inspected.orphans).toEqual([]);
    });
  });

  // Root reads through a missing search permission, so there the walk would see everything.
  test.skipIf(process.getuid?.() === 0)(
    "a reading directory that can be listed but not searched is skipped by inspect and a forced sweep, not a crash",
    async () => {
      await withTemp((root) => {
        const reading = path.join(root, "git-status");
        const dormant = path.join(reading, `${HEX}.json`);
        fs.writeFileSync(dormant, "{}", { mode: 0o600 });
        age(dormant, RETENTION_MS + DAY_MS);
        // Read without search: `readdir` names the cursor, and `lstat` cannot reach it.
        fs.chmodSync(reading, 0o600);
        try {
          const store = createReadingStore(rooted(root), new Date());

          expect(store.inspect().readings).toEqual([
            {
              name: "git-status",
              entries: 0,
              insecure: 0,
              stale: 0,
            },
          ]);
          expect(store.sweep("git-status", { force: true })).toEqual({
            files: 0,
            containers: 0,
            bytes: 0,
          });
        } finally {
          // Restored before `withTemp` removes the tree, which it cannot search into otherwise.
          fs.chmodSync(reading, 0o700);
        }
        expect(fs.existsSync(dormant)).toBe(true);
      });
    },
  );
});
