import fs from "node:fs";
import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import { errorCode, errorMessage } from "../platform/primitives";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { visibleControlEscapes } from "../text/sanitize";
import type { CliCommand, CommandContext } from "./types";

export interface CliDeps {
  stdin?: NodeJS.ReadableStream;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  runtime?: PlatformRuntime;
}

const STDOUT_DESCRIPTOR = 1;
const STDERR_DESCRIPTOR = 2;

/** Set once a stdout write has failed with `EPIPE`: the reader is gone for the whole process. */
let stdoutClosed = false;
/** Set once a write to descriptor 1 met `EAGAIN`: every later one goes through `process.stdout`. */
let stdoutStreamed = false;
/** Set once a write to descriptor 2 met `EAGAIN`: every later one goes through `process.stderr`. */
let stderrStreamed = false;
/** True once any of the three above is, so a write that needs none of them tests one boolean. */
let divertedOrClosed = false;

/**
 * Write to a standard descriptor without materializing Node's stream compatibility layer.
 *
 * `process.stdout.write` is the obvious spelling and the expensive one: the first touch of that
 * global builds Bun's Node stream shim, measured at 2.0 ms against a 7.5 ms floor for a process
 * whose entire job is to print one status line. `node:fs` is already on the render path, so
 * writing the descriptor directly costs 0.2 ms instead, and while every write stays on that path
 * it is synchronous, so nothing is left buffered for an exit that may not flush it.
 *
 * The loop is what makes that safe: `writeSync` reports a short write rather than retrying, so a
 * chunk larger than the pipe buffer needs its remainder written. `EAGAIN` is the one failure a
 * caller cannot fix - a non-blocking descriptor whose buffer is full - and waiting for it is
 * exactly the service Node's stream provides, so that rare write pays for the shim and the
 * common one does not. The stream holds what it has not yet written, so once descriptor 1 or 2
 * has fallen back to it, every later write to that descriptor goes to the same stream for the
 * rest of the process: a direct write could otherwise land ahead of bytes still queued there.
 * The process must then end by draining rather than by `process.exit`, as `main.ts` does: it
 * only sets `process.exitCode` (`src/main.ts isBunMain`).
 *
 * `EPIPE` on stdout means the reader has gone, as `agent-statusbar preview | head -1` does after one
 * line. That is not the command failing, and a `set -o pipefail` script must not fail on it, so
 * the write is dropped, every later stdout write is dropped with it, and the command's own exit
 * code stands. Once stdout is on its stream, that `EPIPE` arrives later as the stream's `error`
 * event, so the first fallback attaches one listener that treats it the same way: it marks stdout
 * closed and swallows the error. Any other stdout stream error is rethrown from that listener and
 * surfaces as it would with no listener at all.
 *
 * A successful write costs one extra boolean test and nothing else. stderr keeps throwing, and
 * its stream gets no listener, so a stderr stream error is not swallowed either: nothing has been
 * decided for a vanished diagnostic reader.
 */
export function writeDescriptor(descriptor: number, chunk: string): void {
  if (divertedOrClosed && writeDiverted(descriptor, chunk)) {
    return;
  }
  const bytes = Buffer.from(chunk, "utf8");
  let written = 0;

  while (written < bytes.length) {
    try {
      written += fs.writeSync(descriptor, bytes, written, bytes.length - written);
    } catch (error) {
      const code = errorCode(error);
      if (code === "EPIPE" && descriptor === STDOUT_DESCRIPTOR) {
        stdoutClosed = true;
        divertedOrClosed = true;
        return;
      }
      if (code !== "EAGAIN") {
        throw error;
      }
      divertToStream(descriptor, bytes.subarray(written));
      return;
    }
  }
}

/** Handle a write to a descriptor already closed or on its stream; `false` sends it to `writeSync`. */
function writeDiverted(descriptor: number, chunk: string): boolean {
  if (descriptor === STDOUT_DESCRIPTOR) {
    if (stdoutClosed) {
      return true;
    }
    if (!stdoutStreamed) {
      return false;
    }
    process.stdout.write(chunk);
    return true;
  }
  if (stderrStreamed) {
    process.stderr.write(chunk);
    return true;
  }
  return false;
}

/** Hand the rest of a blocked write to the stream that can wait, and keep that descriptor there. */
function divertToStream(descriptor: number, rest: Uint8Array): void {
  if (descriptor === STDOUT_DESCRIPTOR) {
    stdoutStreamed = true;
    divertedOrClosed = true;
    process.stdout.on("error", onStdoutStreamError);
    process.stdout.write(rest);
    return;
  }
  stderrStreamed = true;
  divertedOrClosed = true;
  process.stderr.write(rest);
}

