/**
 * `perf-compare.sh --bun-ref`: one commit compiled by two Buns.
 */

import { afterEach, expect, test } from "bun:test";
import path from "node:path";
import {
  HARNESS_BUN_VERSION,
  REF_BUN_VERSION,
  bunAxis,
  bunEvents,
  compiled,
  createHarness,
  defaultBunAxisTimings,
  events,
  git,
  readRecord,
  realRepo,
  removeTemporaryRoots,
} from "../helpers/perfCompare";

afterEach(removeTemporaryRoots);

test("--bun-ref builds HEAD on both sides, ref with the given Bun and tip with the harness Bun", () => {
  const harness = createHarness({
    timings: { ...defaultBunAxisTimings(), floor: { ref: 2, tip: 1.5 } },
  });
  const head = git(harness.repo, "rev-parse", "HEAD");
  const result = bunAxis(harness);
  const record = readRecord(harness);
  const builds = compiled(harness);
  const renders = builds.filter((build) => build.entry === "src/main.ts");
  const floors = builds.filter((build) => build.entry !== "src/main.ts");

  expect(result.status, result.stderr).toBe(0);
  // Both renders compiled the same commit; the tip in the checkout itself.
  expect(renders.map((build) => [build.bun, build.head])).toEqual([
    ["ref", head],
    ["harness", head],
  ]);
  expect(
    bunEvents(harness).find(
      (event) => event.bun === "harness" && event.args.startsWith("build src/main.ts"),
    )?.cwd,
  ).toBe(realRepo(harness));
  expect(bunEvents(harness).filter((event) => event.bun === "path")).toEqual([]);
  // install runs on the harness Bun on both sides.
  expect(
    bunEvents(harness)
      .filter((event) => event.args.startsWith("install"))
      .map((event) => event.bun),
  ).toEqual(["harness", "harness"]);
  expect(record.protocol.axis).toBe("bun");
  expect(record.ref.requested).toBe("HEAD");
  expect(record.ref.commit).toBe(head);
  expect(record.tip.commit).toBe(head);
  expect(record.executables.refBunVersion).toBe(REF_BUN_VERSION);
  expect(record.executables.tipBunVersion).toBe(HARNESS_BUN_VERSION);
  expect(record.environment.bunVersion).toBe(Bun.version);
  expect(record.protocol.buildCommands.ref).toContain(`'${harness.refBun}' build src/main.ts`);
  expect(record.protocol.buildCommands.tip).toContain(
    `'${path.join(harness.fakeBin, "bun")}' build src/main.ts`,
  );

  // The runtime floor: an empty program, compiled by each side's own Bun with that side's flags
  // and codesign step, timed, and recorded beside the verdict it does not enter.
  expect(floors.map((build) => [build.bun, build.content])).toEqual([
    ["ref", "0;"],
    ["harness", "0;"],
  ]);
  expect(floors.every((build) => build.outfile.endsWith("/runtime-floor"))).toBe(true);
  const signed = events(harness)
    .filter((event) => event.tool === "codesign")
    .map((event) => event.args as string);
  expect(signed.filter((args) => args.endsWith("/runtime-floor"))).toHaveLength(2);
  expect(record.runtimeFloor).toEqual({
    ref: { medianMs: 2, medianInstructions: 2_000_000 },
    tip: { medianMs: 1.5, medianInstructions: 1_500_000 },
  });
  expect(record.protocol.floorBuildCommands!.ref).toContain(
    `'${harness.refBun}' build '${floors[0]!.entry}' --compile --minify --outfile='${floors[0]!.outfile}' && codesign`,
  );
  const floorTimed = events(harness).filter(
    (event) => event.tool === "hyperfine" && event.scenario === "floor",
  );
  expect(floorTimed.map((event) => event.side)).toEqual(["ref", "tip"]);
}, 30_000);
