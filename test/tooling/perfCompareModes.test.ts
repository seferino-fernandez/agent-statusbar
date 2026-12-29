/**
 * The provider and acceptance-mode arguments of `perf-compare.sh`.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  buildAntigravityBenchTranscript,
  buildBenchTranscript,
} from "../../scripts/perf/bench-transcript";
import { createHarness, events, removeTemporaryRoots, runHarness } from "../helpers/perfCompare";
import type { Harness } from "../helpers/perfCompare";

afterEach(removeTemporaryRoots);

/**
 * The hash a Claude record carries: the harness's payload template, then the transcript the render
 * reads, generated here rather than read back from the run.
 */
function claudeFixtureDigest(harness: Harness): string {
  return new Bun.CryptoHasher("sha256")
    .update(fs.readFileSync(path.join(harness.repo, "testdata", "bench", "claude-payload.json")))
    .update(buildBenchTranscript())
    .digest("hex");
}

// Each provider is its own test with one harness run: two acceptance runs in one test need twice a
// single run's time under the same limit, and time out whenever the host is busy.
// Diagnostic mode at one repeat records the same provider, fixture, fixture hash and
// measured commands as an acceptance run, for a third of the work.
test("the claude provider selects its fixture and hands measured commands COLUMNS=120 alone", () => {
  const claudeHarness = createHarness();
  const claudeResult = runHarness(claudeHarness, true, "claude");
  const claudeRecord = JSON.parse(fs.readFileSync(claudeHarness.recordOutput, "utf8"));
  const claudeCommands = Object.values(claudeRecord.protocol.measuredCommands).flatMap((commands) =>
    Object.values(commands as Record<string, string>),
  );
  const canonicalClaudeRepo = fs.realpathSync(claudeHarness.repo);

  expect(claudeResult.status).toBe(0);
  expect(claudeRecord.protocol.provider).toBe("claude");
  expect(claudeRecord.protocol.fixture).toBe(
    path.join(canonicalClaudeRepo, "testdata", "bench", "claude-payload.json"),
  );
  expect(claudeRecord.protocol.fixtureSha256).toBe(claudeFixtureDigest(claudeHarness));
  expect(claudeCommands.every((command) => !command.includes("AGENT_STATUSBAR_COLUMNS="))).toBe(
    true,
  );
  expect(claudeCommands.every((command) => command.includes(" COLUMNS='120'"))).toBe(true);
  expect(claudeCommands.every((command) => !command.includes("GIT_INDEX_FILE="))).toBe(true);
});

test("the claude provider runs from a checkout whose path holds sed metacharacters", () => {
  // `&` and `|` would break a sed splice of the repo root into the fixture's `{{REPO}}`; `$` is
  // last so the fake `bun build`'s double-quoted `$PWD` stays literal.
  const harness = createHarness({ repoName: "a&b|c$" });
  const result = runHarness(harness, true, "claude");

  expect(result.status, result.stderr).toBe(0);
  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8"));
  expect(record.protocol.provider).toBe("claude");
  // Neither hashed input holds the checkout's path, so this checkout records the hash any other does.
  expect(record.protocol.fixtureSha256).toBe(claudeFixtureDigest(harness));
});

test("a Claude payload naming a transcript other than the hashed one is refused before anything is timed", () => {
  const harness = createHarness({
    claudePayload: '{"cwd":"{{REPO}}","transcript_path":"{{REPO}}/another-transcript.jsonl"}\n',
  });
  const result = runHarness(harness, true, "claude");

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Fixture transcript_path must be");
  expect(result.stderr).toContain("/another-transcript.jsonl");
  const ran = events(harness).map((event) => event.tool);
  expect(ran).not.toContain("render");
  expect(ran).not.toContain("hyperfine");
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});

test("the antigravity provider selects its fixture and sets terminal columns and the git index", () => {
  const antigravityHarness = createHarness();
  const antigravityResult = runHarness(antigravityHarness, true, "antigravity");
  const antigravityRecord = JSON.parse(fs.readFileSync(antigravityHarness.recordOutput, "utf8"));
  const antigravityCommands = Object.values(antigravityRecord.protocol.measuredCommands).flatMap(
    (commands) => Object.values(commands as Record<string, string>),
  );

  expect(antigravityResult.status).toBe(0);
  expect(antigravityRecord.protocol.provider).toBe("antigravity");
  expect(antigravityRecord.protocol.fixture).toBe(
    path.join(
      fs.realpathSync(antigravityHarness.repo),
      "testdata",
      "bench",
      "antigravity-payload.json",
    ),
  );
  expect(antigravityRecord.protocol.fixtureSha256).toBe(
    new Bun.CryptoHasher("sha256")
      .update(
        fs.readFileSync(
          path.join(antigravityHarness.repo, "testdata", "bench", "antigravity-payload.json"),
        ),
      )
      .update(buildAntigravityBenchTranscript())
      .digest("hex"),
  );
  expect(
    antigravityCommands.every(
      (command) =>
        command.includes("AGENT_STATUSBAR_COLUMNS='84'") &&
        command.includes("COLUMNS='84'") &&
        command.includes("GIT_INDEX_FILE="),
    ),
  ).toBe(true);
});

test("normal mode refuses a dirty tip before build or timing", () => {
  const harness = createHarness({ dirtyTip: true });
  const result = runHarness(harness);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(
    "dirty; refusing an acceptance comparison before build or timing",
  );
  expect(events(harness)).toEqual([]);
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});

test("acceptance mode rejects fewer than three repeats before build or timing", () => {
  const harness = createHarness();
  const result = runHarness(harness, false, undefined, 2);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(
    "Acceptance comparisons require --repeat=3 or greater; received --repeat=2",
  );
  expect(events(harness)).toEqual([]);
  expect(fs.existsSync(harness.recordOutput)).toBe(false);
});

test("explicit diagnostic mode runs both scenarios but never records acceptance", () => {
  const harness = createHarness({ dirtyTip: true });
  const result = runHarness(harness, true);
  const record = JSON.parse(fs.readFileSync(harness.recordOutput, "utf8"));
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Diagnostic only (not acceptance)");
  expect(record.classification).toBe("diagnostic-only");
  expect(record.diagnosticReasons).toEqual(["explicit diagnostic mode", "tip worktree is dirty"]);
  expect(Object.keys(record.scenarios)).toEqual(["cold", "warm"]);
});
