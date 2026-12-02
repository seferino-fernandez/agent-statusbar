/**
 * Generates the oversized-record fixtures that `just perf-oversized` hands to `perf-breakdown`
 * to measure the transcript cursor's pruning path. The perf-compare fixture has no line near the
 * scan budget, so only these exercise a record the cursor streams through its pruner.
 *
 * Usage: `bun scripts/perf/oversized-transcript.ts <empty dir> <repo root>`. It writes, into that
 * directory only:
 *
 * - `string-heavy.jsonl`: a few ordinary records, then one assistant Write call whose
 *   `input.content` is one string of at least {@link OVERSIZED_SHAPE_BYTES}, with `message.usage`
 *   after the content and `timestamp` after the message, then its result and a later record.
 *   Cutting its strings brings it well under the budget.
 * - `structure-heavy.jsonl`: a few ordinary records and a Read call, then consecutive user
 *   `tool_result` records of about 72 KB each, at least {@link OVERSIZED_SHAPE_BYTES} in all, each
 *   a small message and a `timestamp` followed by a `toolUseResult.structuredPatch` of strings
 *   under 100 bytes. Cutting strings saves nothing there, so every one of them freezes.
 * - `string-heavy.json` and `structure-heavy.json`: `testdata/bench/claude-payload.json` with
 *   `transcript_path` naming the generated transcript and `cwd` and every `workspace` path naming
 *   the repo root, so a tree built by `git archive` and the checkout measure the same paths.
 *
 * The output is a pure function of the two paths: no clock and no randomness. It is never
 * committed.
 */

import fs from "node:fs";
import path from "node:path";

/** The least number of oversized-record bytes each shape carries. */
export const OVERSIZED_SHAPE_BYTES = 4 * 1024 * 1024;

const PAYLOAD_TEMPLATE = path.resolve(import.meta.dir, "../../testdata/bench/claude-payload.json");

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

const jsonl = (records: Array<unknown>) =>
  records.map((record) => `${JSON.stringify(record)}\n`).join("");

/** The ordinary records each transcript opens with. */
function openingRecords(): Array<unknown> {
  return [
    { type: "permission-mode", permissionMode: "acceptEdits" },
    { type: "user", timestamp: at(1), message: { role: "user", content: "Generate the fixture." } },
    {
      type: "assistant",
      timestamp: at(2),
      message: {
        id: "msg_opening",
        role: "assistant",
        content: [{ type: "text", text: "Writing it now." }],
        usage: { input_tokens: 1200, output_tokens: 40 },
      },
    },
  ];
}

/** A file body of at least `bytes` bytes, as lines, so its JSON string is full of escapes. */
function fileBody(bytes: number): string {
  const lines: Array<string> = [];
  let length = 0;
  for (let line = 0; length < bytes; line++) {
    const text = `export const line${line} = "generated line ${line}"; // \tpadding\n`;
    lines.push(text);
    length += text.length;
  }
  return lines.join("");
}

function stringHeavy(): string {
  return jsonl([
    ...openingRecords(),
    {
      parentUuid: "opening",
      type: "assistant",
      message: {
        id: "msg_write",
        type: "message",
        role: "assistant",
        model: "claude-opus-4-6",
        content: [
          {
            type: "tool_use",
            id: "write-1",
            name: "Write",
            input: { file_path: "/work/generated.ts", content: fileBody(OVERSIZED_SHAPE_BYTES) },
          },
        ],
        usage: { input_tokens: 2400, output_tokens: 90_000, cache_read_input_tokens: 18_000 },
      },
      uuid: "write",
      timestamp: at(3),
    },
    {
      type: "user",
      timestamp: at(4),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "write-1" }] },
    },
    {
      type: "assistant",
      timestamp: at(5),
      message: { content: [{ type: "text", text: "Done." }] },
    },
  ]);
}

/** One `tool_result` record of about 72 KB whose bulk is short strings. */
function patchResult(index: number) {
  return {
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "read-1" }] },
    timestamp: at(10 + index),
    toolUseResult: {
      structuredPatch: Array.from(
        { length: 1100 },
        (_, line) => `@@ result ${index} line ${line}: ${"+".repeat(40)}`,
      ),
    },
  };
}

function structureHeavy(): string {
  const records: Array<unknown> = [
    ...openingRecords(),
    {
      type: "assistant",
      timestamp: at(3),
      message: {
        content: [
          { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "/work/a.ts" } },
        ],
      },
    },
  ];
  let oversized = 0;
  for (let index = 0; oversized < OVERSIZED_SHAPE_BYTES; index++) {
    const record = patchResult(index);
    oversized += Buffer.byteLength(JSON.stringify(record));
    records.push(record);
  }
  return jsonl(records);
}

/** The status-line payload pointing at `transcriptPath`, with every working path at `repoRoot`. */
function payload(template: string, transcriptPath: string, repoRoot: string): string {
  const parsed = JSON.parse(template) as {
    transcript_path?: string;
    cwd?: string;
    workspace?: Record<string, unknown>;
  };
  parsed.transcript_path = transcriptPath;
  parsed.cwd = repoRoot;
  const workspace = parsed.workspace ?? {};
  for (const key of Object.keys(workspace)) {
    workspace[key] = repoRoot;
  }
  const text = `${JSON.stringify(parsed, null, 2)}\n`;
  if (text.includes("{{REPO}}")) {
    throw new Error("the payload template left a {{REPO}} behind");
  }
  return text;
}

/** File contents by file name. */
interface OversizedFixtures {
  [file: string]: string;
}

/**
 * Every file the generator writes into `outputDir`, by name, given the payload template's text.
 * Pure: the same arguments always give the same contents.
 */
export function buildOversizedFixtures(
  outputDir: string,
  repoRoot: string,
  payloadTemplate: string,
): OversizedFixtures {
  const files: OversizedFixtures = {
    "string-heavy.jsonl": stringHeavy(),
    "structure-heavy.jsonl": structureHeavy(),
  };
  for (const shape of ["string-heavy", "structure-heavy"]) {
    const transcriptPath = path.join(outputDir, `${shape}.jsonl`);
    files[`${shape}.json`] = payload(payloadTemplate, transcriptPath, repoRoot);
  }
  return files;
}

function main(): number {
  const [outputArgument, repoArgument] = process.argv.slice(2);
  if (!outputArgument || !repoArgument) {
    console.error("Usage: bun scripts/perf/oversized-transcript.ts <empty dir> <repo root>");
    return 2;
  }
  const outputDir = path.resolve(outputArgument);
  if (!fs.statSync(outputDir, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`Not a directory: ${outputDir}`);
    return 2;
  }
  if (fs.readdirSync(outputDir).length > 0) {
    console.error(`Refusing to write into a directory that is not empty: ${outputDir}`);
    return 2;
  }
  const files = buildOversizedFixtures(
    outputDir,
    path.resolve(repoArgument),
    fs.readFileSync(PAYLOAD_TEMPLATE, "utf8"),
  );
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(outputDir, name), content);
    console.log(`${name}  ${Buffer.byteLength(content).toLocaleString("en-US")} bytes`);
  }
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