/** The stream form of the synchronous `EPIPE` rule; every other stdout stream error still throws. */
function onStdoutStreamError(error: NodeJS.ErrnoException): void {
  if (error.code !== "EPIPE") {
    throw error;
  }
  stdoutClosed = true;
}

const defaultStdout = (chunk: string): void => {
  writeDescriptor(STDOUT_DESCRIPTOR, chunk);
};

const defaultStderr = (chunk: string): void => {
  writeDescriptor(STDERR_DESCRIPTOR, chunk);
};

/**
 * One canonical, registration-order record per command, never per alias. `registerLazy()` pushes
 * one of these, in addition to whatever keys it adds to the alias keyspace, so this list stays the
 * single place that can answer "what are the real commands" without walking `commands` and
 * guessing which of its keys are canonical.
 */
interface CommandRegistration {
  name: string;
  hidden: boolean;
}

/** What every key, canonical or alias, maps to: the command's one registration and its factory. */
interface CommandEntry {
  registration: CommandRegistration;
  factory: () => Promise<CliCommand>;
}

/** Whether an argument asks for the command's own usage rather than for the command to run. */
const isHelpFlag = (argument: string): boolean => argument === "--help" || argument === "-h";

/**
 * The command table. Each command's canonical name, aliases and hidden flag are stated once, at
 * its `registerLazy` call, and nowhere else: a command object carries only what it runs and what
 * `help` prints about it.
 */
export class CliDispatcher {
  private commands = new Map<string, CommandEntry>();
  private registrations: Array<CommandRegistration> = [];

  public registerLazy(
    name: string,
    factory: () => Promise<CliCommand>,
    aliases?: Array<string>,
    hidden = false,
  ): void {
    const entry: CommandEntry = { registration: { name, hidden }, factory };
    this.commands.set(name, entry);
    this.registrations.push(entry.registration);
    if (aliases) {
      for (const alias of aliases) {
        this.commands.set(alias, entry);
      }
    }
  }

  /** Canonical commands in registration order, aliases excluded. Never invokes a lazy factory. */
  public listCommands(): ReadonlyArray<CommandRegistration> {
    return this.registrations;
  }

  /** Resolves a canonical name or alias to its command instance, invoking its factory. */
  public async resolve(name: string): Promise<CliCommand | undefined> {
    return await this.commands.get(name)?.factory();
  }

  /**
   * The single producer of the global bracketed usage line. `dispatch`'s unknown-command message
   * and `HelpCommand` both read this instead of hand-authoring their own copy, so neither can
   * drift from the other or from what is actually registered.
   */
  public usageLine(): string {
    const names = this.registrations.filter((r) => !r.hidden).map((r) => r.name);
    return `usage: agent-statusbar [${names.join("|")}]`;
  }

  public async dispatch(args: Array<string>, deps: CliDeps = {}): Promise<number> {
    const runtime = deps.runtime ?? getDefaultPlatformRuntime();
    const stdout = deps.stdout ?? defaultStdout;
    const stderr = deps.stderr ?? defaultStderr;
    // Commands write through `report` (`src/commands/report.ts`), which escapes every value. The
    // dispatcher's own lines escape theirs with `visibleControlEscapes` directly: importing
    // `report.ts` here would put a command module on the entry graph.

    const commandName = args[0] ?? "statusline";
    const commandEntry = this.commands.get(commandName);

    if (!commandEntry) {
      stderr(`${visibleControlEscapes(this.usageLine())}\n`);
      return 2;
    }

    const { registration } = commandEntry;
    const command = await commandEntry.factory();

    const subcommandArgs = args.slice(1);

    // `<command> --help` is answered here, once, rather than by each command's own parser: a
    // command that never learned the flag would otherwise reject it as an unknown argument, or
    // worse, run. The command is not executed and stdin is not read. Hidden commands are internal
    // handoffs with no usage to show, so they keep their own argument handling.
    if (subcommandArgs.some(isHelpFlag) && !registration.hidden) {
      stdout(
        `usage: agent-statusbar ${visibleControlEscapes(command.usage ?? registration.name)}\n`,
      );
      if (command.description) {
        stdout(`\n${visibleControlEscapes(command.description)}\n`);
      }
      return 0;
    }

    const ctx: CommandContext = {
      args: subcommandArgs,
      runtime,
      stdout,
      stderr,
      stdin: deps.stdin,
    };

    try {
      return await command.execute(ctx);
    } catch (error) {
      stderr(`error: ${visibleControlEscapes(errorMessage(error))}\n`);
      return 1;
    }
  }
}
