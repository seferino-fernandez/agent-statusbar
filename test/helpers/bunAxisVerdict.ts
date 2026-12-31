/**
 * One verdict of a `perf-compare.sh --bun-ref` run, judged on median instructions.
 *
 * Each verdict has a test file of its own: a whole run is slow, and `bun test --parallel` shares out
 * files, never the tests inside one.
 */

import { expect } from "bun:test";
import { BUN_AXIS_POLICY } from "../../scripts/perf/performance-comparison";
import { bunAxis, createHarness, readRecord } from "./perfCompare";

interface BunAxisVerdict {
  label: "improvement" | "regression" | "neutral";
  /** Per-block instruction counts for the tip. The ref counts 1,000,000 in every block. */
  tipInstructions: [number, number, number];
  /**
   * The tip's wall time in every block, against the ref's 10. Chosen to point the other way from the
   * instruction verdict, so a wall-time verdict would be the wrong one.
   */
  tipMs: number;
  deltaPercent: number;
  status: number;
}

export function expectBunAxisVerdict(verdict: BunAxisVerdict): void {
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
    expect(scenario.acceptance.repeatableImprovement).toBe(verdict.label === "improvement");
    expect(scenario.acceptance.regressionNeedsAttention).toBe(verdict.label === "regression");
    expect(scenario.acceptance.inconclusive).toBeUndefined();
    // The wall-time aggregate is still computed and recorded as on the commit axis.
    expect(scenario.aggregate.deltaMs).toBe(verdict.tipMs - 10);
  }
  expect(result.stdout).toContain(`; ${verdict.label} (paired wall delta median`);
}
