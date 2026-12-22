/**
 * Deterministically generate a representative session transcript JSONL for local performance
 * benchmarks (`benchmark.sh`, `perf-compare.sh`, `perf-breakdown.ts`): ~120 KiB as Claude Code logs
 * it, or with `--antigravity` ~96 KiB as Antigravity's compact transcript does.
 *
 * Both exceed `TRANSCRIPT_SCAN_BUDGET_BYTES` (64 KiB) so cold renders exercise the bounded scanner.
 * They are generated on demand, so the repository carries no fixture of that size.
 *
 * Usage: `bun scripts/perf/bench-transcript.ts [--antigravity] [output path]`
 */

import fs from "node:fs";

const BASE_MS = Date.parse("2026-08-08T15:00:00.000Z");
const MODEL = "claude-opus-4-6";

/**
 * The checkout the recorded session worked in. A constant, so the transcript is the same bytes
 * whichever checkout generates it; the scanner reads a path only as a tool's display target.
 */
const SESSION_ROOT = "/workspace/agent-statusbar";

/**
 * Review passes after the opening, most of the transcript: ten records each, and five more in
 * the first.
 */
const REVIEW_PASSES = 43;

const SAMPLE_FILES = [
  "src/commands/statusline.ts",
  "src/config/engine.ts",
  "src/providers/claude.ts",
  "src/readings/store.ts",
  "src/session/claudeTranscript.ts",
  "src/statusline/layout.ts",
  "src/widgets/catalog/context.ts",
  "src/workspace/gitStatus.ts",
] as const;

const SAMPLE_COMMANDS = [
  "bun test test/providers/registry.test.ts",
  "bun test test/session/claudeTranscript.test.ts",
  "git diff --stat -- src/session src/readings",
  "bun run typecheck && bun run lint",
] as const;

/** The item at `index`, counting round the list again once past its end. */
function cycled<T>(items: readonly [T, ...Array<T>], index: number): T {
  return items[index % items.length] ?? items[0];
}

type TaskStatus = "in_progress" | "completed";

interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/**
 * Writes one session's records in the shapes Claude Code logs them, a second apart. Each method is
 * one thing a session does; what the scanner makes of it is noted where that is not obvious.
 */
class SessionRecorder {
  readonly #lines: Array<string> = [];
  #replies = 0;
  #calls = 0;
  #tasks = 0;

  #record(type: string, fields: Record<string, unknown>): void {
    const timestamp = new Date(BASE_MS + this.#lines.length * 1000).toISOString();
    this.#lines.push(JSON.stringify({ type, timestamp, ...fields }));
  }

