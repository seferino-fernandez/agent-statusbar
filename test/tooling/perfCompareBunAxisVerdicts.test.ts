/**
 * The verdict a `perf-compare.sh --bun-ref` run reaches, on median instructions.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { BUN_AXIS_POLICY } from "../../scripts/perf/performance-comparison";
import {
  bunAxis,
  createHarness,
  events,
  readRecord,
  removeTemporaryRoots,
} from "../helpers/perfCompare";

afterEach(removeTemporaryRoots);

// Per-block instruction counts, ref 1,000,000 throughout, and wall times chosen to point the
// other way from each instruction verdict, so a wall-time verdict would be the wrong one.
const verdictCases = [
  {
    name: "a median per-block delta of -1.5% is an improvement",
    tipInstructions: [985_000, 970_000, 999_000],
    tipMs: 20,
    deltaPercent: -1.5,
    improvement: true,
    regression: false,
    status: 0,
  },
  {
    name: "+1.5% is a regression, which is recorded and exits nonzero",
    tipInstructions: [1_015_000, 1_030_000, 1_001_000],
    tipMs: 5,
    deltaPercent: 1.5,
    improvement: false,
    regression: true,
    status: 1,
  },
  {
    name: "-0.5% is neutral",
    tipInstructions: [995_000, 990_000, 999_900],
    tipMs: 20,
    deltaPercent: -0.5,
    improvement: false,
    regression: false,
    status: 0,
  },
];
for (const verdict of verdictCases) {
  test(`Bun-axis verdict: ${verdict.name}; wall time does not change it`, () => {
    const harness = createHarness({
      timings: {
        cold: { ref: [10, 10, 10], tip: [verdict.tipMs, verdict.tipMs, verdict.tipMs] },
        warm: { ref: [10, 10, 10], tip: [verdict.tipMs, verdict.tipMs, verdict.tipMs] },
        instructions: {
          cold: { ref: [1_000_000, 1_000_000, 1_000_000], tip: verdict.tipInstructions },
          warm: { ref: [1_000_000, 1_000_000, 1_000_000], tip: verdict.tipInstructions },
        },
      },
    });
    const result = bunAxis(harness);
    const record = readRecord(harness);

    expect(result.status, result.stderr).toBe(verdict.status);
    expect(record.classification).toBe("acceptance");
    expect(record.protocol.axis).toBe("bun");
    for (const name of ["cold", "warm"] as const) {
      const scenario = record.scenarios[name];
      expect(scenario.instructions!.blockDeltaPercents).toHaveLength(9);
      expect(scenario.instructions!.deltaPercent).toBe(verdict.deltaPercent);
      expect(scenario.acceptance.policy).toEqual(BUN_AXIS_POLICY);
      expect(scenario.acceptance.repeatableImprovement).toBe(verdict.improvement);
      expect(scenario.acceptance.regressionNeedsAttention).toBe(verdict.regression);
      expect(scenario.acceptance.inconclusive).toBeUndefined();
      // The wall-time aggregate is still computed and recorded as on the commit axis.
      expect(scenario.aggregate.deltaMs).toBe(verdict.tipMs - 10);
    }
    const label = verdict.regression
      ? "regression"
      : verdict.improvement
        ? "improvement"
        : "neutral";
    expect(result.stdout).toContain(`; ${label} (paired wall delta median`);
  }, 30_000);
}

test("a Bun-axis run whose Hyperfine reports no instructions records nothing and exits nonzero", () => {
  const harness = createHarness();
  const result = bunAxis(harness, [], { PERF_TEST_OMIT_COUNTERS: "1" });

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Hyperfine reported no instructions for the floor ref");
  expect(result.stderr).toContain("judged on median instructions, so nothing is recorded");
  expect(fs.existsSync(harness.recordOutput)).toBe(false);

  // A floor with counters does not carry a run whose timed renders have none: the first timed
  // block refuses, before any later block is timed.
  const blocks = createHarness();
  const blocksResult = bunAxis(blocks, [], { PERF_TEST_OMIT_COUNTERS: "scenarios" });
  expect(blocksResult.status).not.toBe(0);
  expect(blocksResult.stderr).toContain(
    "Hyperfine reported no instructions for the cold ref block 1",
  );
  expect(
    events(blocks).filter((event) => event.tool === "hyperfine" && event.scenario !== "floor"),
  ).toHaveLength(1);
  expect(fs.existsSync(blocks.recordOutput)).toBe(false);
}, 30_000);
