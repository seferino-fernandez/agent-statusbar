import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fillPlaceholders } from "../../scripts/perf/fill-placeholders";
import { testdata } from "../helpers/fixtures";

/**
 * `fillPlaceholders` (`scripts/perf/fill-placeholders.ts`) splices values into a payload
 * template's `{{REPO}}`, `{{CWD}}` and `{{TRANSCRIPT}}` placeholders, which sit inside JSON
 * strings. A value holding characters that `sed`, a JS string replacement or JSON would read must
 * still come out as exactly that value once the payload is parsed.
 */

const projectRoot = path.resolve(import.meta.dir, "../..");
const templatePath = testdata("bench", "claude-payload.json");
const TEMPLATE = fs.readFileSync(templatePath, "utf8");

/** Every character a naive splice misreads; the last is a backslash then `f`, not a form feed. */
const AWKWARD_ROOT = '/tmp/a&b|c$$d$&e"f\\g\\fh';

test("a root and transcript holding sed, replacement and JSON metacharacters parse back to themselves", () => {
  expect(AWKWARD_ROOT).toContain("\\f");
  expect(AWKWARD_ROOT).not.toContain("\f");
  const transcript = `${AWKWARD_ROOT}/claude-transcript.jsonl`;
  const payload = JSON.parse(fillPlaceholders(TEMPLATE, { repo: AWKWARD_ROOT, transcript })) as {
    cwd: string;
    transcript_path: string;
    workspace: { current_dir: string; project_dir: string };
  };
  expect(payload.cwd).toBe(AWKWARD_ROOT);
  expect(payload.workspace.current_dir).toBe(AWKWARD_ROOT);
  expect(payload.workspace.project_dir).toBe(AWKWARD_ROOT);
  expect(payload.transcript_path).toBe(transcript);
});

test("an ordinary root and transcript path are spliced in as they are", () => {
  expect(
    fillPlaceholders('{"cwd":"{{REPO}}","transcript_path":"{{TRANSCRIPT}}"}\n', {
      repo: "/Users/dev/agent-statusbar",
      transcript: "/tmp/agent-statusbar-benchmark-payload.Xq3fLm/claude-transcript.jsonl",
    }),
  ).toBe(
    '{"cwd":"/Users/dev/agent-statusbar","transcript_path":"/tmp/agent-statusbar-benchmark-payload.Xq3fLm/claude-transcript.jsonl"}\n',
  );
});

test("a working directory holding a quote and a backslash parses back to itself", () => {
  const cwd = '/tmp/wo"rk\\dir';
  const payload = JSON.parse(
    fillPlaceholders('{"cwd":"{{CWD}}","workspace":{"current_dir":"{{CWD}}"}}', { cwd }),
  ) as { cwd: string; workspace: { current_dir: string } };
  expect(payload.cwd).toBe(cwd);
  expect(payload.workspace.current_dir).toBe(cwd);
});

test("a placeholder whose value is not given is left in place", () => {
  expect(
    fillPlaceholders('{"cwd":"{{CWD}}","transcript_path":"{{TRANSCRIPT}}","r":"{{REPO}}"}', {
      repo: "/repo",
    }),
  ).toBe('{"cwd":"{{CWD}}","transcript_path":"{{TRANSCRIPT}}","r":"/repo"}');
});

test("run directly, it takes each value as a named flag and nothing else", () => {
  const script = path.join(projectRoot, "scripts", "perf", "fill-placeholders.ts");
  const transcript = `${AWKWARD_ROOT}/claude-transcript.jsonl`;
  const flagged = spawnSync(
    process.execPath,
    [script, templatePath, `--repo=${AWKWARD_ROOT}`, `--transcript=${transcript}`],
    { encoding: "utf8" },
  );
  expect(flagged.stderr).toBe("");
  expect(flagged.status).toBe(0);
  expect(flagged.stdout).toBe(fillPlaceholders(TEMPLATE, { repo: AWKWARD_ROOT, transcript }));

  // A bare value names no placeholder, and a flag for a placeholder this script does not fill is
  // not one of its flags; each is a usage error that prints nothing to fill a payload with.
  for (const argument of [AWKWARD_ROOT, "--fixture-dir=/tmp/scenario"]) {
    const refused = spawnSync(process.execPath, [script, templatePath, argument], {
      encoding: "utf8",
    });
    expect([argument, refused.status, refused.stdout]).toEqual([argument, 2, ""]);
    expect(refused.stderr).toContain(
      "Usage: bun scripts/perf/fill-placeholders.ts <template> [--repo=...] [--cwd=...] [--transcript=...]",
    );
  }
});
