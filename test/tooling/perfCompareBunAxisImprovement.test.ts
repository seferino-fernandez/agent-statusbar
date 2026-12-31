/**
 * The improvement verdict of a `perf-compare.sh --bun-ref` run.
 */

import { afterEach, test } from "bun:test";
import { expectBunAxisVerdict } from "../helpers/bunAxisVerdict";
import { removeTemporaryRoots } from "../helpers/perfCompare";

afterEach(removeTemporaryRoots);

test("Bun-axis verdict: a median per-block delta of -1.5% is an improvement; wall time does not change it", () => {
  expectBunAxisVerdict({
    label: "improvement",
    tipInstructions: [985_000, 970_000, 999_000],
    tipMs: 20,
    deltaPercent: -1.5,
    status: 0,
  });
}, 30_000);