  #call(...calls: Array<ToolCall>): void {
    this.#record("assistant", {
      message: { content: calls.map((call) => ({ type: "tool_use", ...call })) },
    });
  }

  #result(
    toolUseId: string,
    content: string,
    extra: { isError?: boolean; toolUseResult?: Record<string, unknown> } = {},
  ): void {
    const failure = extra.isError ? { is_error: true } : {};
    this.#record("user", {
      ...(extra.toolUseResult ? { toolUseResult: extra.toolUseResult } : {}),
      message: {
        content: [{ type: "tool_result", tool_use_id: toolUseId, ...failure, content }],
      },
    });
  }

  #nextCall(name: string, input: Record<string, unknown>): ToolCall {
    this.#calls += 1;
    return { id: `tool_${String(this.#calls).padStart(3, "0")}`, name, input };
  }

  /** The session's name, as `/rename` records it. */
  title(customTitle: string): void {
    this.#record("custom-title", { customTitle });
  }

  /** What the user typed: string content, with no blocks for the scanner to walk. */
  prompt(text: string): void {
    this.#record("user", { message: { content: text } });
  }

  /** The assistant's prose. Only these records report usage, each under its own message id. */
  reply(text: string): void {
    this.#replies += 1;
    const turn = this.#replies;
    this.#record("assistant", {
      message: {
        id: `msg_${String(turn).padStart(3, "0")}`,
        model: MODEL,
        usage: {
          input_tokens: 12_000 + turn * 380,
          output_tokens: 320 + turn * 47,
          cache_creation_input_tokens: turn % 5 === 1 ? 1024 : 0,
          cache_read_input_tokens: 8000 + turn * 390,
        },
        content: [{ type: "text", text }],
      },
    });
  }

  /** A tool call and the result that completes it. */
  tool(name: string, input: Record<string, unknown>, output: string, isError = false): void {
    const call = this.#nextCall(name, input);
    this.#call(call);
    this.#result(call.id, output, { isError });
  }

  /** A tool call no result answers, which the scanner keeps as running. */
  toolLeftRunning(name: string, input: Record<string, unknown>): void {
    this.#call(this.#nextCall(name, input));
  }

  read(file: string, output: string): void {
    this.tool("Read", { file_path: `${SESSION_ROOT}/${file}` }, output);
  }

  edit(file: string, oldString: string, newString: string): void {
    const input = {
      file_path: `${SESSION_ROOT}/${file}`,
      old_string: oldString,
      new_string: newString,
    };
    this.tool("Edit", input, `Updated ${file}`);
  }

  write(file: string, content: string, output: string): void {
    this.tool("Write", { file_path: `${SESSION_ROOT}/${file}`, content }, output);
  }

  grep(pattern: string, directory: string, output: string): void {
    this.tool("Grep", { pattern, path: `${SESSION_ROOT}/${directory}` }, output);
  }

  bash(command: string, output: string): void {
    this.tool("Bash", { command }, output);
  }

  /**
   * One message creating every task, then a result per task. Each result carries the id Claude
   * Code assigned, the only thing a later update can name the task by.
   */
  createTasks(subjects: ReadonlyArray<string>): void {
    const calls = subjects.map((subject) =>
      this.#nextCall("TaskCreate", { subject, description: subject }),
    );
    this.#call(...calls);
    for (const [index, call] of calls.entries()) {
      this.#tasks += 1;
      const task = { id: String(this.#tasks), subject: subjects[index] };
      this.#result(call.id, `Task #${task.id} created successfully: ${task.subject}`, {
        toolUseResult: { task },
      });
    }
  }

  /**
   * One message updating each named task, with one result. The scanner reads an update off the
   * call itself, so the result only closes the turn.
   */
  updateTasks(updates: ReadonlyArray<readonly [taskId: number, status: TaskStatus]>): void {
    const calls = updates.map(([taskId, status]) =>
      this.#nextCall("TaskUpdate", { taskId: String(taskId), status }),
    );
    this.#call(...calls);
    const changes = updates.map(([taskId, status]) => `#${taskId} ${status}`).join(", ");
    for (const answered of calls.slice(0, 1)) {
      this.#result(
        answered.id,
        `Task list updated in this turn, with these changes applied: ${changes}.`,
      );
    }
  }

  /** The marker both /compact and auto-compaction leave. */
  compact(postTokens: number): void {
    this.#record("system", { subtype: "compact_boundary", compactMetadata: { postTokens } });
  }

  /** A subagent that ran to its result, which reports the model it resolved to. */
  subagent(type: string, description: string, resolvedModel: string, output: string): void {
    const call = this.#nextCall("Agent", { subagent_type: type, description });
    this.#call(call);
    this.#result(call.id, output, { toolUseResult: { resolvedModel } });
  }

  transcript(): string {
    return `${this.#lines.join("\n")}\n`;
  }
}

/**
 * The opening: the records a session writes rarely, among ordinary turns. It ends well inside the
 * first scan budget, so a cold render folds a task batch, a compaction, a failed MCP call and a
 * call left running.
 */
