import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultConfig } from "../../src/config/cascade";
import type { FileStat } from "../../src/platform/platformRuntime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { BUILTIN_THEMES, defaultTheme, ICON_PACKS } from "../../src/themes";
import type { IconPackName } from "../../src/themes";
import { createWidgetRenderContext } from "../../src/widgets/context";
import { renderWidget, renderWidgetSpans } from "../../src/widgets/catalog";
import { memoizeReadingStore } from "../../src/readings/store";
import { LINUX_BATTERY_PROBE } from "../../src/widgets/catalog/battery";
import { commandReading } from "../../src/widgets/commandRunner";
import type { WidgetRenderContext } from "../../src/widgets/types";
import { spanStyles } from "../helpers/ansi";

const NOW = new Date("2026-08-08T12:00:00.000Z");

function context(
  runtime: MockPlatformRuntime,
  iconPack: IconPackName = "nerdfonts",
): WidgetRenderContext {
  return createWidgetRenderContext({
    snapshot: {},
    config: {
      ...defaultConfig(),
      color: false,
      theme: { ...defaultTheme, icons: ICON_PACKS[iconPack] },
    },
    readings: { gitBranch: "main" },
    now: NOW,
    runtime,
    cwd: "/workspace",
    readingStore: memoizeReadingStore(runtime, NOW),
  });
}

/** Where the store keeps command-widget readings for the mock account. */
const COMMAND_READING_DIR = "/mock/home/.cache/agent-statusbar/command";
const PUBLISHED_RESULT = "1.00000000-0000-4000-8000-000000000000.result.json";

/**
 * A runtime whose store already holds a published battery reading.
 *
 * The probe the widget picks is platform-dependent and private to the `battery` widget, so rather
 * than reconstruct its cache key the runtime answers for whichever entry under the command reading
 * the widget asks about. The envelope carries the definition's own version, so a version bump does
 * not turn every cached battery read into a miss.
 */
function runtimeWithCachedBattery(value: string): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime();
  runtime.setNow(NOW);
  runtime.readdirSync = (directoryPath: string): Array<string> =>
    directoryPath.startsWith(COMMAND_READING_DIR) ? [PUBLISHED_RESULT] : [];
  runtime.statSync = (filePath: string): FileStat | null =>
    filePath.startsWith(COMMAND_READING_DIR)
      ? {
          isFile: () => true,
          isDirectory: () => false,
          isSymbolicLink: () => false,
          mtimeMs: NOW.getTime(),
          size: 1,
        }
      : null;
  runtime.readFileSync = (filePath: string): string => {
    if (!filePath.startsWith(COMMAND_READING_DIR)) {
      throw new Error(`unexpected read: ${filePath}`);
    }
    return JSON.stringify({ v: commandReading().version, at: NOW.getTime(), value });
  };
  return runtime;
}

function styledSystemWidgetContext(
  runtime: MockPlatformRuntime = runtimeWithCachedBattery("42%"),
): WidgetRenderContext {
  const ctx = context(runtime);
  return {
    ...ctx,
    config: {
      ...ctx.config,
      color: true,
      theme: { ...BUILTIN_THEMES["catppuccin-mocha"]!, icons: ctx.config.theme.icons },
    },
  };
}

