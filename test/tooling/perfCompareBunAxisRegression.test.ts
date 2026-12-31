/**
 * The regression verdict of a `perf-compare.sh --bun-ref` run.
 */

import { afterEach, test } from "bun:test";
import { expectBunAxisVerdict } from "../helpers/bunAxisVerdict";
import { removeTemporaryRoots } from "../helpers/perfCompare";

afterEach(removeTemporaryRoots);

test("Bun-axis verdict: +1.5% is a regression, which is recorded and exits nonzero; wall time does not change it", () => {
  expectBunAxisVerdict({
    label: "regression",
    tipInstructions: [1_015_000, 1_030_000, 1_001_000],
    tipMs: 5,
    deltaPercent: 1.5,
    status: 1,
  });
}, 30_000);
