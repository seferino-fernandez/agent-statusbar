import { expect, test } from "bun:test";
import { antigravityProvider } from "../../src/providers/antigravity";
import { claudeProvider } from "../../src/providers/claude";
import { documentedPayload } from "../helpers/fixtures";

const NOW = new Date("2026-08-08T12:00:00.000Z");

// `cycle_mode` is Antigravity's field. Claude Code's mode comes from its transcript, so the same
// key in a Claude payload is not a mode and must not reach the `execution_mode` widget as one.
test("cycle_mode sets the execution mode of an Antigravity snapshot and of no Claude snapshot", () => {
  const antigravity = antigravityProvider.createSnapshot(
    { ...documentedPayload("antigravity"), cycle_mode: "plan" },
    NOW,
  );
  const claude = claudeProvider.createSnapshot(
    { ...documentedPayload("claude"), cycle_mode: "plan" },
    NOW,
  );

  expect(antigravity?.executionMode).toBe("plan");
  expect(claude).not.toBeNull();
  expect(claude?.executionMode).toBeUndefined();
});
