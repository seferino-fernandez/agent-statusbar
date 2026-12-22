/**
 * Measures isolated Claude statusline components. Width resolution is measured separately; the two
 * full rows separate the no-config fast path from the authored path. Use perf-compare.sh for
 * ref-vs-tip measurements, where interleaving avoids mistaking normal machine drift for a code
 * change.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { ConfigEngine } from "../../src/config/engine";
import type { ConfigSource } from "../../src/config/types";
import { collectGitStatusExactly } from "../../src/workspace/gitStatus";
import { PROVIDER_DEFAULT_PRESETS } from "../../src/providers/defaults";
import { ProviderRegistry } from "../../src/providers/registry";
import {
  claudeTranscriptInterpreter,
  scanClaudeTranscript,
} from "../../src/session/claudeTranscript";
import { TRANSCRIPT_SCAN_BUDGET_BYTES } from "../../src/session/transcriptCursor";
import { foldTranscriptRecords } from "../../src/session/transcriptInterpreter";
import { getDefaultPlatformRuntime } from "../../src/platform/platformRuntime";
import { createReadingStore } from "../../src/readings/store";
import { resolveTerminalWidth } from "../../src/platform/terminalWidth";
import { WorkspaceContextEngine } from "../../src/workspace/workspaceContext";
import { buildBenchTranscript } from "./bench-transcript";
import { median } from "./performance-comparison";
import { fillPlaceholders } from "./fill-placeholders";

const ITERATIONS = 20;
const DEFAULT_PAYLOAD_PATH = "testdata/bench/claude-payload.json";
const REPO_ROOT = path.resolve(import.meta.dir, "../..");

/**
 * The smallest valid authored document, so the "full (authored config)" row measures the authored
 * path and not a fallback. {@link assertAuthoredResolves} proves that before anything is
 * timed.
 */
export const AUTHORED_PERF_CONFIG: ConfigSource = Object.freeze({
  kind: "document",
  path: "/perf-config.toml",
  content: "color = false\n",
});

/**
 * Resolves `source` for `claude` and throws unless it applied as authored: no fallback to the
 * provider default and no diagnostics. A config that falls back would time the wrong path.
 */
export async function assertAuthoredResolves(source: ConfigSource): Promise<void> {
  const resolution = await new ConfigEngine(
    getDefaultPlatformRuntime(),
    PROVIDER_DEFAULT_PRESETS,
  ).resolve("claude", source);
  if (!resolution.usedFallback && resolution.diagnostics.length === 0) {
    return;
  }
  const codes = resolution.diagnostics.map((diagnostic) => diagnostic.code).join(", ");
  throw new Error(
    `Perf config ${source.path} did not resolve as authored (usedFallback=${resolution.usedFallback}; diagnostics: ${codes || "none"})`,
  );
}

export function transcriptScanNote(transcriptBytes: number, budgetBytes: number): string {
  if (transcriptBytes <= budgetBytes) {
    return "";
  }
  return ` (bounded scan: ${budgetBytes.toLocaleString("en-US")} of ${transcriptBytes.toLocaleString("en-US")} bytes)`;
}

/**
 * The note this script actually reports for a transcript of the given size, using the scanner's
 * own budget rather than one supplied by the caller. This is the function whose decision must
 * track {@link TRANSCRIPT_SCAN_BUDGET_BYTES}; {@link transcriptScanNote} is a pure formatter and
 * proves nothing about which budget this script chose to report.
 */
function transcriptScanBudgetNote(transcriptBytes: number): string {
  return transcriptScanNote(transcriptBytes, TRANSCRIPT_SCAN_BUDGET_BYTES);
}

/**
 * One cold render's worth of Claude's fold, with no cursor and no store: read the transcript's
 * first {@link TRANSCRIPT_SCAN_BUDGET_BYTES}, the most a cold scan may request, and fold every
 * complete record in them straight through the interpreter. The unterminated tail a cold scan
 * would carry as a partial record is left unread, as that scan leaves it unparsed.
 */
function foldBoundedTranscriptPrefix(
  transcriptPath: string,
  now: Date,
  apiDurationMs?: number,
): void {
  const prefix = Buffer.alloc(TRANSCRIPT_SCAN_BUDGET_BYTES);
  const descriptor = fs.openSync(transcriptPath, "r");
  let bytesRead: number;
  try {
    bytesRead = fs.readSync(descriptor, prefix, 0, prefix.byteLength, 0);
  } finally {
    fs.closeSync(descriptor);
  }
  const complete = prefix.subarray(0, prefix.lastIndexOf(0x0a, bytesRead - 1) + 1);
  const records = complete.toString("utf8").split("\n").slice(0, -1);
  foldTranscriptRecords(claudeTranscriptInterpreter(now, apiDurationMs), records, now);
}

interface Timing {
  min: number;
  p50: number;
  p95: number;
}

interface Row {
  component: string;
  timing?: Timing;
  skipped?: string;
}

interface PerfPayload {
  cwd?: string;
  workspace?: { current_dir?: string };
  transcript_path?: string;
  cost?: { total_api_duration_ms?: number };
  [key: string]: unknown;
}

