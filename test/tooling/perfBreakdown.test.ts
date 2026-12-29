import { expect, test } from "bun:test";
import {
  AUTHORED_PERF_CONFIG,
  assertAuthoredResolves,
  loadPayload,
  summarizeTimings,
  transcriptScanNote,
} from "../../scripts/perf/perf-breakdown";
import { ConfigEngine } from "../../src/config/engine";
import { PROVIDER_DEFAULT_PRESETS } from "../../src/providers/defaults";
import { getDefaultPlatformRuntime } from "../../src/platform/platformRuntime";
import { TRANSCRIPT_SCAN_BUDGET_BYTES } from "../../src/session/transcriptCursor";
import { tomlSource } from "../helpers/config";
import { testdata } from "../helpers/fixtures";

test("labels transcript scans that exceed the scan budget", () => {
  expect(transcriptScanNote(1024, TRANSCRIPT_SCAN_BUDGET_BYTES)).toBe("");
  expect(transcriptScanNote(TRANSCRIPT_SCAN_BUDGET_BYTES, TRANSCRIPT_SCAN_BUDGET_BYTES)).toBe("");
  // A single toBe against the exact string constrains order; two toContain calls would pass
  // even if the helper interpolated the two numbers in the wrong slots.
  expect(transcriptScanNote(128_838, 65_536)).toBe(" (bounded scan: 65,536 of 128,838 bytes)");
});

test("the authored perf config resolves without fallback, diagnostics, or a colour override", async () => {
  const resolution = await new ConfigEngine(
    getDefaultPlatformRuntime(),
    PROVIDER_DEFAULT_PRESETS,
  ).resolve("claude", AUTHORED_PERF_CONFIG);
  expect(resolution.usedFallback).toBe(false);
  expect(resolution.diagnostics).toEqual([]);
  expect(resolution.config.color).toBe(false);
});

test("assertAuthoredResolves accepts the authored perf config", async () => {
  expect(await assertAuthoredResolves(AUTHORED_PERF_CONFIG)).toBeUndefined();
});

test("assertAuthoredResolves rejects JSON content, which would resolve to the fallback and time that", async () => {
  const brokenJson = tomlSource(JSON.stringify({ color: false }), "/perf-config.toml");
  const failure = await assertAuthoredResolves(brokenJson).then(
    () => null,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toContain("/perf-config.toml");
  expect((failure as Error).message).toContain("config.parse");
});

test("summarizeTimings takes the mean of the two middle values for an even count, unsorted input", () => {
  const measurements = [4, 1, 3, 2];
  expect(summarizeTimings(measurements)).toEqual({ min: 1, p50: 2.5, p95: 3 });
  expect(measurements).toEqual([4, 1, 3, 2]);
});

test("summarizeTimings takes the middle value for an odd count, unsorted input", () => {
  expect(summarizeTimings([9, 1, 7, 3, 5])).toEqual({ min: 1, p50: 5, p95: 7 });
});

test("loadPayload splices a root and transcript path holding quotes and backslashes as they are", () => {
  const root = '/work/a"b\\fc\\';
  const transcript = '/tmp/t"r\\bench.jsonl';
  const payload = loadPayload(testdata("bench", "claude-payload.json"), root, transcript);
  expect(payload.cwd).toBe(root);
  expect(payload.workspace?.current_dir).toBe(root);
  expect(payload.transcript_path).toBe(transcript);
});
