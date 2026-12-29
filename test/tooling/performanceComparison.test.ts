/**
 * The pure half of `scripts/perf/performance-comparison.ts`: reading a Hyperfine 2 export, combining
 * repeats, the verdict policies, and the build command each side runs.
 */

import { expect, test } from "bun:test";
import {
  BLOCK_ORDERS,
  COLD_POLICY,
  WARM_POLICY,
  combineBunAxisRepeats,
  combineScenarioRepeats,
  createScenarioResult,
  evaluateScenario,
  median,
  sideBuildCommand,
  summarizeHyperfineExport,
} from "../../scripts/perf/performance-comparison";
import type { HyperfineDocument, TimingSummary } from "../../scripts/perf/performance-comparison";

function timing(meanMs: number): TimingSummary {
  return { meanMs, medianMs: meanMs, stddevMs: 0, minMs: meanMs, maxMs: meanMs, runs: 20 };
}

const sorted = (values: Array<number>) => [...values].sort((left, right) => left - right);

const statistic = (values: Array<number>) => {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance =
    values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
  return {
    count: values.length,
    mean,
    // Hyperfine reports no standard deviation for a single sample.
    stddev: values.length > 1 ? Math.sqrt(variance) : null,
    median: sorted(values)[Math.floor(values.length / 2)]!,
    min: Math.min(...values),
    max: Math.max(...values),
  };
};

/**
 * A Hyperfine 2.0.0 `--export-json` document of one result, in the shape a real
 * `hyperfine --style basic --shell none --runs 3 --command-name probe --export-json x.json true`
 * wrote with Homebrew's 2.0.0. Each sample carries every metric as `{ value, unit }` (counters have
 * no unit), and `summary` carries each metric's statistics, with `unit` on the time and memory ones.
 */
function hyperfine2Export(
  options: {
    name?: string;
    command?: string;
    samples?: Array<number>;
    unit?: string;
    counters?: { instructions: Array<number>; cpuCycles: Array<number> } | null;
  } = {},
): HyperfineDocument {
  const samples = options.samples ?? [0.002147083, 0.001560916, 0.001639584];
  const unit = options.unit ?? "second";
  const counters =
    options.counters === undefined
      ? {
          instructions: [7_319_922, 7_049_023, 7_079_133],
          cpuCycles: [3_193_118, 2_720_899, 2_787_028],
        }
      : options.counters;
  const document = {
    schema_version: 2,
    metadata: {
      hyperfine_version: "2.0.0",
      start_time: "2026-10-12T00:18:27Z",
      platform: { os: "Darwin", architecture: "arm64" },
    },
    primary_metric: "time_wall_clock",
    results: [
      {
        command: options.command ?? "'/tmp/agent-statusbar' statusline",
        name: options.name ?? "ref",
        measurements: samples.map((value, index) => ({
          time_wall_clock: { value, unit },
          memory_peak_resident: { value: 1_458_176.0, unit: "byte" },
          ...(counters
            ? {
                cpu_cycles: { value: counters.cpuCycles[index] },
                instructions: { value: counters.instructions[index] },
              }
            : {}),
          exit_code: 0,
        })),
        summary: {
          ...(counters
            ? {
                cpu_cycles: statistic(counters.cpuCycles),
                instructions: statistic(counters.instructions),
              }
            : {}),
          memory_peak_resident: {
            unit: "byte",
            ...statistic([1_458_176.0, 1_458_176.0, 1_474_560.0]),
          },
          time_wall_clock: { unit, ...statistic(samples) },
        },
      },
    ],
  };
  return document;
}

test("a Hyperfine 2 result is matched to its side by name, never by command", () => {
  // Hyperfine 2 puts the real command line in `command` and the `--command-name` label in `name`.
  // A result labelled `tip` is the tip's however its command line reads, so it is refused for `ref`
  // even when its command is literally the string `ref`.
  expect(() =>
    summarizeHyperfineExport(hyperfine2Export({ name: "tip", command: "ref" }), "ref", 3),
  ).toThrow("must contain the ref result");
  expect(summarizeHyperfineExport(hyperfine2Export({ name: "ref" }), "ref", 3).runs).toBe(3);
});

test("a Hyperfine 2 result with a sample count other than the requested runs is rejected", () => {
  expect(() => summarizeHyperfineExport(hyperfine2Export(), "ref", 20)).toThrow(
    "must contain 20 samples",
  );
  expect(() =>
    summarizeHyperfineExport(hyperfine2Export({ samples: [0.002, 0.002] }), "ref", 3),
  ).toThrow("must contain 3 samples");
});

