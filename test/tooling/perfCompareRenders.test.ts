/**
 * What `perf-compare.sh` hands each timed render.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { CLAUDE_COLUMNS } from "../../scripts/perf/performance-comparison";
import { createHarness, events, removeTemporaryRoots, runHarness } from "../helpers/perfCompare";

afterEach(removeTemporaryRoots);

test("timed renders are handed the descriptors a statusline really gets, with no shell in the sample", () => {
  // This guards the harness, not the product. Timed through `sh -c 'cd ... && env ... binary
  // statusline < fixture'` with hyperfine's default output, a render sees a regular file on
  // descriptor 0 and `/dev/null` on descriptor 1. `/dev/null` is a character device, so it passes
  // the terminal guard in `src/platform/systemInfo.ts`, and a change that skips building the stdout
  // stream shim when stdout cannot be a terminal measured as +0.051 ms that way while being worth
  // -2.151 ms in the shape Claude Code renders in: a 14% improvement the harness could not see.
  const harness = createHarness();
  const result = runHarness(harness);
  const log = events(harness);
  const timed = log.filter((event) => event.tool === "hyperfine");
  const renders = log.filter((event) => event.tool === "render");

  expect(result.status).toBe(0);
  expect(renders.length).toBeGreaterThan(0);

  // The property that matters is narrower than "is a pipe", and stating it as the narrow thing is
  // what makes the test true for the right reason: descriptor 1 must never be a character device.
  // That is the class `/dev/null` belongs to, and character-device-ness is exactly what the guard
  // in `src/platform/systemInfo.ts` tests, so anything else leaves the guard's branch measurable.
  //
  // Real hyperfine's `--output=pipe` produces a FIFO; a `spawnSync` pipe on macOS is a socketpair.
  // Both are pipes for every purpose here, and pinning either spelling would make this fail on the
  // other platform for no reason anyone cares about.
  expect(renders.every((event) => event.stdout !== "chardev")).toBe(true);
  expect(renders.every((event) => event.stdout === "pipe" || event.stdout === "socket")).toBe(true);

  // Descriptor 0 for a timed render comes from `--input`, which opens the fixture as a file, so
  // "file" here is the proof the flag is being used rather than a redirect the shell would perform.
  const timedRenders = renders.filter((event) => event.stdin === "file");
  expect(timedRenders.length).toBeGreaterThan(0);

  // The command handed to hyperfine is the program and nothing else: no `cd`, no `env` prefix, no
  // redirect. Those three are all a shell would be there for, and a shell in the timed region is a
  // second process in every sample that is not the thing being measured.
  expect(timed.length).toBeGreaterThan(0);
  for (const event of timed) {
    const command = event.command as string;
    expect(command).toContain("statusline");
    expect(command).not.toContain("cd ");
    expect(command).not.toContain("env ");
    expect(command).not.toContain("<");
    expect(command).not.toContain("&&");
  }
});

test("every Claude render is handed COLUMNS=120, as Claude Code passes it", () => {
  // A Claude statusline payload carries no width, so the render resolves one from `COLUMNS`. A
  // harness that handed it none would measure both sides at the 80-column fallback, a layout no
  // Claude render with a terminal gets, and would score any change to the width path as noise.
  const harness = createHarness();
  const result = runHarness(harness, false, "claude", 3, {
    COLUMNS: "77",
    AGENT_STATUSBAR_COLUMNS: "66",
  });
  const renders = events(harness).filter((event) => event.tool === "render");

  expect(result.status).toBe(0);
  expect(renders.length).toBeGreaterThan(0);
  // Whatever the caller's shell exported, every render sees the pinned width and nothing else.
  expect(renders.every((event) => event.columns === String(CLAUDE_COLUMNS))).toBe(true);
  expect(renders.every((event) => event.columnsOverride === null)).toBe(true);
  expect(CLAUDE_COLUMNS).toBe(120);

  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8"));
  expect(record.protocol.columns).toBe(CLAUDE_COLUMNS);
  expect(record.protocol.schemaVersion).toBe("agent-statusbar-statusline-cold-warm/v9");
});

test("the record carries a human-readable command line for every timed run", () => {
  // With no shell in the timed command, the argv alone does not say where the render ran or with
  // what, so the record carries a line a human can read and re-run, including the flags that decide
  // the descriptors.
  const harness = createHarness();
  expect(runHarness(harness).status).toBe(0);
  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8")) as {
    protocol: { measuredCommands: Record<string, Record<string, string>> };
  };

  for (const scenario of ["cold", "warm"]) {
    for (const side of ["ref", "tip"]) {
      const described = record.protocol.measuredCommands[scenario]![side]!;
      expect(described).toContain("cd ");
      expect(described).toContain("AGENT_STATUSBAR_CACHE_DIR=");
      expect(described).toContain(`PERF_COMPARE_SIDE='${side}'`);
      expect(described).toContain("statusline");
      expect(described).toContain("--output=pipe");
      expect(described).toContain("--shell=none");
    }
  }
});
