import type { CliDispatcher } from "./dispatcher";
import { report, writers } from "./report";
import type { CliCommand, CommandContext } from "./types";

export class HelpCommand implements CliCommand {
  readonly description = "Print command usage";
  readonly usage = "help";

  constructor(private readonly dispatcher: CliDispatcher) {}

  async execute(ctx: CommandContext): Promise<number> {
    const { out } = writers(ctx);
    out(report`${this.dispatcher.usageLine()}\n\n`);

    for (const { name, hidden } of this.dispatcher.listCommands()) {
      if (hidden) {
        continue;
      }
      const command = await this.dispatcher.resolve(name);
      if (!command) {
        continue;
      }
      out(report`${name} — ${String(command.description)}\n`);
      out(report`  agent-statusbar ${String(command.usage)}\n`);
    }

    return 0;
  }
}
