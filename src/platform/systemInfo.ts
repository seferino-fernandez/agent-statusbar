import fs from "node:fs";
import type os from "node:os";

type NodeOs = typeof os;

let loadedOs: NodeOs | undefined;

/** Load optional OS probes only when a caller actually needs one. */
function nodeOs(): NodeOs {
  // oxlint-disable-next-line typescript/no-require-imports -- a synchronous lazy load keeps node:os off the status line's cold start; import() is asynchronous
  loadedOs ??= require("node:os") as NodeOs;
  return loadedOs;
}

export function systemHomedir(): string {
  return nodeOs().homedir();
}

export function systemHostname(): string {
  return nodeOs().hostname();
}

export function systemLoadAverage(): Array<number> {
  return nodeOs().loadavg();
}

/**
 * Whether a descriptor could be a terminal, cheaply enough to ask before every render.
 *
 * This exists to keep `process.stdout.columns` off the render path when it cannot answer. Reading
 * that property builds Bun's Node stream shim, measured at 1.878 ms, and in the Claude Code
 * statusline stdout is a pipe, so the whole 1.878 ms buys an `undefined`. An `fstat` on the raw
 * descriptor settles the same question in 0.009 ms, and `node:fs` is already loaded here because
 * the command dispatcher writes its output through `writeSync`.
 *
 * The obvious probe would be `tty.isatty`, which answers exactly rather than conservatively. It is
 * the wrong one: it needs Node's tty module, and loading that costs 1.687 ms, which is the expense
 * this is trying to avoid in the first place.
 *
 * "May" is the honest word. Every terminal is a character device, so a `false` here is proof the
 * descriptor has no width and the guard can never suppress a real one. The converse does not hold:
 * `/dev/null` is a character device too, so redirecting there passes the guard and pays for a
 * `columns` that turns out to be `undefined` anyway. That asymmetry is the right way round, since
 * the cost of a false positive is time and the cost of a false negative would be a wrong width.
 *
 * A closed or stolen descriptor fails the `fstat` outright, and that reads as "not a terminal" for
 * the same reason the rest of this module treats failure as absence: a descriptor we cannot stat is
 * not one we can measure a window on.
 */
export function descriptorMayBeTerminal(descriptor: number): boolean {
  try {
    return fs.fstatSync(descriptor).isCharacterDevice();
  } catch {
    return false;
  }
}
