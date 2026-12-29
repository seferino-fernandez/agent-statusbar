/**
 * `perf-compare.sh --bun-ref`: one commit compiled by two Buns.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { CLAUDE_COLUMNS } from "../../scripts/perf/performance-comparison";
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
  runPerfCompare,
  writeExecutable,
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

test("--bun-ref with a commit other than HEAD builds both sides from detached worktrees of it", () => {
  const harness = createHarness();
  const result = bunAxis(harness, [harness.ref]);
  const record = readRecord(harness);
  const renders = compiled(harness).filter((build) => build.entry === "src/main.ts");
  const renderBuilds = bunEvents(harness).filter((event) =>
    event.args.startsWith("build src/main.ts"),
  );

  expect(result.status, result.stderr).toBe(0);
  expect(renders.map((build) => [build.bun, build.head])).toEqual([
    ["ref", harness.ref],
    ["harness", harness.ref],
  ]);
  expect(renderBuilds.every((event) => event.cwd !== realRepo(harness))).toBe(true);
  expect(record.ref.commit).toBe(harness.ref);
  expect(record.tip.commit).toBe(harness.ref);
}, 30_000);

test("--bun-ref that is not an executable reporting a Bun version exits nonzero before any build", () => {
  const harness = createHarness();
  const notExecutable = path.join(path.dirname(harness.refBun), "not-executable");
  fs.writeFileSync(notExecutable, "#!/bin/sh\necho 1.4.2\n", { mode: 0o644 });
  const notBun = path.join(path.dirname(harness.refBun), "not-bun");
  writeExecutable(notBun, "#!/bin/sh\necho hello\n");
  for (const candidate of [notExecutable, notBun, path.dirname(harness.refBun), "/no/such/bun"]) {
    const result = runPerfCompare(harness, [`--bun-ref=${candidate}`, "--repeat=3"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      `--bun-ref=${candidate} is not an executable that reports a Bun version; refusing before build or timing.`,
    );
  }
  expect(events(harness)).toEqual([]);
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});

test("--bun-ref composes with --provider, --config, --repeat and --diagnostic as the commit axis does", () => {
  const harness = createHarness({ dirtyTip: true });
  const acceptance = bunAxis(harness, ["--provider=claude"]);
  expect(acceptance.status).toBe(2);
  expect(acceptance.stderr).toContain("Tip worktree is dirty");
  const tooFew = runPerfCompare(harness, [`--bun-ref=${harness.refBun}`, "--repeat=2"]);
  expect(tooFew.status).toBe(2);
  expect(tooFew.stderr).toContain("Acceptance comparisons require --repeat=3 or greater");

  const result = runPerfCompare(harness, [
    `--bun-ref=${harness.refBun}`,
    "--diagnostic",
    "--provider=claude",
    "--config=authored",
    "--repeat=2",
  ]);
  const record = readRecord(harness);
  expect(result.status, result.stderr).toBe(0);
  expect(record.classification).toBe("diagnostic-only");
  expect(record.protocol.axis).toBe("bun");
  expect(record.protocol.provider).toBe("claude");
  expect(record.protocol.columns).toBe(CLAUDE_COLUMNS);
  expect(record.protocol.config).toBe("authored");
  expect(record.protocol.repeatCount).toBe(2);
  expect(record.scenarios.cold.instructions!.blockDeltaPercents).toHaveLength(6);
}, 30_000);

// The seed and warm checks are the same requireEqualOutput the commit axis runs ("<phase> output
// mismatch is non-comparable" in `perfCompareSettlement.test.ts`); this pins that the Bun axis runs the invariants at all.
test("a Bun-axis cold output mismatch between the two Buns records nothing", () => {
  // One commit, so only the Bun that compiled it differs: the ref Bun's render says otherwise.
  const harness = createHarness({ renderByBun: { ref: { cold: "different cold\n" } } });
  const result = bunAxis(harness);

  expect(result.status).toBe(1);
  expect(result.stderr).toContain("cold output mismatch");
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
  expect(events(harness).some((event) => event.tool === "hyperfine")).toBe(false);
});

test("the Bun axis refuses a build script its floor cannot reuse, before any build", () => {
  const harness = createHarness({
    buildScript: "bun build src/main.ts --compile --outfile=out/hud",
  });
  const result = bunAxis(harness);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("never names dist/agent-statusbar");
  expect(events(harness)).toEqual([]);
});
