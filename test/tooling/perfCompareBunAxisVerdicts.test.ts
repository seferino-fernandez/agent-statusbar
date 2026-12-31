/**
 * The other two outcomes of a `perf-compare.sh --bun-ref` run: a neutral verdict, and a refusal when
 * Hyperfine counts no instructions. The improvement and regression verdicts are in
 * `perfCompareBunAxisImprovement.test.ts` and `perfCompareBunAxisRegression.test.ts`.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { expectBunAxisVerdict } from "../helpers/bunAxisVerdict";
import { bunAxis, createHarness, events, removeTemporaryRoots } from "../helpers/perfCompare";

afterEach(removeTemporaryRoots);

test("Bun-axis verdict: -0.5% is neutral; wall time does not change it", () => {
  expectBunAxisVerdict({
    label: "neutral",
    tipInstructions: [995_000, 990_000, 999_900],
    tipMs: 20,
    deltaPercent: -0.5,
    status: 0,
  });
}, 30_000);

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
