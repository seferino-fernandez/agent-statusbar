/**
 * The synthetic Claude Code session `agent-statusbar preview --agent=claude` renders, and the sample
 * account it renders as.
 *
 * A Claude row is mostly transcript: `tools`, `agents`, `todos`, `session_name` and
 * `execution_mode` all come from the scanner in `src/session/claudeTranscript.ts`, and none of them
 * draws anything without one. Preview therefore needs a transcript to render, and it cannot use a
 * real one: a user's transcript is the most private file the tool ever touches, and benchmark
 * fixtures do not exist beside an installed binary.
 *
 * So the transcript is hand-authored here, as bytes, and served to the scanner through the preview
 * overlay (`createPreviewRuntime` in `src/commands/preview/index.ts`). Everything downstream of
 * these bytes is the ordinary render path: the real scanner parses them, the real collectors take
 * the reading, and the real widgets format it. Nothing here is a rendered value; the fixture ends
 * at the JSONL.
 *
 * Every timestamp is written at a deliberate offset from {@link PREVIEW_RENDER_TIME}, because
 * widgets measure against "now": `src/widgets/catalog/agents.ts agentElapsed` uses
 * `agent.endTime ?? now` for a still-running agent, and the scanner derives throughput from the
 * gaps between these records. With the clock pinned and the offsets fixed, two renders produce the
 * same bytes.
 */

import { PREVIEW_RENDER_TIME } from "./clock";

/** The preview clock, in epoch seconds, so payload timestamps can be written as offsets from it. */
const PREVIEW_CLOCK_EPOCH_SECONDS = PREVIEW_RENDER_TIME.getTime() / 1000;

/**
 * Where the fixture claims to live.
 *
 * The scanner resolves the path it is given (`src/session/transcriptCursor.ts scanTranscript`), so
 * this must already be absolute and normalized: `path.resolve` has to leave it alone or the served
 * path and the read path stop matching. It is deliberately not under any home, cache or project directory: the
 * overlay matches it by exact string equality, so the only file it can ever shadow is this one.
 */
export const PREVIEW_CLAUDE_TRANSCRIPT_PATH =
  "/agent-statusbar-preview/claude-preview-session.jsonl";

/**
 * The transcript itself, as authored JSONL.
 *
 * Written as records rather than a blob so each line is legible and the scanner's inputs are
 * visible: tool_use/tool_result pairs feed `tools`, `Agent` blocks feed `agents`, `TaskCreate`
 * (with the id its result assigns) and `TaskUpdate` feed `todos`, the `custom-title` record feeds
 * `session_name`, the `permission-mode` record feeds `execution_mode`, `Skill` feeds `skills`, the
 * `mcp__` tool name prefix feeds `mcp`, `compact_boundary` feeds `compactions`, and the assistant `usage`
 * blocks feed `cache` and `token_speed`.
 */
