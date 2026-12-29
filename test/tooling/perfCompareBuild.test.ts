/**
 * Which Bun and which flags `perf-compare.sh` compiles each side with.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  HARNESS_BUN_VERSION,
  bunEvents,
  compiled,
  createHarness,
  events,
  readRecord,
  realRepo,
  removeTemporaryRoots,
  runHarness,
} from "../helpers/perfCompare";

afterEach(removeTemporaryRoots);

test("PERF_COMPARE_BUN_BIN compiles both sides; the bun on PATH is never invoked to build", () => {
  // `bun run build` runs package.json's script in a shell, where its `bun build` is whichever bun
  // PATH finds first, so the Bun a comparison selected would not control the compile. Here PATH
  // leads with a different fake Bun, and it must not build anything.
  const harness = createHarness();
  const result = runHarness(harness);
  const record = readRecord(harness);
  const builds = compiled(harness);

  expect(result.status, result.stderr).toBe(0);
  expect(builds).toHaveLength(2);
  expect(builds.every((build) => build.bun === "harness")).toBe(true);
  expect(bunEvents(harness).filter((event) => event.bun === "path")).toEqual([]);
  expect(bunEvents(harness).some((event) => event.args === "run build")).toBe(false);
  // The script's own codesign step ran after each build, in each side's tree.
  const signed = events(harness).filter((event) => event.tool === "codesign");
  expect(signed.map((event) => event.args)).toEqual([
    "--force --sign - dist/agent-statusbar",
    "--force --sign - dist/agent-statusbar",
  ]);
  expect(signed[1]!.cwd).toBe(realRepo(harness));
  // The record says which Bun built each side, and the commands are the ones that ran.
  const harnessBun = path.join(harness.fakeBin, "bun");
  expect(record.protocol.axis).toBe("commit");
  expect(record.executables.refBunVersion).toBe(HARNESS_BUN_VERSION);
  expect(record.executables.tipBunVersion).toBe(HARNESS_BUN_VERSION);
  expect(record.environment.bunVersion).toBe(Bun.version);
  expect(record.runtimeFloor).toBeUndefined();
  expect(record.protocol.floorBuildCommands).toBeUndefined();
  for (const side of ["ref", "tip"] as const) {
    expect(record.protocol.buildCommands[side]).toContain(
      `&& '${harnessBun}' build src/main.ts --compile --minify --outfile=dist/agent-statusbar && codesign`,
    );
  }
});

const argsFor = (buildScript?: string) => {
  const harness = createHarness({ buildScript });
  expect(runHarness(harness, true).status).toBe(0);
  return bunEvents(harness)
    .filter((event) => event.args.startsWith("build "))
    .map((event) => event.args);
};

test("the build flags are read from each side's own package.json build script", () => {
  expect(argsFor()).toEqual([
    "build src/main.ts --compile --minify --outfile=dist/agent-statusbar",
    "build src/main.ts --compile --minify --outfile=dist/agent-statusbar",
  ]);
  const changed =
    "bun build src/main.ts --compile --bytecode --compile-jit-policy=16 --outfile=dist/agent-statusbar";
  expect(argsFor(changed)).toEqual([
    "build src/main.ts --compile --bytecode --compile-jit-policy=16 --outfile=dist/agent-statusbar",
    "build src/main.ts --compile --bytecode --compile-jit-policy=16 --outfile=dist/agent-statusbar",
  ]);
}, 30_000);

test("a build script that does not begin with `bun build ` is refused before any build", () => {
  const script = "bun run build:js && bun run build:compile";
  const harness = createHarness({ buildScript: script });
  const result = runHarness(harness);

  expect(result.status).toBe(2);
  expect(result.stderr).toContain("scripts.build must begin with `bun build `");
  expect(result.stderr).toContain(JSON.stringify(script));
  expect(events(harness)).toEqual([]);
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});

test("commit-axis builds that report different Bun versions refuse, naming both, and record nothing", () => {
  const harness = createHarness({ bunVersions: { ref: "1.4.2", tip: "1.4.3" } });
  const result = runHarness(harness);

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(
    "The ref build would use Bun 1.4.2 and the tip build Bun 1.4.3; a commit-axis comparison needs one Bun on both sides",
  );
  expect(compiled(harness)).toEqual([]);
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});
