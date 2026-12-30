import { describe, expect, test } from "bun:test";
import path from "node:path";
import {
  ARTIFACT_PATHS,
  findDriftedDocs,
  generateConfigDocs,
} from "../scripts/generate-config-docs";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

/**
 * The gate that keeps three documents from drifting away from the code that validates them.
 *
 * `schema.json`, `config.example.toml`, and `docs/configuration.md`'s generated sections (the
 * option list, template reference, and provider capability cells) are generated from the code.
 * This regenerates them once in memory and compares against the committed bytes without ever
 * mutating tracked files on disk.
 */
describe("generated configuration documentation", () => {
  test("the committed artifacts match the generator", async () => {
    const committed = {
      schema: await Bun.file(ARTIFACT_PATHS.schema).text(),
      example: await Bun.file(ARTIFACT_PATHS.example).text(),
      configuration: await Bun.file(ARTIFACT_PATHS.configuration).text(),
    };
    const generated = await generateConfigDocs(committed.configuration);

    for (const key of ["schema", "example", "configuration"] as const) {
      expect(committed[key], `${key} is out of date — run \`bun run docs\``).toBe(generated[key]);
    }
    expect(findDriftedDocs(committed, generated)).toEqual([]);
  }, 30_000);

  /** The same gate the CLI runs directly under `bun`, with no `just` dependency. */
  test("`generate-config-docs --check` exits 0 on the committed tree", async () => {
    const child = Bun.spawn(["bun", "scripts/generate-config-docs.ts", "--check"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);

    expect(code, stderr).toBe(0);
  }, 30_000);
});
