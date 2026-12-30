/**
 * The provider and acceptance-mode arguments of `perf-compare.sh`.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { createHarness, events, removeTemporaryRoots, runHarness } from "../helpers/perfCompare";

afterEach(removeTemporaryRoots);

test("normal mode refuses a dirty tip before build or timing", () => {
  const harness = createHarness({ dirtyTip: true });
  const result = runHarness(harness);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(
    "dirty; refusing an acceptance comparison before build or timing",
  );
  expect(events(harness)).toEqual([]);
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});

test("acceptance mode rejects fewer than three repeats before build or timing", () => {
  const harness = createHarness();
  const result = runHarness(harness, false, undefined, 2);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(
    "Acceptance comparisons require --repeat=3 or greater; received --repeat=2",
  );
  expect(events(harness)).toEqual([]);
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});

test("explicit diagnostic mode runs both scenarios but never records acceptance", () => {
  const harness = createHarness({ dirtyTip: true });
  const result = runHarness(harness, true);
  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8"));
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Diagnostic only (not acceptance)");
  expect(record.classification).toBe("diagnostic-only");
  expect(record.diagnosticReasons).toEqual(["explicit diagnostic mode", "tip worktree is dirty"]);
  expect(Object.keys(record.scenarios)).toEqual(["cold", "warm"]);
});
