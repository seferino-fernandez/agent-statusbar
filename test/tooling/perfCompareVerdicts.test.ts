/**
 * The verdict a whole `perf-compare.sh` run reaches and exits with.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { createHarness, removeTemporaryRoots, runHarness } from "../helpers/perfCompare";

afterEach(removeTemporaryRoots);

test("a wide repeat range does not bury a regression every single block agreed on", () => {
  // Every one of the nine blocks is slower, by between 1 ms and 9 ms, across three repeats. A range
  // rule calls that inconclusive, because the repeat range (8) exceeds the median delta (2), and
  // range grows with sample count, so the more repeats are collected the more certainly it reports
  // nothing: a 20% slowdown that every measurement agrees on would exit 0 as noise.
  //
  // Sign agreement reads the same numbers as what they are: nothing disagrees, so it is a verdict,
  // and 2 ms at 20% clears cold's 0.5 ms and 5% thresholds, so it needs attention and exits 1. The
  // range is recorded, because it describes the run usefully, but it decides nothing.
  const harness = createHarness({
    timings: {
      cold: {
        ref: [
          [10, 10, 10],
          [10, 10, 10],
          [10, 10, 10],
        ],
        tip: [
          [11, 19, 12],
          [11, 19, 12],
          [11, 19, 12],
        ],
      },
      warm: { ref: [5, 5, 5], tip: [4.8, 4.8, 4.8] },
    },
  });
  const result = runHarness(harness, true, undefined, 3);
  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8"));
  const cold = record.scenarios.cold;

  expect(record.protocol.repeatCount).toBe(3);
  expect(cold.aggregate.perRunDeltaMs).toEqual([1, 9, 2]);
  expect(cold.aggregate.repeatDeltaMinMs).toBe(1);
  expect(cold.aggregate.repeatDeltaMaxMs).toBe(9);
  expect(cold.aggregate.repeatDeltaRangeMs).toBe(8);
  expect(cold.aggregate.deltaMs).toBe(2);
  expect(cold.acceptance.inconclusive).toBe(false);
  expect(cold.acceptance.regressionNeedsAttention).toBe(true);
  expect(result.status).toBe(1);
});

test("a repeat that lands on exactly zero does not make a real improvement inconclusive", () => {
  // A sign check that counts `Math.sign(0)` as a third sign reads one dead-neutral repeat among two
  // clearly faster ones as disagreement.
  //
  // This pins both halves of the answer to that. Only a strictly positive block alongside a
  // strictly negative one is disagreement, so the three zero blocks do not make this inconclusive;
  // and `requiresAllBlocksFaster` asks that no block was *slower* rather than that all nine were
  // strictly faster, so the same three zeros do not demote a real improvement to neutral either.
  // Two clearly faster runs and one neutral one is an improvement, not a coin flip.
  const harness = createHarness({
    timings: {
      cold: {
        ref: [
          [10, 10, 10],
          [10, 10, 10],
          [10, 10, 10],
        ],
        // Indexed [block][repeat]: every block is 8 in the first two repeats and 10 in the third,
        // so the per-run deltas are -2, -2 and exactly 0.
        tip: [
          [8, 8, 10],
          [8, 8, 10],
          [8, 8, 10],
        ],
      },
      warm: { ref: [5, 5, 5], tip: [4.8, 4.8, 4.8] },
    },
  });
  const result = runHarness(harness);
  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8"));
  const cold = record.scenarios.cold;

  expect(result.status).toBe(0);
  expect(cold.aggregate.perRunDeltaMs).toEqual([-2, -2, 0]);
  expect(cold.aggregate.repeatDeltaRangeMs).toBe(2);
  expect(cold.aggregate.deltaMs).toBe(-2);
  expect(cold.acceptance.inconclusive).toBe(false);
  expect(cold.acceptance.repeatableImprovement).toBe(true);
});

test("blocks that disagree about which side is faster are inconclusive and exit successfully", () => {
  const harness = createHarness({
    timings: {
      cold: { ref: [10, 10, 10], tip: [10, 10, 10] },
      warm: { ref: [5, 5, 5], tip: [6, 5.5, 4.6] },
    },
  });
  const result = runHarness(harness);
  const warm = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8")).scenarios.warm;

  expect(result.status).toBe(0);
  expect(warm.aggregate.deltaMs).toBe(0.5);
  expect(warm.aggregate.blockDeltaSpreadMs).toBe(1.4);
  expect(warm.acceptance.inconclusive).toBe(true);
  expect(warm.acceptance.repeatableImprovement).toBe(false);
  expect(warm.acceptance.regressionNeedsAttention).toBe(false);
  expect(result.stdout).toContain("inconclusive");
});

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
