import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listFallowFunctions, parseLcov, toIstanbul } from "../../scripts/lcov-to-istanbul";
import type { FallowFunction } from "../../scripts/lcov-to-istanbul";

const projectRoot = path.resolve(import.meta.dir, "../..");
const temporaryRoots: Array<string> = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const HALF_SOURCE = [
  "export function half(value: number): number {",
  "  if (value > 10) {",
  "    return value / 2;",
  "  }",
  "  return value;",
  "}",
  "",
].join("\n");

// Bun's shape: per-line DA hits and summary counts, no FN or BRDA records.
const HALF_LCOV = [
  "TN:",
  "SF:src/math.ts",
  "FNF:1",
  "FNH:1",
  "DA:2,3",
  "DA:3,0",
  "DA:5,3",
  "DA:6,3",
  "LF:4",
  "LH:3",
  "end_of_record",
  "",
].join("\n");

test("parseLcov sums repeated lines per file and ignores hits outside a record", () => {
  const lcov = [
    "DA:9,9",
    "SF:src/a.ts",
    "DA:1,2",
    "DA:2,0,checksum",
    "end_of_record",
    "DA:7,7",
    "SF:src/a.ts",
    "DA:1,3",
    "end_of_record",
    "SF:src/b.ts",
    "DA:4,1",
    "end_of_record",
  ].join("\n");

  expect(parseLcov(lcov)).toEqual(
    new Map([
      [
        "src/a.ts",
        new Map([
          [1, 5],
          [2, 0],
        ]),
      ],
      ["src/b.ts", new Map([[4, 1]])],
    ]),
  );
});

test("toIstanbul keys files by absolute path and counts each function from its first instrumented line", () => {
  const root = "/project";
  const functions: Array<FallowFunction> = [
    { path: "src/a.ts", name: "covered", line: 1, col: 0, line_count: 3 },
    { path: "src/a.ts", name: "uninstrumented", line: 10, col: 2, line_count: 2 },
    { path: "src/elsewhere.ts", name: "absent", line: 1, col: 0, line_count: 1 },
  ];
  const lineHits = new Map([
    [
      "src/a.ts",
      new Map([
        [3, 0],
        [2, 4],
      ]),
    ],
  ]);

  const coverage = toIstanbul(lineHits, functions, root);

  expect(Object.keys(coverage)).toEqual(["/project/src/a.ts"]);
  const file = coverage["/project/src/a.ts"]!;
  expect(file.path).toBe("/project/src/a.ts");
  expect(file.statementMap).toEqual({
    0: { start: { line: 2, column: 0 }, end: { line: 2, column: 0 } },
    1: { start: { line: 3, column: 0 }, end: { line: 3, column: 0 } },
  });
  expect(file.s).toEqual({ 0: 4, 1: 0 });
  expect(file.fnMap).toEqual({
    0: {
      name: "covered",
      decl: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } },
      loc: { start: { line: 1, column: 0 }, end: { line: 3, column: 0 } },
      line: 1,
    },
    1: {
      name: "uninstrumented",
      decl: { start: { line: 10, column: 2 }, end: { line: 10, column: 2 } },
      loc: { start: { line: 10, column: 2 }, end: { line: 11, column: 0 } },
      line: 10,
    },
  });
  expect(file.f).toEqual({ 0: 4, 1: 0 });
});

test("fallow scores a converted function from every instrumented line it spans", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-lcov-to-istanbul-"));
  temporaryRoots.push(root);
  fs.writeFileSync(path.join(root, "package.json"), '{ "name": "fixture", "private": true }\n');
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "math.ts"), HALF_SOURCE);

  const coverage = toIstanbul(parseLcov(HALF_LCOV), listFallowFunctions(root), root);
  const coveragePath = path.join(root, "coverage-final.json");
  fs.writeFileSync(coveragePath, JSON.stringify(coverage));

  // --max-crap 1 reports every function with its coverage; exit 1 means findings exist.
  const result = Bun.spawnSync(
    [
      "bunx",
      "fallow",
      "health",
      "--root",
      root,
      "--complexity",
      "--max-crap",
      "1",
      "--coverage",
      coveragePath,
      "--format",
      "json",
    ],
    { cwd: projectRoot, stdout: "pipe", stderr: "pipe" },
  );
  expect(result.exitCode).toBe(1);
  const report = JSON.parse(result.stdout.toString()) as {
    findings: Array<{ name: string; coverage_source: string; coverage_pct: number }>;
  };
  const half = report.findings.find((finding) => finding.name === "half");

  // Lines 2, 5 and 6 ran and line 3 did not. The closing brace on line 6 must count: 3 of 4.
  expect(half).toMatchObject({ coverage_source: "istanbul", coverage_pct: 75 });
});