function runLinuxBatteryProbe(batteries: Record<string, Record<string, string>>): string {
  const powerSupplyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-power-supply-"));

  try {
    for (const [battery, attributes] of Object.entries(batteries)) {
      const batteryPath = path.join(powerSupplyRoot, battery);
      fs.mkdirSync(batteryPath);
      for (const [attribute, value] of Object.entries(attributes)) {
        fs.writeFileSync(path.join(batteryPath, attribute), `${value}\n`);
      }
    }

    const probe = LINUX_BATTERY_PROBE.replace("/sys/class/power_supply", powerSupplyRoot);
    const result = Bun.spawnSync(["/bin/sh", "-c", probe], { stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");
    return result.stdout.toString();
  } finally {
    fs.rmSync(powerSupplyRoot, { recursive: true, force: true });
  }
}

describe("System and Hardware Widgets", () => {
  test("renderBatteryWidget renders a cached real reading with charging state", () => {
    const runtime = runtimeWithCachedBattery("42%+");

    expect(renderWidget({ type: "battery" }, context(runtime))).toBe("󰁹 42%+");
  });

  test("Linux battery probe weights multiple batteries by energy", () => {
    const result = runLinuxBatteryProbe({
      BAT0: { capacity: "20", energy_now: "18000", energy_full: "90000", status: "Discharging" },
      BAT1: { capacity: "90", energy_now: "9000", energy_full: "10000", status: "Charging" },
    });

    expect(result).toBe("27%+\n");
  });

  test("Linux battery probe falls back to charge weighting", () => {
    const result = runLinuxBatteryProbe({
      BAT0: { capacity: "20", charge_now: "18000", charge_full: "90000", status: "Discharging" },
      BAT1: { capacity: "90", charge_now: "9000", charge_full: "10000", status: "Charging" },
    });

    expect(result).toBe("27%+\n");
  });

  test("Linux battery probe falls back to capacity when devices use different unit families", () => {
    const result = runLinuxBatteryProbe({
      BAT0: { capacity: "20", energy_now: "18000", energy_full: "90000", status: "Discharging" },
      BAT1: { capacity: "90", charge_now: "9000", charge_full: "10000", status: "Charging" },
    });

    expect(result).toBe("20%+\n");
  });

  test("Linux battery probe preserves a single battery reading", () => {
    const result = runLinuxBatteryProbe({
      BAT0: { capacity: "43", energy_now: "42500", energy_full: "100000", status: "Charging" },
    });

    expect(result).toBe("43%+\n");
  });

  test("Linux battery probe renders empty when no battery is present", () => {
    expect(runLinuxBatteryProbe({})).toBe("");
  });

  test("Linux battery probe preserves single-battery capacity when energy_full is zero", () => {
    const result = runLinuxBatteryProbe({
      BAT0: { capacity: "42", energy_now: "42000", energy_full: "0", status: "Unknown" },
    });

    expect(result).toBe("42%\n");
  });

  test("Linux battery probe falls back to the first valid capacity", () => {
    const result = runLinuxBatteryProbe({
      BAT0: { capacity: "not-a-number", status: "Discharging" },
      BAT1: { capacity: "73", status: "Charging" },
    });

    expect(result).toBe("73%+\n");
  });

  test("Linux battery probe falls back to capacity when a device cannot be weighted", () => {
    const result = runLinuxBatteryProbe({
      BAT0: { capacity: "60", energy_now: "50000", energy_full: "100000", status: "Discharging" },
      BAT1: { capacity: "90", status: "Charging" },
    });

    expect(result).toBe("60%+\n");
  });

  test("Linux battery probe clamps an over-full aggregate", () => {
    const result = runLinuxBatteryProbe({
      BAT0: { capacity: "100", energy_now: "101", energy_full: "100", status: "Charging" },
      BAT1: { capacity: "100", energy_now: "101", energy_full: "100", status: "Discharging" },
    });

    expect(result).toBe("");
  });

  test("renderBatteryWidget rejects cached readings outside 0-100", () => {
    expect(renderWidget({ type: "battery" }, context(runtimeWithCachedBattery("101%")))).toBe("");
    expect(renderWidget({ type: "battery" }, context(runtimeWithCachedBattery("999%+")))).toBe("");
  });

  test("renderBatteryWidget renders empty when a probe finds no battery hardware", () => {
    const runtime = runtimeWithCachedBattery("");

    expect(renderWidget({ type: "battery" }, context(runtime))).toBe("");
  });

  test("renderBatteryWidget renders empty when a failed probe leaves no reading", () => {
    const runtime = runtimeWithCachedBattery("pmset failed");

    expect(renderWidget({ type: "battery" }, context(runtime))).toBe("");
  });

  test("renderBatteryWidget renders empty on a cold cache and starts a detached refresh", () => {
    const runtime = new MockPlatformRuntime();
    runtime.setNow(NOW);
    runtime.setArgv(["bun", "/app/src/main.ts", "statusline"]);

    expect(renderWidget({ type: "battery" }, context(runtime))).toBe("");
    const spawn = runtime.getBackgroundSpawns();
    expect(spawn).toHaveLength(1);
    // The refresh is this binary running the internal command, not a shell wrapper.
    expect(spawn[0]?.slice(0, 4)).toEqual(["bun", "/app/src/main.ts", "__refresh", "command"]);
  });

  test("renderBatteryWidget never executes a subprocess on repeated cached renders", () => {
    const runtime = runtimeWithCachedBattery("73%");

    for (let render = 0; render < 5; render += 1) {
      expect(renderWidget({ type: "battery" }, context(runtime))).toBe("󰁹 73%");
    }
    expect(runtime.getExecCalls()).toHaveLength(0);
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);
  });

  test("renderSystemLoadWidget returns formatted 1m load", () => {
    const runtime = new MockPlatformRuntime();
    (runtime as any).loadAverage = () => [3.25, 2, 1];
    const ctx = context(runtime);

    const rendered = renderWidget({ type: "system_load" }, ctx);
    expect(rendered).toContain("ld:3.25");
  });

  test("battery and host_info use every active icon pack", () => {
    const expectedIcons: Record<IconPackName, { battery: string; host: string }> = {
      nerdfonts: { battery: "󰁹 ", host: "󰒋 " },
      unicode: { battery: "▰ ", host: "⌂ " },
      emoji: { battery: "🔋 ", host: "🖥️ " },
      ascii: { battery: "[bat] ", host: "[host] " },
      none: { battery: "", host: "" },
    };
    const hostname = "injected-host";

    for (const pack of Object.keys(expectedIcons) as Array<IconPackName>) {
      const runtime = runtimeWithCachedBattery("42%");
      (runtime as any).hostname = () => hostname;
      const expected = expectedIcons[pack];
      const battery = renderWidget({ type: "battery" }, context(runtime, pack));
      const host = renderWidget({ type: "host_info" }, context(runtime, pack));

      expect(battery).toBe(`${expected.battery}42%`);
      expect(host).toBe(`${expected.host}${hostname}`);
      expect(battery).not.toContain("undefined");
      expect(host).not.toContain("undefined");
    }

    expect(`${ICON_PACKS.nerdfonts.battery}${ICON_PACKS.nerdfonts.host}`).not.toMatch(
      /\p{Extended_Pictographic}/u,
    );
  });

  test("system_load and host_info default to their theme detail colour", () => {
    const ctx = styledSystemWidgetContext();
    const { detail, muted } = ctx.config.theme;

    for (const type of ["system_load", "host_info"]) {
      const style = spanStyles(renderWidgetSpans({ type }, ctx))[0];
      expect(style?.fg).toBe(detail);
      expect(style?.fg).not.toBe(muted);
    }
  });
});
