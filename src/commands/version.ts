import packageJson from "../../package.json";
import { report, writers } from "./report";
import type { CliCommand, CommandContext } from "./types";

/**
 * The running agent-statusbar version, as printed by `agent-statusbar version`.
 *
 * @remarks
 * Read from `package.json` at module load rather than restated here, so the two cannot drift
 * apart. It is a build-time constant: nothing reads the filesystem or the environment for it.
 */
export const version: string = packageJson.version;

export class VersionCommand implements CliCommand {
  readonly description = "Print the CLI version";
  readonly usage = "version";

  execute(ctx: CommandContext): number {
    writers(ctx).out(report`${version}\n`);
    return 0;
  }
}
