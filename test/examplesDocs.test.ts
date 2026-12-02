import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  EXAMPLE_SPECS,
  extractHelperScripts,
  extractTomlBlocks,
  HELPER_SCRIPTS,
} from "../scripts/generate-examples";
import { ConfigEngine } from "../src/config/engine";
import { getDefaultPlatformRuntime, withRuntime } from "../src/platform/platformRuntime";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const EXAMPLES_DOC_PATH = path.join(REPO_ROOT, "docs", "examples.md");
const EXAMPLES_DIR = path.join(REPO_ROOT, "docs", "examples");

/** Isolated runtime so user-local themes or presets never influence doc validation. */
const ISOLATED_RUNTIME = withRuntime(getDefaultPlatformRuntime(), {
  env: () => undefined,
  homedir: () => "",
});

/** Extracts every Markdown image target (`![alt](target)`) from a Markdown document. */
function extractImageTargets(markdown: string): Array<string> {
  const targets: Array<string> = [];
  for (const match of markdown.matchAll(/!\[[^\]]*\]\(([^)]+)\)/gu)) {
    const target = match[1]?.trim();
    if (target) {
      targets.push(target);
    }
  }
  return targets;
}

describe("docs/examples.md gallery", () => {
  test("every fenced TOML block validates with zero errors and zero warnings", async () => {
    const markdown = await Bun.file(EXAMPLES_DOC_PATH).text();
    const blocks = extractTomlBlocks(markdown);

    expect(blocks.length).toBe(EXAMPLE_SPECS.length);

    const engine = new ConfigEngine(ISOLATED_RUNTIME);
    for (const [index, content] of blocks.entries()) {
      const report = await engine.validate({
        kind: "document",
        path: `docs/examples.md#toml-${index + 1}`,
        content,
      });
      expect(report.valid, `TOML block #${index + 1} failed validation`).toBe(true);
      expect(report.diagnostics, `TOML block #${index + 1} produced diagnostics`).toEqual([]);
    }
  });

  test("every image referenced in docs/examples.md exists and matches EXAMPLE_SPECS", async () => {
    const markdown = await Bun.file(EXAMPLES_DOC_PATH).text();
    const targets = extractImageTargets(markdown);
    const resolvedTargets = targets.map((target) =>
      path.relative(REPO_ROOT, path.resolve(path.dirname(EXAMPLES_DOC_PATH), target)),
    );

    for (const relPath of resolvedTargets) {
      expect(fs.existsSync(path.join(REPO_ROOT, relPath)), `Missing image: ${relPath}`).toBe(true);
    }

    const expectedPaths = EXAMPLE_SPECS.map((spec) => spec.imagePath);
    expect([...resolvedTargets].sort()).toEqual([...expectedPaths].sort());

    const committedPngs = fs
      .readdirSync(EXAMPLES_DIR)
      .filter((name) => name.endsWith(".png"))
      .map((name) => path.join("docs", "examples", name))
      .sort();
    expect(committedPngs).toEqual([...expectedPaths].sort());
  });

  test("every single-config EXAMPLE_SPECS entry matches its TOML block in docs/examples.md", async () => {
    const markdown = await Bun.file(EXAMPLES_DOC_PATH).text();
    const parsedBlocks = new Set(
      extractTomlBlocks(markdown).map((block) => JSON.stringify(Bun.TOML.parse(block))),
    );

    for (const spec of EXAMPLE_SPECS) {
      if (spec.config !== undefined) {
        const expected = JSON.stringify(Bun.TOML.parse(spec.config));
        expect(
          parsedBlocks.has(expected),
          `Generator config for '${spec.id}' drifted from docs/examples.md`,
        ).toBe(true);
      }
    }
  });

  test("every helper script in docs/examples.md matches scripts/generate-examples.ts", async () => {
    const markdown = await Bun.file(EXAMPLES_DOC_PATH).text();
    const documented = extractHelperScripts(markdown);

    expect([...documented.keys()].sort()).toEqual(Object.keys(HELPER_SCRIPTS).sort());
    for (const [name, expected] of Object.entries(HELPER_SCRIPTS)) {
      expect(documented.get(name), `Helper script '${name}' drifted from docs/examples.md`).toBe(
        expected,
      );
    }
  });
});
