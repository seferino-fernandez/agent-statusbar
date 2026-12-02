/**
 * Fills the placeholders of a JSON payload template: `{{REPO}}`, `{{CWD}}` and
 * `{{TRANSCRIPT}}`. Every placeholder sits inside a JSON string, so each value goes in
 * JSON-escaped and through a replacer function (no `$` pattern interpretation). A placeholder
 * whose value is omitted stays in place.
 *
 * CLI usage:
 *   bun scripts/perf/fill-placeholders.ts <template> [--repo=...] [--cwd=...] [--transcript=...]
 */

import fs from "node:fs";

/** The value each placeholder is filled with; a placeholder whose value is absent stays. */
interface PlaceholderValues {
  readonly repo?: string;
  readonly cwd?: string;
  readonly transcript?: string;
}

/** Each placeholder's name between the braces, and the value that fills it. */
const PLACEHOLDER_KEYS = {
  REPO: "repo",
  CWD: "cwd",
  TRANSCRIPT: "transcript",
} as const satisfies Record<string, keyof PlaceholderValues>;

/**
 * `template` with every placeholder whose value is given replaced by it, escaped for a JSON
 * string. One pass over the template, so a value that itself holds a placeholder is not filled
 * again.
 */
export function fillPlaceholders(template: string, values: PlaceholderValues): string {
  return template.replaceAll(
    /\{\{(REPO|CWD|TRANSCRIPT)\}\}/g,
    (placeholder, name: keyof typeof PLACEHOLDER_KEYS) => {
      const value = values[PLACEHOLDER_KEYS[name]];
      return value === undefined ? placeholder : JSON.stringify(value).slice(1, -1);
    },
  );
}

function parseCliValues(args: ReadonlyArray<string>): PlaceholderValues | null {
  const values: { -readonly [K in keyof PlaceholderValues]: PlaceholderValues[K] } = {};
  for (const arg of args) {
    if (arg.startsWith("--repo=")) {
      values.repo = arg.slice("--repo=".length);
    } else if (arg.startsWith("--cwd=")) {
      values.cwd = arg.slice("--cwd=".length);
    } else if (arg.startsWith("--transcript=")) {
      values.transcript = arg.slice("--transcript=".length);
    } else {
      return null;
    }
  }
  return Object.keys(values).length > 0 ? values : null;
}

function main(): number {
  const [templatePath, ...rest] = process.argv.slice(2);
  const values = templatePath ? parseCliValues(rest) : null;
  if (!templatePath || values === null) {
    console.error(
      "Usage: bun scripts/perf/fill-placeholders.ts <template> [--repo=...] [--cwd=...] [--transcript=...]",
    );
    return 2;
  }
  process.stdout.write(fillPlaceholders(fs.readFileSync(templatePath, "utf8"), values));
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
