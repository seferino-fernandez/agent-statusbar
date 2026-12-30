/**
 * The verdict a whole `perf-compare.sh` run reaches and exits with.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { createHarness, removeTemporaryRoots, runHarness } from "../helpers/perfCompare";

afterEach(removeTemporaryRoots);

test("a clean regression writes its acceptance record before the command fails", () => {
  const harness = createHarness({
    timings: {
      cold: { ref: [10, 10, 10], tip: [10, 10, 10] },
      warm: { ref: [5, 5, 5], tip: [5.5, 5.5, 5] },
    },
  });
  const result = runHarness(harness);
  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8"));
  expect(result.status).toBe(1);
  expect(record.classification).toBe("acceptance");
  expect(record.scenarios.cold.acceptance.regressionNeedsAttention).toBe(false);
  expect(record.scenarios.warm.acceptance.regressionNeedsAttention).toBe(true);
  expect(result.stdout).toContain("needs attention");
});