const PREVIEW_CLAUDE_TRANSCRIPT_LINES: ReadonlyArray<string> = [
  '{"type":"summary","slug":"preview-fixture-session","timestamp":"2026-08-10T11:52:00.000Z"}',
  '{"type":"custom-title","customTitle":"Preview Session","timestamp":"2026-08-10T11:52:01.000Z"}',
  '{"type":"permission-mode","permissionMode":"acceptEdits","timestamp":"2026-08-10T11:52:02.000Z"}',
  '{"type":"user","timestamp":"2026-08-10T11:52:03.000Z","message":{"content":"Render a Claude row in preview."}}',
  '{"type":"assistant","timestamp":"2026-08-10T11:52:10.000Z","message":{"id":"m01","usage":{"input_tokens":1840,"output_tokens":260,"cache_creation_input_tokens":12480,"cache_read_input_tokens":41200},"content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"src/commands/preview/index.ts"}}]}}',
  '{"type":"user","timestamp":"2026-08-10T11:52:14.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"t1"}]}}',
  '{"type":"assistant","timestamp":"2026-08-10T11:53:02.000Z","message":{"id":"m02","usage":{"input_tokens":940,"output_tokens":410,"cache_creation_input_tokens":3200,"cache_read_input_tokens":56800},"content":[{"type":"tool_use","id":"t2","name":"Read","input":{"file_path":"src/providers/registry.ts"}},{"type":"tool_use","id":"t3","name":"Grep","input":{"pattern":"readFileSync"}}]}}',
  '{"type":"user","timestamp":"2026-08-10T11:53:41.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"t2"},{"type":"tool_result","tool_use_id":"t3","is_error":true}]}}',
  '{"type":"assistant","timestamp":"2026-08-10T11:54:20.000Z","message":{"id":"m03","usage":{"input_tokens":720,"output_tokens":530,"cache_creation_input_tokens":2048,"cache_read_input_tokens":64100},"content":[{"type":"tool_use","id":"t5","name":"Skill","input":{"skill":"tdd"}},{"type":"tool_use","id":"t6","name":"mcp__context7__resolve-library-id","input":{"libraryName":"bun"}}]}}',
  '{"type":"user","timestamp":"2026-08-10T11:55:06.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"t5"},{"type":"tool_result","tool_use_id":"t6"}]}}',
  '{"type":"assistant","timestamp":"2026-08-10T11:56:00.000Z","message":{"id":"m04","usage":{"input_tokens":510,"output_tokens":220,"cache_creation_input_tokens":1024,"cache_read_input_tokens":72600},"content":[{"type":"tool_use","id":"t7_create_0","name":"TaskCreate","input":{"subject":"Add the --agent flag","description":"Add the --agent flag"}},{"type":"tool_use","id":"t7_create_1","name":"TaskCreate","input":{"subject":"Author the synthetic transcript","description":"Author the synthetic transcript"}},{"type":"tool_use","id":"t7_create_2","name":"TaskCreate","input":{"subject":"Serve it through the overlay","description":"Serve it through the overlay"}},{"type":"tool_use","id":"t7_create_3","name":"TaskCreate","input":{"subject":"Document the --agent flag","description":"Document the --agent flag"}}]}}',
  '{"type":"user","timestamp":"2026-08-10T11:56:00.000Z","toolUseResult":{"task":{"id":"1","subject":"Add the --agent flag"}},"message":{"content":[{"type":"tool_result","tool_use_id":"t7_create_0","content":"Task #1 created successfully: Add the --agent flag"}]}}',
  '{"type":"user","timestamp":"2026-08-10T11:56:00.000Z","toolUseResult":{"task":{"id":"2","subject":"Author the synthetic transcript"}},"message":{"content":[{"type":"tool_result","tool_use_id":"t7_create_1","content":"Task #2 created successfully: Author the synthetic transcript"}]}}',
  '{"type":"user","timestamp":"2026-08-10T11:56:00.000Z","toolUseResult":{"task":{"id":"3","subject":"Serve it through the overlay"}},"message":{"content":[{"type":"tool_result","tool_use_id":"t7_create_2","content":"Task #3 created successfully: Serve it through the overlay"}]}}',
  '{"type":"user","timestamp":"2026-08-10T11:56:00.000Z","toolUseResult":{"task":{"id":"4","subject":"Document the --agent flag"}},"message":{"content":[{"type":"tool_result","tool_use_id":"t7_create_3","content":"Task #4 created successfully: Document the --agent flag"}]}}',
  '{"type":"assistant","timestamp":"2026-08-10T11:56:00.000Z","message":{"content":[{"type":"tool_use","id":"t7","name":"TaskUpdate","input":{"taskId":"1","status":"completed"}},{"type":"tool_use","id":"t7_update_1","name":"TaskUpdate","input":{"taskId":"2","status":"completed"}},{"type":"tool_use","id":"t7_update_2","name":"TaskUpdate","input":{"taskId":"3","status":"in_progress"}}]}}',
  '{"type":"user","timestamp":"2026-08-10T11:56:02.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"t7"}]}}',
  '{"type":"assistant","timestamp":"2026-08-10T11:56:20.000Z","message":{"id":"m05","usage":{"input_tokens":460,"output_tokens":240,"cache_creation_input_tokens":1024,"cache_read_input_tokens":74800},"content":[{"type":"tool_use","id":"a1","name":"Agent","input":{"subagent_type":"Explore","description":"Trace the collector"}}]}}',
  '{"type":"user","timestamp":"2026-08-10T11:57:04.000Z","toolUseResult":{"resolvedModel":"claude-haiku-4-5-20251001"},"message":{"content":[{"type":"tool_result","tool_use_id":"a1"}]}}',
  '{"type":"system","subtype":"compact_boundary","timestamp":"2026-08-10T11:57:10.000Z"}',
  '{"type":"assistant","timestamp":"2026-08-10T11:57:15.000Z","message":{"id":"m06","usage":{"input_tokens":390,"output_tokens":260,"cache_creation_input_tokens":9600,"cache_read_input_tokens":18400},"content":[{"type":"tool_use","id":"a2","name":"Agent","input":{"subagent_type":"code-reviewer","description":"Review the overlay","model":"claude-opus-4-6"}}]}}',
  '{"type":"assistant","timestamp":"2026-08-10T11:57:50.000Z","message":{"id":"m07","usage":{"input_tokens":420,"output_tokens":610,"cache_creation_input_tokens":2048,"cache_read_input_tokens":21600},"content":[{"type":"tool_use","id":"t8","name":"Edit","input":{"file_path":"src/commands/preview/index.ts"}},{"type":"tool_use","id":"t9","name":"Edit","input":{"file_path":"test/commands/preview.test.ts"}}]}}',
  '{"type":"user","timestamp":"2026-08-10T11:58:18.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"t8"},{"type":"tool_result","tool_use_id":"t9"}]}}',
  '{"type":"assistant","timestamp":"2026-08-10T11:58:30.000Z","message":{"id":"m08","usage":{"input_tokens":360,"output_tokens":170,"cache_creation_input_tokens":1024,"cache_read_input_tokens":25400},"content":[{"type":"tool_use","id":"t10","name":"Bash","input":{"command":"just verify"}}]}}',
];

