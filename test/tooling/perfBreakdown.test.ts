import { expect, test } from "bun:test";
import { AUTHORED_PERF_CONFIG, assertAuthoredResolves } from "../../scripts/perf/perf-breakdown";
import { tomlSource } from "../helpers/config";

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
