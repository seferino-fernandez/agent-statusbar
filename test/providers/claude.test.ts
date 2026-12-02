import { expect, test } from "bun:test";
import { claudeProvider } from "../../src/providers/claude";
import { documentedPayload } from "../helpers/fixtures";

const NOW = new Date("2026-08-08T12:00:00.000Z");
const PR_URL = "https://github.com/acme/widget/pull/1234";

/** The `pr` a Claude payload normalizes to when its `pr.number` is `number`. */
const prWithNumber = (number: unknown) =>
  claudeProvider.createSnapshot(
    { ...documentedPayload("claude"), pr: { number, url: PR_URL } },
    NOW,
  )?.pr;

// A value of the wrong type is dropped at the adapter, never coerced and never passed through for
// a widget to judge, and the rest of `pr` is still carried.
test("pr.number is carried when it is a number and dropped when it is a numeric string, null or an object", () => {
  expect(prWithNumber(1234)).toEqual({ number: 1234, url: PR_URL });
  for (const number of ["1234", null, { value: 1234 }]) {
    expect(prWithNumber(number)).toEqual({ number: undefined, url: PR_URL });
  }
});