test("Hyperfine 2 wall-clock statistics convert to milliseconds by their stated unit", () => {
  const fromSeconds = summarizeHyperfineExport(
    hyperfine2Export({ samples: [0.0125, 0.0105, 0.0115] }),
    "ref",
    3,
  );
  const fromMilliseconds = summarizeHyperfineExport(
    hyperfine2Export({ samples: [12.5, 10.5, 11.5], unit: "millisecond" }),
    "ref",
    3,
  );
  expect(fromSeconds).toMatchObject({ medianMs: 11.5, minMs: 10.5, maxMs: 12.5, meanMs: 11.5 });
  expect(fromMilliseconds).toEqual(fromSeconds);
  expect(
    summarizeHyperfineExport(
      hyperfine2Export({ samples: [12_500, 10_500, 11_500], unit: "microsecond" }),
      "ref",
      3,
    ).medianMs,
  ).toBe(11.5);
  // A unit this engine does not know is refused rather than read as seconds.
  expect(() => summarizeHyperfineExport(hyperfine2Export({ unit: "fortnight" }), "ref", 3)).toThrow(
    "Unsupported Hyperfine time unit: fortnight",
  );
});

test("a block records Hyperfine 2's median instructions and CPU cycles, or null without them", () => {
  const counted = summarizeHyperfineExport(hyperfine2Export(), "ref", 3);
  expect(counted.medianInstructions).toBe(7_079_133);
  expect(counted.medianCpuCycles).toBe(2_787_028);
  const uncounted = summarizeHyperfineExport(hyperfine2Export({ counters: null }), "ref", 3);
  expect(uncounted.medianInstructions).toBeNull();
  expect(uncounted.medianCpuCycles).toBeNull();
});

test("cold policy retains shipped thresholds independently of warm policy", () => {
  expect(COLD_POLICY.improvement.minimumMs).toBe(0.25);
  expect(COLD_POLICY.regressionAttention).toEqual({
    minimumPercent: 5,
    minimumMs: 0.5,
    requiresBoth: true,
  });
  expect(
    evaluateScenario(
      { deltaMs: -0.25, deltaPercent: -3 },
      [{ deltaMs: -1 }, { deltaMs: -1 }, { deltaMs: -1 }],
      COLD_POLICY,
    ).repeatableImprovement,
  ).toBe(false);
  expect(
    evaluateScenario(
      { deltaMs: -0.251, deltaPercent: -3 },
      [{ deltaMs: -1 }, { deltaMs: -1 }, { deltaMs: -1 }],
      COLD_POLICY,
    ).repeatableImprovement,
  ).toBe(true);
  expect(
    evaluateScenario({ deltaMs: 0.5, deltaPercent: 5 }, [{ deltaMs: -1 }], COLD_POLICY)
      .regressionNeedsAttention,
  ).toBe(true);
});

const repeatFor = (first: number, second: number, third: number) =>
  createScenarioResult("cold", [
    { order: ["ref", "tip"], ref: timing(10), tip: timing(10 + first) },
    { order: ["tip", "ref"], ref: timing(10), tip: timing(10 + second) },
    { order: ["ref", "tip"], ref: timing(10), tip: timing(10 + third) },
  ]);

test("collecting more repeats can never turn an agreed verdict into no verdict", () => {
  // The property, not an instance of it. A rule that gates on a *range* fails this, because range
  // is the one dispersion statistic that grows without bound with sample count: under such a rule
  // `--repeat=5` is strictly harder to get an answer out of than `--repeat=3`, which punishes
  // measuring more carefully. A fixed-numbers test catches one case; only this catches the shape of
  // the mistake.
  //
  // The repeats below all agree in direction and disagree wildly in magnitude: exactly the input a
  // range rule rejects and a sign rule accepts.
  const agreeing = [
    repeatFor(-1, -6, -0.5),
    repeatFor(-7, -2, -0.25),
    repeatFor(-3, -9, -0.75),
    repeatFor(-8, -12, -0.5),
    repeatFor(-9, -15, -2),
  ];

  // Growing the evidence one repeat at a time, the verdict must never degrade to inconclusive.
  for (let count = 1; count <= agreeing.length; count += 1) {
    const combined = combineScenarioRepeats(agreeing.slice(0, count));
    expect(combined.acceptance.inconclusive).toBe(false);
    expect(combined.acceptance.repeatableImprovement).toBe(true);
  }

  // And the range these deltas span is enormous next to the median, which is what makes the check
  // above meaningful rather than vacuous: a range rule calls this input inconclusive.
  const five = combineScenarioRepeats(agreeing);
  expect(five.aggregate.repeatDeltaRangeMs).toBeGreaterThan(Math.abs(five.aggregate.deltaMs));

  // The converse still holds: genuine disagreement is still inconclusive, however much of it there
  // is. Sign agreement is not a rule that always says yes.
  const disagreeing = [repeatFor(-2, -2, -2), repeatFor(3, 3, 3), repeatFor(-2, -2, -2)];
  expect(combineScenarioRepeats(disagreeing).acceptance.inconclusive).toBe(true);
});

