import { diagnoseInstallation, uninstallInstallation } from "../../src/install/installer";
import type { DiagnosticCheck, InstallAdapter, UninstallResult } from "../../src/install/types";
import { BunRuntimeAdapter, withRuntime } from "../../src/platform/platformRuntime";
import type { PlatformRuntime } from "../../src/platform/platformRuntime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";

/**
 * `adapter`'s settings check, as the whole-install diagnosis through `runtime` reports it, without
 * the hints its owner attaches: those are pinned by "the installation engine" tests in
 * `test/install/installer.test.ts` and by doctor's output tests.
 */
export async function settingsCheckOf(
  adapter: InstallAdapter,
  runtime: PlatformRuntime,
): Promise<DiagnosticCheck> {
  const check = (await diagnoseInstallation(runtime)).checks.find(
    ({ name }) => name === adapter.checkName,
  );
  if (check === undefined) {
    throw new Error(`the diagnosis has no ${adapter.checkName} check`);
  }
  const settings = { ...check };
  delete settings.hints;
  return settings;
}

/** Claude's `disableAllHooks` check from the whole-install diagnosis, or `null` when it has none. */
export async function hooksCheckOf(runtime: PlatformRuntime): Promise<DiagnosticCheck | null> {
  const checks = (await diagnoseInstallation(runtime)).checks;
  return checks.find(({ name }) => name === "Claude Code Hooks") ?? null;
}

/** `adapter`'s share of the whole-install uninstall through `runtime`. */
export async function uninstallOf(
  adapter: InstallAdapter,
  runtime: PlatformRuntime,
): Promise<UninstallResult> {
  const result = (await uninstallInstallation(runtime)).adapters.find(
    ({ agent }) => agent === adapter.agent,
  );
  if (result === undefined) {
    throw new Error(`the uninstall has no ${adapter.agent} result`);
  }
  return result;
}

/**
 * The real adapter with `CLAUDE_CONFIG_DIR` unset, so Claude's settings follow the home each test
 * gives it and never the directory the host's environment names.
 */
export function hostRuntime(): PlatformRuntime {
  const base = new BunRuntimeAdapter();
  return withRuntime(base, {
    env: (name) => (name === "CLAUDE_CONFIG_DIR" ? undefined : base.env(name)),
  });
}

/** A fake build's bytes, not valid UTF-8 (`0xff 0xfe 0x00`), told apart by `label`. */
export function mockBuild(label: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0xff, 0xfe, 0x00]),
    Buffer.from(label),
  ]);
}

/** Where {@link compiledMockRuntime} puts the build it runs from. */
export const MOCK_BUILD_PATH = "/build/dist/agent-statusbar";

/**
 * A mock runtime that is a compiled agent-statusbar at {@link MOCK_BUILD_PATH}, holding `bytes`, with
 * `home` as its home directory, so `setup` stages instead of refusing as it does from source.
 */
export function compiledMockRuntime(
  home = "/test-home",
  bytes: Uint8Array = mockBuild("A"),
  options: ConstructorParameters<typeof MockPlatformRuntime>[0] = {},
): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime(options);
  runtime.homedir = () => home;
  runtime.writeFileBytesSync(MOCK_BUILD_PATH, bytes, { mode: 0o755 });
  runtime.setCompiledExecutablePath(MOCK_BUILD_PATH);
  return runtime;
}

/** Make `runtime` a compiled agent-statusbar running {@link mockBuild} `label`, so setup stages. */
export function compiled(runtime: MockPlatformRuntime, label = "A"): MockPlatformRuntime {
  runtime.writeFileBytesSync(MOCK_BUILD_PATH, mockBuild(label), { mode: 0o755 });
  runtime.setCompiledExecutablePath(MOCK_BUILD_PATH);
  return runtime;
}
