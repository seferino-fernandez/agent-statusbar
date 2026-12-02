import type { PlatformRuntime } from "../platform/platformRuntime";

/**
 * One command invocation. A command writes through `writers(ctx)` (`src/commands/report.ts`), never
 * through `stdout` or `stderr` directly.
 */
export interface CommandContext {
  args: Array<string>;
  runtime: PlatformRuntime;
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  stdin?: NodeJS.ReadableStream;
}

export interface CliCommand {
  /** One-line summary `help` prints next to the command's canonical name. */
  readonly description?: string;
  /**
   * This command's synopsis after `agent-statusbar `, without the global usage prefix. `--help` falls
   * back to the canonical name the command was registered under.
   */
  readonly usage?: string;
  execute(ctx: CommandContext): Promise<number> | number;
}