export function loadPayload(
  payloadPath: string,
  root: string,
  transcriptPath?: string,
): PerfPayload {
  const parsed: unknown = JSON.parse(
    fillPlaceholders(fs.readFileSync(payloadPath, "utf8"), {
      repo: root,
      ...(transcriptPath === undefined ? {} : { transcript: transcriptPath }),
    }),
  );
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Payload must be a JSON object: ${payloadPath}`);
  }
  return parsed as PerfPayload;
}

async function time<T>(operation: () => T | Promise<T>): Promise<Timing> {
  const measurements: Array<number> = [];
  for (let iteration = 0; iteration < ITERATIONS; iteration++) {
    const startedAt = performance.now();
    await operation();
    measurements.push(performance.now() - startedAt);
  }

  return summarizeTimings(measurements);
}

/**
 * Summarises one component's per-iteration measurements. Pure and non-mutating: it sorts a copy,
 * so the caller's list keeps its order. p50 is the {@link median} of the measurements, which
 * averages the two middle values for an even count.
 */
export function summarizeTimings(measurements: Array<number>): Timing {
  const sorted = [...measurements].sort((left, right) => left - right);
  return {
    min: sorted[0] ?? Number.NaN,
    p50: median(measurements),
    p95: sorted[Math.floor((sorted.length - 1) * 0.95)] ?? Number.NaN,
  };
}

function skipped(component: string, missing: string): Row {
  return { component, skipped: `skipped (no ${missing})` };
}

function printRows(rows: Array<Row>): void {
  const componentWidth = Math.max("component".length, ...rows.map((row) => row.component.length));
  console.log(`${"component".padEnd(componentWidth)}  min       p50       p95`);
  for (const row of rows) {
    const label = row.component.padEnd(componentWidth);
    const timing = row.timing;
    if (row.skipped || timing === undefined) {
      console.log(`${label}  ${row.skipped}`);
    } else {
      console.log(
        `${label}  ${timing.min.toFixed(2).padStart(7)} ms  ${timing.p50.toFixed(2).padStart(7)} ms`,
        `${timing.p95.toFixed(2).padStart(7)} ms`,
      );
    }
  }
}

async function main(): Promise<void> {
  const payloadPath = path.resolve(process.argv[2] ?? DEFAULT_PAYLOAD_PATH);
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-perf-breakdown-"));
  const previousCacheDir = process.env.AGENT_STATUSBAR_CACHE_DIR;
  const runtime = getDefaultPlatformRuntime();

  process.env.AGENT_STATUSBAR_CACHE_DIR = cacheDir;
  try {
    const generatedTranscript = path.join(cacheDir, "claude-transcript.jsonl");
    fs.writeFileSync(generatedTranscript, buildBenchTranscript());
    const payload = loadPayload(payloadPath, REPO_ROOT, generatedTranscript);
    const cwd = payload.workspace?.current_dir ?? payload.cwd;
    const transcriptPath = payload.transcript_path;
    // A fresh clock read and store per call: each timed scan stands for one render's, whose scan and
    // store share that render's one clock.
    const scanOptions = () => {
      const now = runtime.now();
      return {
        apiDurationMs: payload.cost?.total_api_duration_ms,
        now,
        readingStore: () => createReadingStore(runtime, now),
      };
    };

    await assertAuthoredResolves(AUTHORED_PERF_CONFIG);
    const rows: Array<Row> = [];
    rows.push({
      component: "width resolution",
      timing: await time(() => {
        resolveTerminalWidth();
      }),
    });

    if (!cwd) {
      rows.push(skipped("git", "cwd"), skipped("workspace", "cwd"));
    } else {
      const gitRuntime = getDefaultPlatformRuntime();
      rows.push({
        component: "git",
        timing: await time(() => collectGitStatusExactly(cwd, gitRuntime)),
      });
      // Built once, outside the timed closure; the engine keeps nothing between calls, so every
      // iteration is a full workspace scan.
      const workspaceEngine = new WorkspaceContextEngine(getDefaultPlatformRuntime());
      rows.push({
        component: "workspace",
        timing: await time(() => workspaceEngine.inspect(cwd, "claude")),
      });
    }

    if (!transcriptPath) {
      rows.push(
        skipped("transcript cold", "transcript_path"),
        skipped("transcript warm", "transcript_path"),
      );
    } else {
      const transcriptScanNoteText = transcriptScanBudgetNote(fs.statSync(transcriptPath).size);
      rows.push({
        component: `transcript cold${transcriptScanNoteText}`,
        timing: await time(() =>
          foldBoundedTranscriptPrefix(
            transcriptPath,
            runtime.now(),
            payload.cost?.total_api_duration_ms,
          ),
        ),
      });
      scanClaudeTranscript(transcriptPath, scanOptions());
      rows.push({
        component: "transcript warm",
        timing: await time(() => scanClaudeTranscript(transcriptPath, scanOptions())),
      });
    }

    const registry = new ProviderRegistry();
    rows.push(
      {
        component: "full (no config)",
        timing: await time(() =>
          registry.render({
            input: JSON.stringify(payload),
            agent: "claude",
            configSource: { kind: "document", path: "/perf-config.toml", content: "" },
          }),
        ),
      },
      {
        component: "full (authored config)",
        timing: await time(() =>
          registry.render({
            input: JSON.stringify(payload),
            agent: "claude",
            configSource: AUTHORED_PERF_CONFIG,
          }),
        ),
      },
    );

    printRows(rows);
  } finally {
    if (previousCacheDir === undefined) {
      delete process.env.AGENT_STATUSBAR_CACHE_DIR;
    } else {
      process.env.AGENT_STATUSBAR_CACHE_DIR = previousCacheDir;
    }
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main();
}
