import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../../src/config/cascade";
import { TASK_VOCABULARY } from "../../src/widgets/taskWidgets";
import type { SubagentTask } from "../../src/widgets/taskWidgets";

const now = new Date("2026-10-10T12:00:00Z");
const config = { ...defaultConfig(), color: false };

function renderElapsed(task: SubagentTask): string {
  const cell = TASK_VOCABULARY.render({ type: "elapsed" }, { task, config, now });
  return cell.text.map((x) => x.text).join("");
}

describe("task row elapsed widget", () => {
  test.each([[90_000, "1m 30s"]])("renders %p ms as %p", (ms, expected) => {
    expect(renderElapsed({ id: "t", startTime: now.getTime() - ms })).toBe(expected);
  });

  test("renders nothing when the task has no start time", () => {
    expect(renderElapsed({ id: "t" })).toBe("");
  });

  test("renders nothing when the task starts in the future", () => {
    expect(renderElapsed({ id: "t", startTime: now.getTime() + 5000 })).toBe("");
  });

  test("renders <1s when the task starts exactly now", () => {
    expect(renderElapsed({ id: "t", startTime: now.getTime() })).toBe("<1s");
  });

  // 0 is the epoch, not a start, so neither it nor anything before it draws an age.
  test.each([0, -1])(
    "renders nothing when the start time is the non-positive number %p",
    (startTime) => {
      expect(renderElapsed({ id: "t", startTime })).toBe("");
    },
  );

  test.each([Number.NaN])(
    "renders nothing when the start time is the non-finite number %p",
    (startTime) => {
      expect(renderElapsed({ id: "t", startTime })).toBe("");
    },
  );
});
