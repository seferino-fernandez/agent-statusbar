import { expect, test } from "bun:test";
import { MockPlatformRuntime } from "../../../src/platform/mockPlatformRuntime";
import { renderWidget } from "../../../src/widgets/catalog";
import { LINUX_BATTERY_PROBE } from "../../../src/widgets/catalog/battery";
import { makeWidgetCtx, WIDGET_CTX_NOW } from "../../helpers/widgetContext";

/**
 * The shell probes a cold battery render asks to have refreshed on `platform`.
 *
 * With nothing cached the widget renders empty and hands its probe to a detached refresh, whose
 * `--input` argument carries the shell text, so the spawn list names the probe the widget chose.
 */
function refreshedProbes(platform: NodeJS.Platform): Array<string> {
  const runtime = new MockPlatformRuntime({ platform });
  runtime.setNow(WIDGET_CTX_NOW);
  runtime.setArgv(["bun", "/app/src/main.ts", "statusline"]);

  expect(renderWidget({ type: "battery" }, makeWidgetCtx({ runtime }))).toBe("");
  return runtime.getBackgroundSpawns().map((argv) => {
    const input = argv[argv.indexOf("--input") + 1] ?? "{}";
    return (JSON.parse(input) as { shell: string }).shell;
  });
}

test("battery picks its probe from the runtime's platform, whatever the host is", () => {
  expect(refreshedProbes("linux")).toEqual([LINUX_BATTERY_PROBE]);

  const macos = refreshedProbes("darwin");
  expect(macos).toHaveLength(1);
  expect(macos[0]).toContain("pmset");
  expect(macos[0]).not.toBe(LINUX_BATTERY_PROBE);

  // A platform without a probe asks for nothing.
  expect(refreshedProbes("win32")).toEqual([]);
});
