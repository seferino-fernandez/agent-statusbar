import { expect, test } from "bun:test";
import fs from "node:fs";
import { fillPlaceholders } from "../../scripts/perf/fill-placeholders";
import { testdata } from "../helpers/fixtures";

/**
 * `fillPlaceholders` (`scripts/perf/fill-placeholders.ts`) splices values into a payload
 * template's `{{REPO}}`, `{{CWD}}` and `{{TRANSCRIPT}}` placeholders, which sit inside JSON
 * strings. A value holding characters that `sed`, a JS string replacement or JSON would read must
 * still come out as exactly that value once the payload is parsed.
 */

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
