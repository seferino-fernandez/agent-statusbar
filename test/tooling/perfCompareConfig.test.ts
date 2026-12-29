/**
 * The `--config` argument of `perf-compare.sh`.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { ComparisonRecord } from "../../scripts/perf/performance-comparison";
import { createHarness, events, removeTemporaryRoots, runHarness } from "../helpers/perfCompare";
import type { Harness } from "../helpers/perfCompare";

afterEach(removeTemporaryRoots);

/** A completed run's measured commands, and every render it made, from the harness's own logs. */
function configEvidence(harness: Harness) {
  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8")) as ComparisonRecord;
  const commands = Object.values(record.protocol.measuredCommands).flatMap((sides) =>
    Object.values(sides),
  );
  const renderConfigs = events(harness)
    .filter((event) => event.tool === "render")
    .map((event) => event.configFile);
  return { record, commands, renderConfigs };
}

test("--config=authored hands both sides the committed authored-path document", () => {
  // Bare mode sets AGENT_STATUSBAR_CONFIG=/dev/null, so it never times the authored configuration path.
  // Authored mode points every render, seed and timed alike, at the one committed file, and the
  // record says so.
  const harness = createHarness();
  const result = runHarness(harness, false, undefined, 3, {}, "authored");
  const { record, commands, renderConfigs } = configEvidence(harness);
  const committed = path.join(
    fs.realpathSync(harness.repo),
    "testdata",
    "bench",
    "authored-config.toml",
  );

  expect(result.status, result.stderr).toBe(0);
  expect(record.protocol.schemaVersion).toBe("agent-statusbar-statusline-cold-warm/v9");
  expect(record.protocol.config).toBe("authored");
  expect(record.protocol.configFile).toBe("testdata/bench/authored-config.toml");
  expect(commands).toHaveLength(4);
  expect(
    commands.every((command) => command.includes(`AGENT_STATUSBAR_CONFIG='${committed}'`)),
  ).toBe(true);
  expect(renderConfigs.length).toBeGreaterThan(0);
  expect(renderConfigs.every((configFile) => configFile === committed)).toBe(true);
});

test("bare mode is the default and keeps AGENT_STATUSBAR_CONFIG=/dev/null", () => {
  const harness = createHarness();
  const result = runHarness(harness);
  const { record, commands, renderConfigs } = configEvidence(harness);

  expect(result.status, result.stderr).toBe(0);
  expect(record.protocol.config).toBe("bare");
  expect(record.protocol.configFile).toBeUndefined();
  expect(commands.every((command) => command.includes("AGENT_STATUSBAR_CONFIG='/dev/null'"))).toBe(
    true,
  );
  expect(renderConfigs.length).toBeGreaterThan(0);
  expect(renderConfigs.every((configFile) => configFile === "/dev/null")).toBe(true);
});

test("an unsupported --config is refused before anything is built", () => {
  const harness = createHarness();
  const result = runHarness(harness, false, undefined, 3, {}, "nope");

  expect(result.status).toBe(2);
  expect(result.stderr).toContain("Unsupported config: nope");
  expect(events(harness)).toEqual([]);
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});