function recordOpening(session: SessionRecorder): void {
  session.title("benchmark-session");
  session.prompt(
    "Audit the statusline render path and the transcript scanner for cold-start latency.",
  );
  session.reply(
    "I will read the render entry point and the transcript scanner before I change anything.",
  );
  session.read("src/commands/statusline.ts", "export async function runStatusline(...) ...");
  session.read("src/session/claudeTranscript.ts", "export function scanClaudeTranscript(...) ...");
  session.tool(
    "Glob",
    { pattern: "src/session/transcript*.ts" },
    "src/session/transcriptCursor.ts\nsrc/session/transcriptInterpreter.ts\nsrc/session/transcriptOffsets.ts",
  );
  session.createTasks([
    "Map the cold render path end to end",
    "Bound how much transcript one render scans",
    "Measure cold and warm renders",
    "Run verification",
  ]);
  session.updateTasks([
    [1, "completed"],
    [2, "in_progress"],
  ]);
  session.reply(
    "Every render parses the whole transcript from byte zero. I will keep a cursor between renders and cap what one render reads.",
  );
  session.prompt(
    "Keep the readings deterministic and do not probe the terminal from inside the scanner.",
  );
  session.grep(
    "resolveRenderWidth|COLUMNS",
    "src",
    "src/platform/terminalWidth.ts\nsrc/providers/claude.ts",
  );
  session.edit(
    "src/session/claudeTranscript.ts",
    "readFileSync(transcriptPath)",
    "readFileRangeBytes(transcriptPath, offset, budget)",
  );
  session.reply(
    "The scan now starts at the persisted offset, reads at most one budget and hands only complete records to the fold.",
  );
  session.write(
    "src/session/transcriptCursor.ts",
    "{ offset, fingerprints, partial record }",
    "Wrote 46 lines",
  );
  session.write(
    "test/session/transcriptCursor.test.ts",
    "{ append, truncate, rewrite }",
    "Wrote 24 lines",
  );
  session.reply(
    "The cursor fingerprints the head and the consumed tail, so a truncated or rewritten transcript is scanned again from the start instead of being trusted.",
  );
  session.compact(18_420);
  session.prompt("Please cover a transcript that is rewritten in place as well.");
  session.updateTasks([
    [2, "completed"],
    [3, "in_progress"],
  ]);
  session.bash("bun test test/session/transcriptCursor.test.ts", "12 pass, 0 fail");
  session.reply(
    "A rewrite that keeps the size now misses on the tail fingerprint and restarts the scan.",
  );
  session.read("src/readings/store.ts", "export function createReadingStore(...) ...");
  session.read("src/readings/registry.ts", "export const READINGS = { ... }");
  session.reply(
    "The cursor will persist as a reading of its own, so it shares the store's ownership and expiry rules.",
  );
  session.edit(
    "src/readings/registry.ts",
    "gitStatus: {",
    "transcriptScan: { ... },\n  gitStatus: {",
  );
  session.bash("just verify", "Verification passed");
  session.reply(
    "Cold renders stay inside the budget, warm renders read only appended bytes, and both report the same readings.",
  );
  session.grep("readFileSync\\(transcriptPath", "src", "No matches");
  session.updateTasks([
    [3, "completed"],
    [4, "completed"],
  ]);
  session.reply("I will summarize the measurements and the verification evidence.");
  session.bash(
    "git diff --check && git status --short",
    "Only the scanner, the store declaration and their tests changed",
  );
  session.reply("One last statusline render is still running while I write the summary.");
  session.toolLeftRunning("Bash", {
    command: "bun run build && ./dist/agent-statusbar statusline < payload.json",
  });
  session.prompt("Note what each scenario measured in the contributor guide too.");
  session.reply(
    "I will describe the cold and the warm scenario separately, since they time different work.",
  );
  session.read("CONTRIBUTING.md", "## Performance benchmarking ...");
  session.edit("CONTRIBUTING.md", "measures the render", "measures a cold and a warm render");
  session.reply(
    "The guide now says a cold render scans one budget and a warm render scans what was appended since.",
  );
  session.tool(
    "mcp__filesystem__stat",
    { path: `${SESSION_ROOT}/docs/architecture.md` },
    "MCP server unavailable in this session",
    true,
  );
  session.bash("git diff --check", "No whitespace errors");
}

/**
 * A review pass: a prompt, a reply, a read, a search, a command and a task update. The first pass
 * also creates the second task batch, which its update and every later one address.
 */
function recordReviewPass(session: SessionRecorder, pass: number): void {
  const label = String(pass).padStart(3, "0");
  session.prompt(
    `Review pass ${label}: confirm that the scanner still resumes from its persisted cursor, stays inside its byte budget and reports unchanged readings.`,
  );
  session.reply(
    `I am on review pass ${label}, checking the usage totals, the completed tool calls, the open subagents and the current state of the task list.`,
  );
  session.read(
    cycled(SAMPLE_FILES, pass - 1),
    `Read completed for review pass ${label}; the sampled module still has the shape that the scanner's callers expect of it.`,
  );
  session.grep(
    "transcript|rate_limits|COLUMNS",
    "src",
    `Found the same references for review pass ${label} in the scanner, the provider and the benchmark harness.`,
  );
  session.bash(
    cycled(SAMPLE_COMMANDS, pass - 1),
    `Every check passed for review pass ${label}, with no malformed records and no skipped cases reported.`,
  );
  if (pass === 1) {
    session.createTasks([
      "Validate the full Claude payload",
      "Measure the cold transcript scan",
      "Measure the warm cursor resume",
      "Record the stable numbers",
    ]);
    session.updateTasks([
      [5, "completed"],
      [6, "completed"],
      [7, "in_progress"],
    ]);
  } else {
    session.updateTasks([[7, "in_progress"]]);
  }
}

