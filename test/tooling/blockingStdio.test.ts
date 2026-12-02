import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Each lint script in package.json, run with `bun run` in a scratch project, must write the same
 * report to a pipe whose reader starts late as it writes to a file, for a report far larger than a
 * pipe's buffer. One project's report comes from the type-aware half of each script, the other's
 * from the `plugins/claude/hooks` half.
 */

const projectRoot = path.resolve(import.meta.dir, "../..");
const packageJson = JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf8")) as {
  scripts: Record<string, string>;
};
const lintScripts = ["lint", "lint:fix"];
const findingsPerReport = 6000;
const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "blocking-stdio-"));

afterAll(() => fs.rmSync(scratchRoot, { recursive: true, force: true }));

/** A file with two magic numbers on each line; the rule has no autofix, so `lint:fix` reports too. */
const FINDINGS = `export const values = [\n${Array.from(
  { length: findingsPerReport / 2 },
  (_, index) => `  ${index + 7} * ${index + 11},`,
).join("\n")}\n];\n`;

function scratchProject(name: string, findingsDir: string): string {
  const dir = path.join(scratchRoot, name);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "plugins", "claude", "hooks"), { recursive: true });
  for (const shared of ["node_modules", "scripts"]) {
    fs.symlinkSync(path.join(projectRoot, shared), path.join(dir, shared));
  }
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      private: true,
      scripts: Object.fromEntries(lintScripts.map((name) => [name, packageJson.scripts[name]])),
    }),
  );
  fs.writeFileSync(
    path.join(dir, ".oxlintrc.json"),
    JSON.stringify({
      ignorePatterns: ["node_modules/**", "scripts/**"],
      rules: { "no-magic-numbers": "error" },
    }),
  );
  fs.writeFileSync(path.join(dir, "src", "clean.js"), "export const ready = true;\n");
  fs.writeFileSync(path.join(dir, findingsDir, "findings.js"), FINDINGS);
  return dir;
}

const projects = {
  "type-aware half": scratchProject("type-aware", "src"),
  "plugins/claude/hooks half": scratchProject("hooks", path.join("plugins", "claude", "hooks")),
};

/** The report's finding lines, which leave out timing output that differs from run to run. */
function findings(dir: string, script: string, destination: "pipe" | "file"): Array<string> {
  const run = `"$0" run "$1" 2>/dev/null`;
  const command =
    destination === "pipe" ? `${run} | (sleep 1; cat > pipe.txt)` : `${run} > file.txt`;
  const result = spawnSync("sh", ["-c", command, process.execPath, script], {
    cwd: dir,
    encoding: "utf8",
  });
  expect(result.stderr).toBe("");
  return fs
    .readFileSync(path.join(dir, `${destination}.txt`), "utf8")
    .split("\n")
    .filter((line) => line.includes("(no-magic-numbers)"));
}

for (const script of lintScripts) {
  for (const [half, dir] of Object.entries(projects)) {
    test(`\`${script}\` writes the whole ${half} report to a late pipe reader`, () => {
      const fileFindings = findings(dir, script, "file");
      expect(fileFindings).toHaveLength(findingsPerReport);
      const pipeFindings = findings(dir, script, "pipe");
      expect(pipeFindings).toHaveLength(fileFindings.length);
      expect(pipeFindings).toEqual(fileFindings);
    });
  }
}