/** The fixture's bytes, exactly as the scanner reads them. */
export const PREVIEW_CLAUDE_TRANSCRIPT_BYTES: Uint8Array = Buffer.from(
  `${PREVIEW_CLAUDE_TRANSCRIPT_LINES.join("\n")}\n`,
  "utf8",
);

/**
 * The fixture's modification time, as a fixed offset from the preview clock.
 *
 * The scanner pairs size with mtime to decide whether a cached scan may be resumed
 * (`src/session/transcriptCursor.ts couldBeAppendOf`). Preview never reaches that cache (the
 * reading store's root is hidden), but the stat must still be a coherent one, and a wall-clock mtime would make it the one
 * part of the render that changes every second. This is the last record's timestamp.
 */
export const PREVIEW_CLAUDE_TRANSCRIPT_MTIME_MS = Date.parse("2026-08-10T11:58:30.000Z");

/**
 * The Claude configuration directory preview claims, in place of the user's.
 *
 * The `auth` widget's account comes from `getAuthInfo` (`src/providers/auth.ts`), which reads
 * `ANTHROPIC_API_KEY`, then `.claude.json` in `CLAUDE_CONFIG_DIR` or the home directory: the live
 * Claude Code configuration, holding the user's real email, plan and tier. Preview must show none
 * of that, so the overlay answers `CLAUDE_CONFIG_DIR` with this directory whatever the real
 * environment says, and `getConfigPath` derives {@link PREVIEW_CLAUDE_ACCOUNT_PATH} from it. It is
 * absolute and normalized for the same reason the transcript path is: `getConfigPath` resolves it
 * against the working directory, and `path.resolve` has to leave it alone or the derived path stops
 * matching. Being absolute, it also resolves when the real runtime reports no home directory. It
 * sits under the same invented root as the transcript, which nothing in this project creates.
 */
