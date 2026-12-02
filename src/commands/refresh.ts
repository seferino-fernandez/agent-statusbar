import type { PlatformRuntime } from "../platform/platformRuntime";
import { READINGS } from "../readings/registry";
import type { FencedReadingName, ReadingStore } from "../readings/registry";
import { createReadingStore } from "../readings/store";
import type { CliCommand, CommandContext } from "./types";

/** What one entry of the table does once its module is resolved: run this handoff, or refuse it. */
type HandoffRunner = (
  store: ReadingStore,
  runtime: PlatformRuntime,
  handoff: { input: unknown; generation: string; owner: string },
) => Promise<boolean>;

/**
 * The shape of the refresh child's table: one lazily resolved runner per declared fenced reading.
 *
 * A `Record` over `FencedReadingName`, so it is total: a fenced reading the store declares and a
 * table of this type omits is a type error, not a refresh that exits 2 forever.
 */
type HandoffTable = Readonly<Record<FencedReadingName, () => Promise<HandoffRunner>>>;

/**
 * Every reading a detached child may be asked to refresh, behind one dynamic import each.
 *
 * The table is lazy for the same reason the dispatcher is: naming a reading here must not drag
 * its module, and everything that module imports, onto the render graph. A statusline render
 * dispatches `statusline`, never `__refresh`, so no `import()` below it ever resolves there.
 *
 * Each entry closes over its own definition rather than returning it, because a definition is
 * generic in its value and input types and the store's `runHandoff` needs both to stay bound to
 * each other. Erasing them to `unknown` at the table boundary would lose exactly that.
 */
const RUNNERS: HandoffTable = {
  [READINGS.command.name]: async () => {
    const { commandReading } = await import("../widgets/commandRunner");
    return (store, _runtime, handoff) => store.runHandoff(commandReading(), handoff);
  },
  [READINGS.gitStatus.name]: async () => {
    const { gitStatusReading } = await import("../workspace/gitStatus");
    return (store, runtime, handoff) => store.runHandoff(gitStatusReading(runtime), handoff);
  },
};

/**
 * The receiver for `ReadingStore`'s detached handoff: `__refresh <name> --input <json>
 * --generation <n> --owner <uuid>`.
 *
 * Nothing here trusts its own argv. The name has to be a reading this build knows, the input has
 * to be JSON, and the generation and owner are re-verified against the entry the *input* resolves
 * to, so a forged, replayed or superseded handoff finds no current claim and collects nothing.
 * That check belongs to the store (`runHandoff`), which is why this command does no more than
 * parse argv and hand it over.
 */
export class RefreshCommand implements CliCommand {
  async execute(ctx: CommandContext): Promise<number> {
    const name = ctx.args[0];
    const serializedInput = valueAfter(ctx.args, "--input");
    const generation = valueAfter(ctx.args, "--generation");
    const owner = valueAfter(ctx.args, "--owner");
    if (!name || !serializedInput || !generation || !owner) {
      return 2;
    }
    if (!isFencedReadingName(name)) {
      return 2;
    }

    let input: unknown;
    try {
      input = JSON.parse(serializedInput);
    } catch {
      return 2;
    }

    const runHandoff = await RUNNERS[name]();
    const store = createReadingStore(ctx.runtime, ctx.runtime.now());
    return (await runHandoff(store, ctx.runtime, { input, generation, owner })) ? 0 : 1;
  }
}

function isFencedReadingName(name: string): name is FencedReadingName {
  return Object.hasOwn(RUNNERS, name);
}

function valueAfter(args: ReadonlyArray<string>, flag: string): string | undefined {
  const index = args.indexOf(flag);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value === "" ? undefined : value;
}
