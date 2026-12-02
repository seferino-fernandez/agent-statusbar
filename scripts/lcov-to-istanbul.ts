/**
 * Converts Bun's lcov coverage into an Istanbul coverage map that `fallow health --coverage` scores.
 *
 * fallow reads Istanbul or V8 coverage, never lcov, and Bun writes only lcov. Bun's lcov also
 * records per-line hits alone (`DA`), with no function (`FN`) or branch (`BRDA`) records. fallow
 * pairs coverage with its functions through `fnMap` entries and scores each one from the statements
 * on its lines, so this script takes the function list from fallow itself and writes one statement
 * per instrumented line.
 *
 * The result is line-granular: a one-line callback counts as covered whenever its line ran, even if
 * the callback never did. Files the coverage run never loads stay absent and keep fallow's estimate.
 *
 * Usage: bun scripts/lcov-to-istanbul.ts [lcov] [output]
 *   lcov    defaults to coverage/lcov.info
 *   output  defaults to coverage/coverage-final.json
 */

import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const DEFAULT_LCOV_PATH = "coverage/lcov.info";
const DEFAULT_OUTPUT_PATH = "coverage/coverage-final.json";

/** One function as `fallow health --format json` reports it; paths are relative to the project root. */
export interface FallowFunction {
  path: string;
  name: string;
  line: number;
  col: number;
  line_count: number;
}

interface Position {
  line: number;
  column: number;
}

interface Range {
  start: Position;
  end: Position;
}

interface FunctionEntry {
  name: string;
  decl: Range;
  loc: Range;
  line: number;
}

/** One file of an Istanbul coverage map. Branch data is always empty because Bun reports none. */
interface FileCoverage {
  path: string;
  statementMap: Record<string, Range>;
  s: Record<string, number>;
  fnMap: Record<string, FunctionEntry>;
  f: Record<string, number>;
  branchMap: Record<string, never>;
  b: Record<string, never>;
}

/** An Istanbul coverage map keyed by absolute file path, the `coverage-final.json` shape. */
interface CoverageMap {
  [file: string]: FileCoverage;
}

/**
 * Reads the per-line hit counts from lcov text, keyed by the `SF` path as written.
 *
 * A line reported twice for one file has its counts summed, which is how lcov merges records.
 */
export function parseLcov(text: string): Map<string, Map<number, number>> {
  const files = new Map<string, Map<number, number>>();
  let hits: Map<number, number> | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      const file = line.slice(3);
      hits = files.get(file) ?? new Map();
      files.set(file, hits);
    } else if (line === "end_of_record") {
      hits = undefined;
    } else if (hits && line.startsWith("DA:")) {
      const [lineNumber = Number.NaN, count = Number.NaN] = line.slice(3).split(",").map(Number);
      if (!Number.isInteger(lineNumber) || !Number.isFinite(count)) {
        continue;
      }
      hits.set(lineNumber, (hits.get(lineNumber) ?? 0) + count);
    }
  }
  return files;
}

/**
 * Builds the Istanbul map for every file lcov covers.
 *
 * Bun reports lines, not columns, so each statement is a zero-width point at column 0 of its line
 * and each function's range ends at column 0 of its last line. fallow counts a statement toward a
 * function only when it ends inside that range, so a statement one column wide on the last line
 * would drop that line; zero-width points keep every instrumented line from the first through the
 * last. A function's hit count is the count on its first instrumented line.
 */
export function toIstanbul(
  lineHits: Map<string, Map<number, number>>,
  functions: ReadonlyArray<FallowFunction>,
  root: string,
): CoverageMap {
  const functionsByFile = Map.groupBy(functions, (fn) => path.resolve(root, fn.path));
  const coverage: CoverageMap = {};
  for (const [file, hits] of lineHits) {
    const absolute = path.resolve(root, file);
    const lines = [...hits.keys()].sort((a, b) => a - b);
    const entry: FileCoverage = {
      path: absolute,
      statementMap: {},
      s: {},
      fnMap: {},
      f: {},
      branchMap: {},
      b: {},
    };
    lines.forEach((line, index) => {
      entry.statementMap[index] = { start: { line, column: 0 }, end: { line, column: 0 } };
      entry.s[index] = hits.get(line) ?? 0;
    });
    (functionsByFile.get(absolute) ?? []).forEach((fn, index) => {
      const lastLine = fn.line + fn.line_count - 1;
      const start = { line: fn.line, column: fn.col };
      entry.fnMap[index] = {
        name: fn.name,
        decl: { start, end: start },
        loc: { start, end: { line: lastLine, column: 0 } },
        line: fn.line,
      };
      const firstLine = lines.find((line) => line >= fn.line && line <= lastLine);
      entry.f[index] = (firstLine === undefined ? undefined : hits.get(firstLine)) ?? 0;
    });
    coverage[absolute] = entry;
  }
  return coverage;
}

/**
 * Lists every function fallow analyzes in `root`.
 *
 * This repository's pinned fallow runs from its own root and reaches `root` through `--root`.
 * Zeroing both complexity thresholds makes every function a finding. fallow exits 1 whenever
 * findings exist, so 1 is the expected status here and any other non-zero status is a fault.
 */
export function listFallowFunctions(root: string): Array<FallowFunction> {
  const result = Bun.spawnSync(
    [
      "bunx",
      "fallow",
      "health",
      "--root",
      root,
      "--complexity",
      "--max-cyclomatic",
      "0",
      "--max-cognitive",
      "0",
      "--format",
      "json",
    ],
    { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    throw new Error(`fallow health exited ${result.exitCode}: ${result.stderr.toString().trim()}`);
  }
  const report = JSON.parse(result.stdout.toString()) as { findings: Array<FallowFunction> };
  return report.findings;
}

function main(): number {
  const [lcovPath = DEFAULT_LCOV_PATH, outputPath = DEFAULT_OUTPUT_PATH] = process.argv.slice(2);
  const lcovFile = path.resolve(REPO_ROOT, lcovPath);
  if (!fs.existsSync(lcovFile)) {
    console.error(`✗ ${lcovPath} not found; run \`bun run test:coverage\` first`);
    return 1;
  }
  const lineHits = parseLcov(fs.readFileSync(lcovFile, "utf8"));
  const coverage = toIstanbul(lineHits, listFallowFunctions(REPO_ROOT), REPO_ROOT);
  fs.writeFileSync(path.resolve(REPO_ROOT, outputPath), JSON.stringify(coverage));
  const functionCount = Object.values(coverage).reduce(
    (sum, file) => sum + Object.keys(file.fnMap).length,
    0,
  );
  console.log(
    `✓ wrote ${outputPath}: ${Object.keys(coverage).length} files, ${functionCount} functions`,
  );
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