export const PREVIEW_CLAUDE_CONFIG_DIR = "/agent-statusbar-preview/claude";

/**
 * Where the sample account claims to live: the `.claude.json` inside
 * {@link PREVIEW_CLAUDE_CONFIG_DIR}, which `getConfigPath` derives from it.
 *
 * What it shadows: `/agent-statusbar-preview/claude/.claude.json`, and only that: the overlay matches it
 * by exact string equality, as it does the transcript path, and only in `readFileSync`, the one
 * method `getAuthInfo` reads through. The real `~/.claude.json` is never shadowed; it is never
 * asked for, because the overlay's `CLAUDE_CONFIG_DIR` keeps `getAuthInfo` from deriving
 * its path.
 */
export const PREVIEW_CLAUDE_ACCOUNT_PATH = `${PREVIEW_CLAUDE_CONFIG_DIR}/.claude.json`;

/**
 * The sample account, as the JSON text of a Claude configuration holding only `oauthAccount`.
 *
 * Every value is plainly invented and stable: an address under the reserved `.invalid` TLD, so it
 * can never be anyone's, and the plan and tier spellings `getAuthInfo` turns into `Claude Max` and
 * `5x`. There is no `displayName`: with an email present `getAuthInfo` would ignore it, and a
 * field that renders nothing is not added here to look complete. Everything downstream of these
 * bytes (parsing, sanitizing, the email cap, the plan and tier spelling) is the ordinary path.
 */
export const PREVIEW_CLAUDE_ACCOUNT_JSON: string = JSON.stringify({
  oauthAccount: {
    emailAddress: "preview@agent-statusbar.invalid",
    organizationType: "claude_max",
    organizationRateLimitTier: "default_claude_max_5x",
  },
});

/**
 * The status-line payload Claude Code would have written for that session.
 *
 * The shape of `testdata/bench/claude-payload.json`, a payload authored as bench data for the perf
 * tools (its paths are placeholders that `fillPlaceholders` (`scripts/perf/fill-placeholders.ts`)
 * fills), without its `prompt_cache` and `session_name`. With no `session_name`, that widget is
 * forced to derive its text from the transcript rather than being handed it. `execution_mode` is
 * not omitted: neither payload has such a key, because Claude Code does not send one; the
 * transcript's `permission-mode` records are the only source that widget has.
 *
 * Nothing is invented. Fields Claude Code does not send (`vcs`, for instance) are not added
 * here to make a widget light up.
 */
export function claudePreviewPayload(transcriptPath: string): string {
  return JSON.stringify({
    session_id: "preview-claude-001",
    transcript_path: transcriptPath,
    cwd: "/agent-statusbar-preview",
    workspace: {
      current_dir: "/agent-statusbar-preview/agent-statusbar",
      project_dir: "/agent-statusbar-preview/agent-statusbar",
    },
    model: { id: "claude-opus-4-6", display_name: "Claude Opus 4.6" },
    version: "2.1.225",
    output_style: { name: "default" },
    cost: {
      total_cost_usd: 1.8472,
      total_duration_ms: 510_000,
      total_api_duration_ms: 189_400,
      total_lines_added: 286,
      total_lines_removed: 74,
    },
    context_window: {
      total_input_tokens: 417_820,
      total_output_tokens: 18_246,
      context_window_size: 1_000_000,
      used_percentage: 42,
      current_usage: {
        input_tokens: 82_310,
        output_tokens: 2154,
        cache_creation_input_tokens: 4096,
        cache_read_input_tokens: 331_410,
      },
    },
    // Epoch seconds at fixed offsets from the pinned preview clock: +2h and +3d.
    rate_limits: {
      five_hour: { used_percentage: 38.4, resets_at: PREVIEW_CLOCK_EPOCH_SECONDS + 2 * 3600 },
      seven_day: { used_percentage: 17.2, resets_at: PREVIEW_CLOCK_EPOCH_SECONDS + 3 * 86_400 },
    },
    effort: { level: "high" },
    fast_mode: false,
    thinking: { enabled: true },
  });
}
