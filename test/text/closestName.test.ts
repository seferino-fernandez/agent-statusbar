import { describe, expect, test } from "bun:test";
import { closestName } from "../../src/text/closestName";

const FIELDS = ["cwd", "model.short", "usage.1.label", "usage.2.label", "usage.3.label"];

describe("closestName", () => {
  test("suggests the nearest candidate within the edit distance, ignoring case", () => {
    expect(closestName("model.shrot", FIELDS)).toBe("model.short");
    expect(closestName("MODEL.SHORT", FIELDS)).toBe("model.short");
    expect(closestName("completely-different", ["cwd"])).toBeNull();
  });

  test("keeps the first candidate when several are equally close", () => {
    // Each `usage.N.label` is one edit away; list order wins.
    expect(closestName("usage.4.label", FIELDS)).toBe("usage.1.label");
  });

  test("measures the whole query, its last character included", () => {
    // `git` is within reach of `cwd`; the trailing `x` puts every candidate out of it.
    expect(closestName("git", FIELDS)).toBe("cwd");
    expect(closestName("gitx", FIELDS)).toBeNull();
  });
});
