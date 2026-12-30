/**
 * How a warm `perf-compare.sh` run seeds and settles its Git result, and the output checks around it.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  hasPublishedGitResult,
  waitForPublishedGitResult,
} from "../../scripts/perf/performance-comparison";
import {
  createHarness,
  events,
  removeTemporaryRoots,
  runHarness,
  temporaryRoots,
} from "../helpers/perfCompare";

afterEach(removeTemporaryRoots);

test("every warm prepare executes exactly one seed before its warmed render", () => {
  const harness = createHarness();
  expect(runHarness(harness).status).toBe(0);
  const log = events(harness);
  const timedWarmStart = log.findIndex(
    (event) => event.tool === "hyperfine" && event.scenario === "warm",
  );
  const timedWarm = log
    .slice(timedWarmStart)
    .filter((event) => event.tool === "render" && event.phase !== "cold");
  expect(timedWarm).toHaveLength(3 * 6 * 2);
  for (let index = 0; index < timedWarm.length; index += 2) {
    expect(timedWarm[index]?.phase).toBe("seed");
    expect(timedWarm[index + 1]?.phase).toBe("warm");
    expect(timedWarm[index]?.side).toBe(timedWarm[index + 1]?.side);
  }
});

test("an older result removed after it was listed does not stop a newer one from settling", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pruned-settlement-"));
  temporaryRoots.push(root);
  const refresh = path.join(root, "key");
  fs.mkdirSync(refresh);
  // A dangling link is listed but has nothing to stat, as a file removed in between has.
  fs.symlinkSync(
    path.join(root, "gone"),
    path.join(refresh, "1.00000000-0000-4000-8000-000000000001.result.json"),
  );
  fs.writeFileSync(path.join(refresh, "2.claim"), "owner");
  fs.writeFileSync(path.join(refresh, "2.00000000-0000-4000-8000-000000000002.result.json"), "{}");

  expect(hasPublishedGitResult(root)).toBe(true);
});

test("claim/owner-only state, stale generations, directories, and timeout never settle", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "negative-settlement-"));
  temporaryRoots.push(root);
  const refresh = path.join(root, "key");
  fs.mkdirSync(refresh);
  fs.writeFileSync(path.join(refresh, "1.00000000-0000-4000-8000-000000000001.result.json"), "{}");
  fs.writeFileSync(path.join(refresh, "2.claim"), "owner");
  fs.writeFileSync(path.join(refresh, "2.00000000-0000-4000-8000-000000000001.owner"), "owner");
  expect(hasPublishedGitResult(root)).toBe(false);
  let clock = 0;
  expect(
    waitForPublishedGitResult(
      root,
      5,
      () => clock,
      (milliseconds) => {
        clock += milliseconds;
      },
    ),
  ).toBe(false);

  const harness = createHarness({ ref: { settlement: "claim-owner" } });
  const result = runHarness(harness);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("claim/owner-only state is not settled");
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});

for (const phase of ["cold", "seed", "warm"] as const) {
  test(`${phase} output mismatch is non-comparable and records nothing`, () => {
    const harness = createHarness({ tip: { [phase]: `different ${phase}\\n` } });
    const result = runHarness(harness);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${phase === "warm" ? "warmed" : phase} output mismatch`);
    expect(fs.existsSync(harness.recordOutput)).toBe(false);
    expect(events(harness).some((event) => event.tool === "hyperfine")).toBe(false);
  });
}
