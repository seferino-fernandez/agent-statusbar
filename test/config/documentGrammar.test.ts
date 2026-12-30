import { describe, expect, test } from "bun:test";
import { validateConfigDocument } from "../../src/config/documentGrammar";

function validate(agents: Record<string, unknown>) {
  return validateConfigDocument({ agents }, "test", {
    markAuthored: true,
    layoutPreset: () => {},
  });
}

describe("agent scope names", () => {
  test("suggests the registered spelling for a case slip and skips its scope", () => {
    const result = validate({ Claude: { separator: " / " } });
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "config.agents.unknown",
        severity: "error",
        path: "$.agents.Claude",
        message: "Unknown agent 'Claude'. Did you mean 'claude'?",
      }),
    ]);
    expect(result.scopes.has("agent:Claude")).toBe(false);
  });

  // `agents` that is not a table is one finding, not a clean document.
  test.each([
    ["an array", []],
    ["a number", 5],
  ] as const)("refuses agents written as %s", (_label, agents) => {
    const result = validateConfigDocument({ agents }, "test", {
      markAuthored: true,
      layoutPreset: () => {},
    });
    expect(result.diagnostics).toEqual([
      {
        code: "config.agents.type",
        severity: "error",
        path: "$.agents",
        message: "'agents' must be an object.",
        scope: "global",
        source: "test",
      },
    ]);
  });
});