const repeatWithDelta = (deltaMs: number) =>
  createScenarioResult(
    "cold",
    BLOCK_ORDERS.map((order) => ({ order, ref: timing(10), tip: timing(10 + deltaMs) })),
  );

test("an even count's median averages the two middle values, and its representative ran first", () => {
  expect(median([1, 2, 3, 4])).toBe(2.5);
  expect(median([-3, -3, -3, 4, 4, 4])).toBe(0.5);
  expect(median([3, 1, 2])).toBe(2);

  // The median 2.5 is no repeat's delta, so the representative is whichever of 2 and 3 ran first.
  for (const [runOrder, representativeDeltaMs] of [
    [[1, 2, 3, 4], 2],
    [[1, 3, 2, 4], 3],
  ] as const) {
    const repeats = runOrder.map(repeatWithDelta);
    const combined = combineScenarioRepeats(repeats);
    expect(combined.aggregate.deltaMs).toBe(2.5);
    expect(combined.blocks).toBe(repeats[runOrder.indexOf(representativeDeltaMs)]!.blocks);
  }
});

test("warm thresholds are strict for improvement and require two of three slower blocks for regression", () => {
  const allFaster = [{ deltaMs: -0.2 }, { deltaMs: -0.2 }, { deltaMs: -0.2 }];
  expect(
    evaluateScenario({ deltaMs: -0.1, deltaPercent: -3 }, allFaster, WARM_POLICY)
      .repeatableImprovement,
  ).toBe(false);
  expect(
    evaluateScenario({ deltaMs: -0.101, deltaPercent: -3 }, allFaster, WARM_POLICY)
      .repeatableImprovement,
  ).toBe(true);
  // A neutral block among faster ones is an improvement, not a disqualification, for the same
  // reason a zero block is not sign disagreement: a measurement that came out level is not evidence
  // against. Pooled across three repeats, a strictly-faster rule would demand nine consecutive
  // strict wins where a single repeat needs three.
  expect(
    evaluateScenario(
      { deltaMs: -0.2, deltaPercent: -3 },
      [{ deltaMs: -0.2 }, { deltaMs: 0 }, { deltaMs: -0.2 }],
      WARM_POLICY,
    ).repeatableImprovement,
  ).toBe(true);
  expect(
    evaluateScenario(
      { deltaMs: 0.2, deltaPercent: 10 },
      [{ deltaMs: 0.2 }, { deltaMs: 0 }, { deltaMs: 0 }],
      WARM_POLICY,
    ).regressionNeedsAttention,
  ).toBe(false);
  expect(
    evaluateScenario(
      { deltaMs: 0.2, deltaPercent: 10 },
      [{ deltaMs: 0.2 }, { deltaMs: 0.1 }, { deltaMs: 0 }],
      WARM_POLICY,
    ).regressionNeedsAttention,
  ).toBe(true);
  expect(
    evaluateScenario(
      { deltaMs: 0.19, deltaPercent: 20 },
      [{ deltaMs: 0.19 }, { deltaMs: 0.1 }, { deltaMs: 0 }],
      WARM_POLICY,
    ).regressionNeedsAttention,
  ).toBe(false);
  expect(
    evaluateScenario(
      { deltaMs: 0.3, deltaPercent: 9.99 },
      [{ deltaMs: 0.3 }, { deltaMs: 0.2 }, { deltaMs: 0.1 }],
      WARM_POLICY,
    ).regressionNeedsAttention,
  ).toBe(false);
});

test("scenario aggregation uses the paired median rather than independent medians", () => {
  const result = createScenarioResult("warm", [
    { order: ["ref", "tip"], ref: timing(10), tip: timing(10.3) },
    { order: ["tip", "ref"], ref: timing(100), tip: timing(50) },
    { order: ["ref", "tip"], ref: timing(20), tip: timing(90) },
  ]);
  expect(result.blocks.map((block) => block.deltaMs)).toEqual([0.3, -50, 70]);
  expect(result.aggregate).toEqual({
    refMedianMs: 20,
    tipMedianMs: 50,
    deltaMs: 0.3,
    absoluteDeltaMs: 0.3,
    deltaPercent: 3,
    blockDeltaSpreadMs: 120,
    perRunDeltaMs: [0.3],
    repeatDeltaMinMs: 0.3,
    repeatDeltaMaxMs: 0.3,
    repeatDeltaRangeMs: 0,
  });
});

