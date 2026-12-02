/**
 * The synthetic Antigravity session `agent-statusbar preview --agent=antigravity` renders.
 *
 * Unlike the Claude row (`./claudeFixture.ts`), an Antigravity row draws everything from its
 * payload, so the payload is the whole fixture: no transcript and no account are served beside it.
 * The one file served for this row, the Antigravity settings behind its MCP count, is a fixed
 * preview value in `createPreviewRuntime`, not session data.
 */

import { PREVIEW_RENDER_TIME } from "./clock";

const FIVE_HOUR_RESET_ISO = new Date(PREVIEW_RENDER_TIME.getTime() + 2 * 3_600_000).toISOString();
const WEEKLY_RESET_ISO = new Date(
  PREVIEW_RENDER_TIME.getTime() + (2 * 86_400 + 4 * 3600) * 1000,
).toISOString();

/**
 * The status-line payload an Antigravity session would have written, at `width` columns.
 *
 * `terminal_width` forces the row's width, first in `resolveTerminalWidth`'s resolution order, so
 * `preview --agent=antigravity --width=N` renders at exactly N.
 */
export function antigravityPreviewPayload(width: number): string {
  return JSON.stringify({
    product: "antigravity",
    cwd: "/agent-statusbar-preview",
    session_id: "preview-sess-001",
    model: { id: "gemini-3.5-flash-medium", display_name: "Gemini 3.5 Flash (Med)" },
    workspace: {
      current_dir: "/agent-statusbar-preview/agent-statusbar",
      project_dir: "/agent-statusbar-preview/agent-statusbar",
    },
    context_window: {
      total_input_tokens: 125_000,
      total_output_tokens: 5000,
      context_window_size: 1_048_576,
      used_percentage: 12.39,
      remaining_percentage: 87.61,
    },
    quota: {
      // The Gemini model's family buckets, so the adapter's real rule binds both windows. Their
      // reset times are future offsets from PREVIEW_RENDER_TIME, so the countdown is deterministic.
      "gemini-5h": {
        remaining_fraction: 0.6,
        reset_time: FIVE_HOUR_RESET_ISO,
      },
      "gemini-weekly": {
        remaining_fraction: 0.16,
        reset_time: WEEKLY_RESET_ISO,
      },
    },
    agent_state: "working",
    cycle_mode: "accept-edits",
    vcs: { type: "git" },
    sandbox: { enabled: true },
    plan_tier: "Google AI Pro",
    subagents: [
      {
        name: "Explore",
        role: "Find every caller of resolveTheme and report file:line",
        status: "running",
      },
    ],
    terminal_width: width,
  });
}
