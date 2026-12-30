import { describe, expect, test } from "bun:test";
import path from "node:path";
import { EXAMPLE_SPECS, extractTomlBlocks } from "../scripts/generate-examples";
import { ConfigEngine } from "../src/config/engine";
import { getDefaultPlatformRuntime, withRuntime } from "../src/platform/platformRuntime";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const EXAMPLES_DOC_PATH = path.join(REPO_ROOT, "docs", "examples.md");
/** Isolated runtime so user-local themes or presets never influence doc validation. */
const ISOLATED_RUNTIME = withRuntime(getDefaultPlatformRuntime(), {
  env: () => undefined,
  homedir: () => "",
});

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
});
