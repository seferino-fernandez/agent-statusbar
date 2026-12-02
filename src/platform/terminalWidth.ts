/**
 * Terminal width resolution.
 *
 * Antigravity sends `terminal_width` on every payload frame; Claude Code's statusline payload has
 * no such field, so a Claude render answers at step 3, from the `COLUMNS` Claude Code passes.
 *
 * Resolution order, first usable value wins:
 *   1. `payload.terminal_width`      - Antigravity only
 *   2. `AGENT_STATUSBAR_COLUMNS`           - explicit override (mirrors AGENT_STATUSBAR_GIT_BRANCH); how tests
 *                                      and `preview` force a Claude render's width
 *   3. `COLUMNS`                     - Claude Code, since 2.1.153
 *   4. attached stdout columns       - only when stdout is a terminal: a hand-run
 *                                      `agent-statusbar statusline < payload`
 *   5. 80                            - give up
 *
 * Claude Code has passed `COLUMNS` since 2.1.153, set from its own stdout and only when that stdout
 * is a terminal. An older Claude, or one launched with a non-terminal stdout, sends no `COLUMNS`,
 * and its render falls to 80 columns. That is the accepted trade-off for having no probe of the
 * controlling terminal, which would cost every render that reached it and need a persisted entry
 * shared by every terminal on the account, wrong whenever two terminals differ in width. The
 * resolver reads only what it is handed, the payload, the environment and an attached stdout. It
 * persists nothing and spawns no subprocess.
 */

import { getDefaultPlatformRuntime } from "./platformRuntime";
import type { PlatformRuntime } from "./platformRuntime";

/** Standard default terminal width for degradation calculation */
export const STANDARD_TERMINAL_WIDTH = 80;

/** Largest width we treat as real; guards against nonsense from a malformed source. */
const MAX_PLAUSIBLE_WIDTH = 1000;

const POSITIVE_DECIMAL_INT = /^[0-9]+$/;

function usable(value: unknown): number | null {
  let n: number;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!POSITIVE_DECIMAL_INT.test(trimmed)) {
      return null;
    }
    n = Number(trimmed);
  } else if (typeof value === "number") {
    n = value;
  } else {
    return null;
  }
  if (!Number.isFinite(n)) {
    return null;
  }
  const width = Math.trunc(n);
  if (width <= 0 || width > MAX_PLAUSIBLE_WIDTH) {
    return null;
  }
  return width;
}

export function resolveTerminalWidth(
  payloadWidth?: number,
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): number {
  const fromPayload = usable(payloadWidth);
  if (fromPayload !== null) {
    return fromPayload;
  }

  const fromOverride = usable(runtime.env("AGENT_STATUSBAR_COLUMNS"));
  if (fromOverride !== null) {
    return fromOverride;
  }

  const fromColumns = usable(runtime.env("COLUMNS"));
  if (fromColumns !== null) {
    return fromColumns;
  }

  const fromStdout = usable(runtime.terminalColumns());
  if (fromStdout !== null) {
    return fromStdout;
  }

  return STANDARD_TERMINAL_WIDTH;
}
