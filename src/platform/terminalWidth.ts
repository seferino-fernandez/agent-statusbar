/**
 * Render width resolution: how wide the terminal is, and how much of it a row may draw.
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
 *
 * Claude Code draws its own spacing beside the status line and cuts a longer row with `…`, so a row
 * must stay {@link CLAUDE_COLUMNS_INSET} columns short of its `COLUMNS`. Only that step is inset:
 * every other answer is a width the row was asked to fill. The status line's `padding` setting
 * takes a further two columns per unit, which Claude Code does not report and no answer allows for.
 */

import { getDefaultPlatformRuntime } from "./platformRuntime";
import type { PlatformRuntime } from "./platformRuntime";

/** Standard default terminal width for degradation calculation */
export const STANDARD_TERMINAL_WIDTH = 80;

/**
 * Columns Claude Code keeps for its own spacing, out of the `COLUMNS` it passes
 * (https://code.claude.com/docs/en/statusline, "Size output to the terminal").
 */
export const CLAUDE_COLUMNS_INSET = 4;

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

export interface RenderWidth {
  /** The terminal's columns, which select a breakpoint: an author writes `min_width` for these. */
  readonly terminal: number;
  /** The columns a row may fill, never more than `terminal`. */
  readonly drawable: number;
}

/**
 * Resolve both widths in the order above. `columnsInset` is what the agent that set `COLUMNS` keeps
 * of it for itself: {@link CLAUDE_COLUMNS_INSET} for Claude Code, none by default.
 */
export function resolveRenderWidth(
  payloadWidth?: number,
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
  columnsInset = 0,
): RenderWidth {
  const requested = usable(payloadWidth) ?? usable(runtime.env("AGENT_STATUSBAR_COLUMNS"));
  if (requested !== null) {
    return { terminal: requested, drawable: requested };
  }

  const fromColumns = usable(runtime.env("COLUMNS"));
  if (fromColumns !== null) {
    return { terminal: fromColumns, drawable: Math.max(1, fromColumns - columnsInset) };
  }

  const fallback = usable(runtime.terminalColumns()) ?? STANDARD_TERMINAL_WIDTH;
  return { terminal: fallback, drawable: fallback };
}
