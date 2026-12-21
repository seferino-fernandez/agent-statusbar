/**
 * The synthetic Antigravity session `agent-statusbar preview --agent=antigravity` renders.
 *
 * Like the Claude fixture (`./claudeFixture.ts`), this pairs the status-line payload with a
 * compact synthetic `transcript.jsonl` served through `createPreviewRuntime`
 * (`src/commands/preview/index.ts`), so `tools`, `todos`, `skills`, `mcp`, `compactions`, and
 * session-scope `cache` preview through the real Antigravity transcript scanner.
 */

import { PREVIEW_RENDER_TIME } from "./clock";

const FIVE_HOUR_RESET_ISO = new Date(PREVIEW_RENDER_TIME.getTime() + 2 * 3_600_000).toISOString();
const WEEKLY_RESET_ISO = new Date(
  PREVIEW_RENDER_TIME.getTime() + (2 * 86_400 + 4 * 3600) * 1000,
).toISOString();

/** Where the synthetic Antigravity transcript claims to live. */
export const PREVIEW_ANTIGRAVITY_TRANSCRIPT_PATH =
  "/agent-statusbar-preview/antigravity-preview-session.jsonl";

const PREVIEW_ANTIGRAVITY_TRANSCRIPT_LINES: ReadonlyArray<string> = [
  '{"step_index":1,"type":"USER_INPUT","created_at":"2026-08-10T11:54:00.000Z","content":"Preview an Antigravity session."}',
  '{"step_index":2,"type":"PLANNER_RESPONSE","created_at":"2026-08-10T11:54:10.000Z","model":"gemini-4-neon-high","input_tokens":18400,"output_tokens":420,"cache_read_tokens":41200,"tool_calls":[{"name":"read_file","args":{"Path":"\\"src/providers/antigravity.ts\\""}},{"name":"read_file","args":{"Path":"\\"/home/user/.agents/skills/tdd/SKILL.md\\""}}]}',
  '{"step_index":3,"type":"GENERIC","status":"DONE","created_at":"2026-08-10T11:54:12.000Z","content":"ok"}',
  '{"step_index":4,"type":"GENERIC","status":"DONE","created_at":"2026-08-10T11:54:12.000Z","content":"ok"}',
  '{"step_index":5,"type":"PLANNER_RESPONSE","created_at":"2026-08-10T11:55:00.000Z","model":"gemini-4-neon-high","input_tokens":12600,"output_tokens":380,"cache_read_tokens":58400,"tool_calls":[{"name":"update_steps","args":{"steps":"[{\\"title\\":\\"Audit Antigravity 1.6.1 changes\\",\\"status\\":\\"done\\"},{\\"title\\":\\"Update transcript scanner\\",\\"status\\":\\"in_progress\\"},{\\"title\\":\\"Run verify gate\\",\\"status\\":\\"pending\\"}]"}},{"name":"call_mcp_tool","args":{"ServerName":"\\"context7\\"","ToolName":"\\"resolve-library-id\\""}}]}',
  '{"step_index":6,"type":"GENERIC","status":"DONE","created_at":"2026-08-10T11:55:02.000Z","content":"OK"}',
  '{"step_index":7,"type":"GENERIC","status":"DONE","created_at":"2026-08-10T11:55:02.000Z","content":"ok"}',
  '{"step_index":8,"type":"CHECKPOINT","created_at":"2026-08-10T11:56:00.000Z","input_tokens":120000,"output_tokens":1200,"cache_read_tokens":60000,"content":"# Resuming from a compaction"}',
  '{"step_index":9,"type":"PLANNER_RESPONSE","created_at":"2026-08-10T11:57:00.000Z","model":"gemini-4-neon-high","input_tokens":8200,"output_tokens":290,"cache_read_tokens":19600,"tool_calls":[{"name":"edit_file","args":{"Path":"\\"src/session/antigravityTranscript.ts\\""}},{"name":"run_command","args":{"CommandLine":"\\"bun run verify\\"","WaitMsBeforeAsync":"5000"}}]}',
  '{"step_index":10,"type":"GENERIC","status":"DONE","created_at":"2026-08-10T11:57:02.000Z","content":"ok"}',
];

/** The synthetic Antigravity transcript's bytes, exactly as the scanner reads them. */
export const PREVIEW_ANTIGRAVITY_TRANSCRIPT_BYTES: Uint8Array = Buffer.from(
  `${PREVIEW_ANTIGRAVITY_TRANSCRIPT_LINES.join("\n")}\n`,
  "utf8",
);

/** The last record's timestamp, so `statSync` reports a deterministic mtime. */
export const PREVIEW_ANTIGRAVITY_TRANSCRIPT_MTIME_MS = Date.parse("2026-08-10T11:57:02.000Z");

/**
 * The status-line payload an Antigravity session would have written, at `width` columns.
 *
 * `terminal_width` forces the row's width, first in `resolveTerminalWidth`'s resolution order, so
 * `preview --agent=antigravity --width=N` renders at exactly N.
 */
export function antigravityPreviewPayload(
  width: number,
  transcriptPath: string = PREVIEW_ANTIGRAVITY_TRANSCRIPT_PATH,
): string {
  return JSON.stringify({
    product: "antigravity",
    cwd: "/agent-statusbar-preview",
    session_id: "preview-sess-001",
    conversation_id: "preview-sess-001",
    conversation_title: "Preview Session",
    transcript_path: transcriptPath,
    version: "1.6.1",
    model: { id: "gemini-4-neon-high", display_name: "Gemini Neon (High)", effort: "high" },
    workspace: {
      current_dir: "/agent-statusbar-preview/agent-statusbar",
      project_dir: "/agent-statusbar-preview/agent-statusbar",
    },
    context_window: {
      total_input_tokens: 125_000,
      total_output_tokens: 5000,
      context_window_size: 1_048_576,
      used_percentage: 11.92,
      remaining_percentage: 88.08,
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
    cost: {
      total_usd: 0.42,
      subagent_usd: 0.08,
      estimated: true,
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
