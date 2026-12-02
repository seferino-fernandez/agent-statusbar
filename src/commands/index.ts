import { CliDispatcher } from "./dispatcher";
import type { CliDeps } from "./dispatcher";

export * from "./types";
export * from "./dispatcher";

/**
 * Builds the process dispatcher. Every command, `statusline` included, is registered as a lazy
 * factory whose `await import(...)` only resolves, and only pulls its module and whatever it
 * transitively imports into the process, once that command is actually dispatched. An empty argv
 * still runs `statusline`: the dispatcher defaults the command name, not the registration.
 *
 * So the only modules under `src/commands/` that the entry point loads before dispatch are this
 * file, `dispatcher.ts` and `types.ts`. A non-render command such as `--version`, `help` or
 * `__refresh` evaluates neither the provider registry nor any command module except the one
 * dispatched, and a `statusline` render evaluates `statusline.ts` and the render graph behind it
 * but no other command module and not `src/install/installer.ts`. The "statusline module graph"
 * block in `test/commands/commands.test.ts` pins both shapes.
 */
export function createDefaultDispatcher(): CliDispatcher {
  const dispatcher = new CliDispatcher();
  dispatcher.registerLazy("statusline", async () => {
    const { StatuslineCommand } = await import("./statusline");
    return new StatuslineCommand();
  });
  dispatcher.registerLazy("agent-panel", async () => {
    const { AgentPanelCommand } = await import("./agentPanel");
    return new AgentPanelCommand();
  });
  dispatcher.registerLazy("setup", async () => {
    const { SetupCommand } = await import("./setup");
    return new SetupCommand();
  });
  dispatcher.registerLazy("uninstall", async () => {
    const { UninstallCommand } = await import("./uninstall");
    return new UninstallCommand();
  });
  dispatcher.registerLazy("config", async () => {
    const { ConfigCommand } = await import("./config");
    return new ConfigCommand();
  });
  dispatcher.registerLazy(
    "version",
    async () => {
      const { VersionCommand } = await import("./version");
      return new VersionCommand();
    },
    ["-v", "--version"],
  );
  dispatcher.registerLazy(
    "help",
    async () => {
      const { HelpCommand } = await import("./help");
      return new HelpCommand(dispatcher);
    },
    ["-h", "--help"],
  );
  dispatcher.registerLazy("preview", async () => {
    const { PreviewCommand } = await import("./preview");
    return new PreviewCommand();
  });
  dispatcher.registerLazy("doctor", async () => {
    const { DoctorCommand } = await import("./doctor");
    return new DoctorCommand();
  });
  dispatcher.registerLazy("legend", async () => {
    const { LegendCommand } = await import("./legend");
    return new LegendCommand();
  });
  dispatcher.registerLazy(
    "__refresh",
    async () => {
      const { RefreshCommand } = await import("./refresh");
      return new RefreshCommand();
    },
    undefined,
    true,
  );
  return dispatcher;
}

let defaultDispatcher: CliDispatcher | undefined;

/**
 * Run one agent-statusbar command and resolve to the exit code it earned.
 *
 * @remarks
 * A failing command is not a rejected promise. The dispatcher catches whatever the command throws,
 * writes an `error:` line carrying that message to the stderr sink, and resolves to `1`, so a
 * caller can await this without a try/catch and read the number instead.
 *
 * The one case that does escape is construction: every command is registered lazily and its
 * factory is invoked outside that catch, so a factory that throws propagates to the caller. Every
 * factory {@link createDefaultDispatcher} registers is a module import and a constructor call.
 *
 * The dispatcher is built by {@link createDefaultDispatcher} on the first call and reused after
 * that, so importing this module builds nothing.
 *
 * Output is pushed to the `stdout` and `stderr` callbacks on `deps`, defaulting to synchronous
 * writes of descriptors 1 and 2 rather than to `process.stdout`, whose Node stream shim costs
 * more to build than a render costs to produce. A descriptor whose non-blocking write would block
 * falls back to `process.stdout` or `process.stderr` instead, and stays on that stream for the
 * rest of the process so its output keeps its order. Nothing is returned as text, so a caller that
 * wants to capture output must supply those callbacks. `deps` is read, never mutated.
 *
 * @param args - The command and its arguments, with the executable and script path already
 * stripped. An empty array runs `statusline`.
 * @param deps - Sinks and overrides for the streams and runtime. Every field is optional.
 * @returns `2` when `args[0]` names no known command, in which case a usage line has been written
 * to stderr; `1` when the command threw; otherwise the code the command itself returned.
 */
export async function runCli(args: Array<string>, deps: CliDeps = {}): Promise<number> {
  defaultDispatcher ??= createDefaultDispatcher();
  return defaultDispatcher.dispatch(args, deps);
}
