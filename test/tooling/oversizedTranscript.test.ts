import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  buildOversizedFixtures,
  OVERSIZED_SHAPE_BYTES,
} from "../../scripts/perf/oversized-transcript";
import { pruneLine } from "../../src/session/recordPruner";
import { TRANSCRIPT_SCAN_BUDGET_BYTES } from "../../src/session/transcriptCursor";
import { testdata } from "../helpers/fixtures";

/**
 * The oversized-record perf fixtures (`scripts/perf/oversized-transcript.ts`) measure the pruning path
 * only if their records really are oversized, and really take the pruned or the frozen branch.
 */

const TEMPLATE = readFileSync(testdata("bench", "claude-payload.json"), "utf8");
const build = () => buildOversizedFixtures("/fixtures", "/fixed/repo", TEMPLATE);
const fixtures = build();

const oversizedLines = (transcript: string) =>
  transcript.split("\n").filter((line) => Buffer.byteLength(line) > TRANSCRIPT_SCAN_BUDGET_BYTES);

test("the builder is deterministic", () => {
  expect(build()).toEqual(fixtures);
  expect(Object.keys(fixtures).sort()).toEqual([
    "string-heavy.json",
    "string-heavy.jsonl",
    "structure-heavy.json",
    "structure-heavy.jsonl",
  ]);
});

test.each(["string-heavy", "structure-heavy"])(
  "%s carries at least 4 MiB of oversized lines, each valid JSON over the budget",
  (shape) => {
    const lines = oversizedLines(fixtures[`${shape}.jsonl`]!);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect((): unknown => JSON.parse(line)).not.toThrow();
    }
    const bytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line), 0);
    expect(bytes).toBeGreaterThanOrEqual(OVERSIZED_SHAPE_BYTES);
  },
);

test("the string-heavy record prunes to under 8 KiB", () => {
  const [line] = oversizedLines(fixtures["string-heavy.jsonl"]!);
  expect(Buffer.byteLength(pruneLine(line!, TRANSCRIPT_SCAN_BUDGET_BYTES)!)).toBeLessThan(8 * 1024);
});

test("every structure-heavy record freezes near the budget", () => {
  for (const line of oversizedLines(fixtures["structure-heavy.jsonl"]!)) {
    const pruned = pruneLine(line, TRANSCRIPT_SCAN_BUDGET_BYTES)!;
    expect(Buffer.byteLength(pruned)).toBeGreaterThan(TRANSCRIPT_SCAN_BUDGET_BYTES - 1024);
    expect(Buffer.byteLength(pruned)).toBeLessThanOrEqual(TRANSCRIPT_SCAN_BUDGET_BYTES);
  }
});

test("a repo root holding a quote and backslashes lands in every working path as it is", () => {
  const root = '/fixed/a"b\\fc\\';
  const files = buildOversizedFixtures("/fixtures", root, TEMPLATE);
  for (const shape of ["string-heavy", "structure-heavy"]) {
    expect(JSON.parse(files[`${shape}.json`]!)).toEqual(
      expect.objectContaining({
        transcript_path: `/fixtures/${shape}.jsonl`,
        cwd: root,
        workspace: { current_dir: root, project_dir: root },
      }),
    );
  }
});