test("sideBuildCommand swaps only the leading bun, and the floor swaps entrypoint and outfile", () => {
  const script =
    "bun build src/main.ts --compile --outfile=dist/agent-statusbar && codesign --force --sign - dist/agent-statusbar";
  expect(sideBuildCommand(script, "/opt/bun 1.4/bun")).toBe(
    "'/opt/bun 1.4/bun' build src/main.ts --compile --outfile=dist/agent-statusbar && codesign --force --sign - dist/agent-statusbar",
  );
  expect(
    sideBuildCommand(script, "/b/bun", { source: "/t/empty.ts", binary: "/t/ref/floor" }),
  ).toBe(
    "'/b/bun' build '/t/empty.ts' --compile --outfile='/t/ref/floor' && codesign --force --sign - '/t/ref/floor'",
  );
  expect(() => sideBuildCommand("bunx build src/main.ts", "/b/bun")).toThrow(
    "must begin with `bun build `",
  );
  expect(() => sideBuildCommand(undefined, "/b/bun")).toThrow("found null");
  expect(() =>
    sideBuildCommand("bun build src/main.ts --outfile=out/hud", "/b/bun", {
      source: "/t/empty.ts",
      binary: "/t/floor",
    }),
  ).toThrow("never names dist/agent-statusbar");
});

const counted = (instructions: number): TimingSummary => ({
  ...timing(10),
  medianInstructions: instructions,
  medianCpuCycles: null,
});

const repeat = (tips: [number, number, number]) =>
  createScenarioResult(
    "warm",
    BLOCK_ORDERS.map((order, index) => ({
      order,
      ref: counted(1_000_000),
      tip: counted(tips[index]!),
    })),
  );

const warmRepeat = (tip: number) =>
  createScenarioResult(
    "warm",
    BLOCK_ORDERS.map((order) => ({ order, ref: counted(1_000_000), tip: counted(tip) })),
  );

test("combineBunAxisRepeats takes the median over every block of every repeat", () => {
  // Nine block deltas: -5, -4, -3 / -2, +0.5, +0.6 / +0.7, +0.8, +0.9. The median is +0.5 and
  // neutral, though the first repeat on its own would have read as an improvement.
  const combined = combineBunAxisRepeats([
    repeat([950_000, 960_000, 970_000]),
    repeat([980_000, 1_005_000, 1_006_000]),
    repeat([1_007_000, 1_008_000, 1_009_000]),
  ]);
  expect(combined.instructions).toEqual({
    blockDeltaPercents: [-5, -4, -3, -2, 0.5, 0.6, 0.7, 0.8, 0.9],
    deltaPercent: 0.5,
  });
  expect(combined.acceptance.repeatableImprovement).toBe(false);
  expect(combined.acceptance.regressionNeedsAttention).toBe(false);
  // Exactly the threshold is not beyond it, either way: both are neutral.
  const atThreshold = combineBunAxisRepeats([repeat([990_000, 990_000, 990_000])]);
  expect(atThreshold.instructions!.deltaPercent).toBe(-1);
  expect(atThreshold.acceptance.repeatableImprovement).toBe(false);
  expect(atThreshold.acceptance.regressionNeedsAttention).toBe(false);
  const atRegressionThreshold = combineBunAxisRepeats([repeat([1_010_000, 1_010_000, 1_010_000])]);
  expect(atRegressionThreshold.instructions!.deltaPercent).toBe(1);
  expect(atRegressionThreshold.acceptance.regressionNeedsAttention).toBe(false);
  expect(atRegressionThreshold.acceptance.repeatableImprovement).toBe(false);
  expect(() =>
    combineBunAxisRepeats([
      createScenarioResult(
        "cold",
        BLOCK_ORDERS.map((order) => ({ order, ref: timing(10), tip: timing(10) })),
      ),
    ]),
  ).toThrow("Hyperfine reported no instructions for the cold ref block 1");
});

test("combineBunAxisRepeats averages the two middle block deltas of an even count", () => {
  expect(combineBunAxisRepeats([warmRepeat(970_000), warmRepeat(1_040_000)]).instructions).toEqual({
    blockDeltaPercents: [-3, -3, -3, 4, 4, 4],
    deltaPercent: 0.5,
  });
  // The upper middle value, +1.5%, would be beyond the threshold; the median, +0.75%, is neutral.
  const neutral = combineBunAxisRepeats([warmRepeat(1_000_000), warmRepeat(1_015_000)]);
  expect(neutral.instructions!.deltaPercent).toBe(0.75);
  expect(neutral.acceptance.regressionNeedsAttention).toBe(false);
  expect(neutral.acceptance.repeatableImprovement).toBe(false);
});
