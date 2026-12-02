/**
 * Entry point for the agent-statusbar CLI. It exports nothing.
 *
 * @remarks
 * When this module is the process entry point it runs `runCli` against the runtime argv and sets
 * `process.exitCode`. The check is at the bottom of this file and covers both `bun run
 * src/main.ts` and the compiled `dist/agent-statusbar` binary. Code that wants a symbol imports it from
 * the module that owns it: `runCli` from `./commands`, `version` from `./commands/version`, and
 * `ProviderRegistry` from the providers directory.
 */
import { getDefaultPlatformRuntime } from "./platform/platformRuntime";
import { runCli } from "./commands";

// This file's imports are the module graph every process evaluates before it dispatches, so they
// stop at the dispatcher. Each command, `statusline` included, loads its own module only when it
// is dispatched, which keeps the provider registry and the render graph off `--version`,
// `help` and `__refresh`.
const isBunMain = import.meta.main;
const mainRuntime = getDefaultPlatformRuntime();
const mainArgv = mainRuntime.argv();

if (isBunMain) {
  // oxlint-disable-next-line unicorn/prefer-top-level-await -- a top-level await in the entry module would hold its evaluation open for the whole command
  void runCli(mainArgv.slice(2), { runtime: mainRuntime }).then((code) => {
    process.exitCode = code;
  });
}
