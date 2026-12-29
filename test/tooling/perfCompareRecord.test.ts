/**
 * What a `perf-compare.sh` run times, in which order, and what its record carries.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { BLOCK_ORDERS } from "../../scripts/perf/performance-comparison";
import type { ScenarioResult } from "../../scripts/perf/performance-comparison";
import { createHarness, events, removeTemporaryRoots, runHarness } from "../helpers/perfCompare";

afterEach(removeTemporaryRoots);

test("a Hyperfine other than major version 2 is refused before anything is built", () => {
  // The engine passes Hyperfine 2's flags and reads Hyperfine 2's export, so a
  // Hyperfine 1 is refused outright rather than run, timed, or half-parsed.
  const harness = createHarness();
  const result = runHarness(harness, false, undefined, 3, {
    PERF_TEST_HYPERFINE_VERSION: "1.19.0",
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Hyperfine 1.19.0 found");
  expect(result.stderr).toContain("requires Hyperfine major version 2");
  expect(events(harness)).toEqual([]);
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});

test("a record carries the Hyperfine version and per-block counters that decide nothing", () => {
  const counted = createHarness();
  const countedResult = runHarness(counted);
  const countedRecord = JSON.parse(fs.readFileSync(counted.recordOutput, "utf8")) as {
    protocol: { schemaVersion: string };
    environment: { hyperfineVersion: string };
    scenarios: Record<string, ScenarioResult>;
  };
  expect(countedResult.status).toBe(0);
  expect(countedRecord.protocol.schemaVersion).toBe("agent-statusbar-statusline-cold-warm/v9");
  expect(countedRecord.environment.hyperfineVersion).toBe("2.0.0");
  // The fake derives its counters from the configured time: cold ref is 10 ms, cold tip 9 ms.
  for (const block of countedRecord.scenarios.cold!.blocks) {
    expect(block.ref.medianInstructions).toBe(10_000_000);
    expect(block.ref.medianCpuCycles).toBe(4_000_000);
    expect(block.tip.medianInstructions).toBe(9_000_000);
    expect(block.tip.medianCpuCycles).toBe(3_600_000);
  }

  const uncounted = createHarness();
  const uncountedResult = runHarness(uncounted, false, undefined, 3, {
    PERF_TEST_OMIT_COUNTERS: "1",
  });
  const uncountedRecord = JSON.parse(fs.readFileSync(uncounted.recordOutput, "utf8")) as {
    scenarios: Record<string, ScenarioResult>;
  };
  expect(uncountedResult.status).toBe(countedResult.status);
  for (const name of ["cold", "warm"]) {
    for (const block of uncountedRecord.scenarios[name]!.blocks) {
      for (const side of ["ref", "tip"] as const) {
        expect(block[side].medianInstructions).toBeNull();
        expect(block[side].medianCpuCycles).toBeNull();
      }
    }
    // Report-only: whether Hyperfine reported the counters changes no verdict and no aggregate.
    expect(uncountedRecord.scenarios[name]!.acceptance).toEqual(
      countedRecord.scenarios[name]!.acceptance,
    );
    expect(uncountedRecord.scenarios[name]!.aggregate).toEqual(
      countedRecord.scenarios[name]!.aggregate,
    );
  }
}, 30_000);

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
