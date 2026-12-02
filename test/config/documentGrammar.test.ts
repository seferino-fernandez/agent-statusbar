import { describe, expect, test } from "bun:test";
import { PROVIDER_DEFAULT_PRESETS } from "../../src/providers/defaults";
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

  test("does not validate keys inside an unknown scope", () => {
    const result = validate({ Claude: { bad_key: 1 } });
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "config.agents.unknown",
        severity: "error",
        path: "$.agents.Claude",
      }),
    ]);
  });

  test("lists registered names when no close suggestion exists", () => {
    expect(validate({ gemini: {} }).diagnostics).toContainEqual(
      expect.objectContaining({
        code: "config.agents.unknown",
        path: "$.agents.gemini",
        message: "Unknown agent 'gemini'; expected 'antigravity' or 'claude'.",
      }),
    );
  });

  test.each(Object.keys(PROVIDER_DEFAULT_PRESETS))("accepts registered agent '%s'", (agent) => {
    const result = validate({ [agent]: {} });
    expect(result.diagnostics).toEqual([]);
    expect(result.scopes.has(`agent:${agent}`)).toBe(true);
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
