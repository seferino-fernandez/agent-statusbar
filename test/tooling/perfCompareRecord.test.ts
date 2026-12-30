/**
 * What a `perf-compare.sh` run times, in which order, and what its record carries.
 */

import { afterEach, expect, test } from "bun:test";
import { BLOCK_ORDERS } from "../../scripts/perf/performance-comparison";
import { createHarness, events, removeTemporaryRoots, runHarness } from "../helpers/perfCompare";

afterEach(removeTemporaryRoots);

test("engine measures cold then warm in exact counterbalanced order and builds each side once", () => {
  const harness = createHarness();
  const result = runHarness(harness);
  const log = events(harness);
  const builds = log.filter((event) => event.tool === "compiled");
  const measured = log.filter((event) => event.tool === "hyperfine");

  expect(result.status).toBe(0);
  expect(builds).toHaveLength(2);
  const oneRepeat = [
    ["cold", 1, "ref"],
    ["cold", 1, "tip"],
    ["cold", 2, "tip"],
    ["cold", 2, "ref"],
    ["cold", 3, "ref"],
    ["cold", 3, "tip"],
    ["warm", 1, "ref"],
    ["warm", 1, "tip"],
    ["warm", 2, "tip"],
    ["warm", 2, "ref"],
    ["warm", 3, "ref"],
    ["warm", 3, "tip"],
  ];
  expect(measured.map(({ scenario, block, side }) => [scenario, block, side])).toEqual([
    ...oneRepeat,
    ...oneRepeat,
    ...oneRepeat,
  ]);
  expect(BLOCK_ORDERS).toEqual([
    ["ref", "tip"],
    ["tip", "ref"],
    ["ref", "tip"],
  ]);
});
