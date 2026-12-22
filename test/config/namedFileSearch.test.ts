import { expect, test } from "bun:test";
import { selectNamedFile } from "../../src/config/namedFileSearch";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";

test("of files that match a name equally well, the first by code unit is selected", () => {
  const runtime = new MockPlatformRuntime({});
  runtime.writeFileSync("/themes/sea_blue.toml", "");
  runtime.writeFileSync("/themes/Sea-Blue.toml", "");
  // Collation would put the lower-case spelling first, and may differ between locales.
  expect(selectNamedFile("SEABLUE", ["/themes"], runtime)).toBe("/themes/Sea-Blue.toml");
});