/** The close: a second compaction, a finished subagent, and a command left running. */
function recordClosing(session: SessionRecorder): void {
  session.reply("The scanner is ready for the final cache and rendering checks.");
  session.prompt("Leave the last command running so the activity row has something live to show.");
  session.edit("scripts/perf/benchmark.sh", "--warmup 3", "--warmup 5");
  session.compact(28_600);
  session.subagent(
    "Explore",
    "Check the scanner's readings",
    "claude-haiku-4-5",
    "Readings confirmed.",
  );
  session.reply("Cold and warm transcript scans can now be measured independently.");
  session.prompt("Run the final benchmark and the verification gate.");
  session.toolLeftRunning("Bash", { command: "just performance && just verify" });
}

/** Build the Claude transcript JSONL (~120 KiB): the same bytes on every call, in every checkout. */
export function buildBenchTranscript(): string {
  const session = new SessionRecorder();
  recordOpening(session);
  for (let pass = 1; pass <= REVIEW_PASSES; pass++) {
    recordReviewPass(session, pass);
  }
  recordClosing(session);
  return session.transcript();
}

/** Steps of the Antigravity session: each is one planner response and its calls' results. */
const ANTIGRAVITY_STEPS = 130;

/** A `tool_calls` entry: Antigravity JSON-encodes every argument value. */
function antigravityCall(name: string, args: Record<string, unknown>) {
  return {
    name,
    args: Object.fromEntries(Object.entries(args).map(([key, arg]) => [key, JSON.stringify(arg)])),
  };
}

/**
 * Build the Antigravity transcript JSONL (~96 KiB): the same bytes on every call. Records take the
 * shapes the header of `src/session/antigravityTranscript.ts` lists, with every argument value
 * JSON-encoded, and among them are each kind the fold reads: files, searches, commands, a failing
 * MCP server, a skill read, the step checklist, and a compaction halfway.
 */
export function buildAntigravityBenchTranscript(): string {
  const lines: Array<string> = [];
  const record = (type: string, fields: Record<string, unknown>): void => {
    const index = lines.length + 1;
    const created = new Date(BASE_MS + index * 1000).toISOString();
    lines.push(JSON.stringify({ step_index: index, type, created_at: created, ...fields }));
  };
  record("USER_INPUT", { content: "Review the status line and fix what you find." });
  for (let step = 1; step <= ANTIGRAVITY_STEPS; step++) {
    const filePath = `${SESSION_ROOT}/${SAMPLE_FILES[step % SAMPLE_FILES.length]}`;
    const calls = [antigravityCall("read_file", { Path: filePath })];
    if (step === 1) {
      calls.push(
        antigravityCall("read_file", { Path: `${SESSION_ROOT}/.agents/skills/tdd/SKILL.md` }),
      );
    }
    if (step % 2 === 0) {
      calls.push(
        antigravityCall("grep_search", { Query: "resolveRenderWidth", SearchPath: SESSION_ROOT }),
      );
    }
    if (step % 3 === 0) {
      calls.push(antigravityCall("run_command", { CommandLine: "bun test test/statusline" }));
    }
    if (step % 10 === 0) {
      calls.push(
        antigravityCall("call_mcp_tool", { ServerName: "filesystem", ToolName: "stat" }),
        antigravityCall("update_steps", {
          steps: ["Read", "Fix", "Verify"].map((title, position) => ({
            title,
            status: step / 45 > position + 1 ? "done" : "in_progress",
          })),
        }),
      );
    }
    record("PLANNER_RESPONSE", {
      model: "gemini-4-neon-medium",
      input_tokens: 1200,
      cache_read_tokens: 48_000,
      output_tokens: 180,
      tool_calls: calls,
    });
    for (const { name } of calls) {
      record("GENERIC", {
        status: name === "call_mcp_tool" ? "ERROR" : "DONE",
        content: `Output of ${name}, cut short as the compact transcript keeps it.`,
      });
    }
    if (step === ANTIGRAVITY_STEPS / 2) {
      record("CHECKPOINT", { content: "# Resuming from a compaction" });
    }
  }
  return `${lines.join("\n")}\n`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const antigravity = args[0] === "--antigravity";
  const [outputPath, ...rest] = antigravity ? args.slice(1) : args;
  if (rest.length > 0) {
    console.error("Usage: bun scripts/perf/bench-transcript.ts [--antigravity] [output path]");
    process.exit(2);
  }
  const content = antigravity ? buildAntigravityBenchTranscript() : buildBenchTranscript();
  if (outputPath) {
    fs.writeFileSync(outputPath, content);
  } else {
    process.stdout.write(content);
  }
}
