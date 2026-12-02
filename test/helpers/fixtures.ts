/**
 * Testdata path resolution, documented provider payloads, scenario placeholder filling, and
 * temporary git working-directory fixtures.
 */

import fs from "node:fs";
import path from "node:path";

const TESTDATA_ROOT = path.join(import.meta.dir, "../../testdata");

/**
 * The absolute path of `<repo root>/testdata/<segments>`, resolved from this file's directory
 * rather than `process.cwd()`.
 */
export function testdata(...segments: Array<string>): string {
  return path.join(TESTDATA_ROOT, ...segments);
}

/**
 * The provider's documented status-line payload, parsed fresh on each call so a test may patch
 * its copy freely.
 *
 * `claude.json` is the "Full JSON schema" example on https://code.claude.com/docs/en/statusline.
 * `antigravity.json` has one key for each row of the "Available JSON fields" table on
 * https://antigravity.google/docs/cli/statusline. Its values come from that page's "JSON payload
 * example", or from the table's enum or text where the example has none. `agent.name`, the
 * subagent's `name` and `role`, and `pending_input_count` are placeholders, because the page gives
 * no value for them.
 */
export function documentedPayload(provider: "claude" | "antigravity"): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(testdata("documented", `${provider}.json`), "utf8")) as Record<
    string,
    unknown
  >;
}

/**
 * Fill `{{FIXTURE_DIR}}` and `{{CWD}}` placeholders inside a JSON scenario payload template,
 * JSON-escaping values so paths containing quotes, backslashes, or `$` parse back cleanly.
 */
export function fillScenarioPlaceholders(
  template: string,
  values: { readonly fixtureDir?: string; readonly cwd?: string },
): string {
  return template.replaceAll(/\{\{(FIXTURE_DIR|CWD)\}\}/g, (placeholder, name: string) => {
    const value = name === "FIXTURE_DIR" ? values.fixtureDir : values.cwd;
    return value === undefined ? placeholder : JSON.stringify(value).slice(1, -1);
  });
}

function runGit(args: Array<string>): void {
  const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  }
}

/** Create a small temporary git working directory for scenario render tests. */
export function createWorkingDir(tempRoot: string, scenario: string): string {
  const cwd = path.join(tempRoot, scenario);
  fs.mkdirSync(cwd, { recursive: true });
  if (scenario === "no-git-repo") {
    return cwd;
  }

  runGit(["-C", cwd, "init", "-b", `fixture-${scenario}`]);
  runGit(["-C", cwd, "config", "user.name", "agent-statusbar Fixtures"]);
  runGit(["-C", cwd, "config", "user.email", "fixtures@example.test"]);
  fs.writeFileSync(path.join(cwd, "README.md"), `# ${scenario}\n`);
  runGit(["-C", cwd, "add", "README.md"]);
  runGit(["-C", cwd, "commit", "-m", "fixture seed"]);
  if (scenario === "active-tools" || scenario === "long-session") {
    fs.appendFileSync(path.join(cwd, "README.md"), "dirty fixture\n");
  }
  return cwd;
}
