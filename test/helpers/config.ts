/**
 * TOML serialization, `ConfigSource` builders, `resolvedConfig`, and document validation helpers
 * for configuration and layout tests.
 */

import { validateConfigDocument } from "../../src/config/documentGrammar";
import type { DocumentRules } from "../../src/config/documentGrammar";
import { ConfigEngine } from "../../src/config/engine";
import type { AuthoredPresentation } from "../../src/config/presentationPrimitives";
import type { Config, ConfigDiagnostic, ConfigSource } from "../../src/config/types";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";

/**
 * Narrow `Bun.TOML.stringify`'s `string | undefined` return type for plain-object test fixtures.
 */
export function toToml(value: Record<string, unknown>): string {
  const content = Bun.TOML.stringify(value);
  if (content === undefined) {
    throw new Error("Bun.TOML.stringify returned undefined for a plain object fixture");
  }
  return content;
}

/** Build an in-memory TOML document `ConfigSource` from a raw string or plain object. */
export function tomlSource(
  content: string | Record<string, unknown>,
  path = "/test-config.toml",
): Extract<ConfigSource, { kind: "document" }> {
  return {
    kind: "document",
    path,
    content: typeof content === "string" ? content : toToml(content),
  };
}

/** Resolve a plain-object config document against the default presets in an empty mock runtime. */
export function resolvedConfig(
  document: Record<string, unknown> = {},
  agent = "antigravity",
): Promise<Config> {
  return new ConfigEngine(new MockPlatformRuntime(), {
    antigravity: "default",
    claude: "default",
  })
    .resolve(agent, tomlSource(document))
    .then((resolution) => resolution.config);
}

/** One finding, without the source and scope that are the same for every finding here. */
export type DocumentFinding = Pick<ConfigDiagnostic, "code" | "severity" | "path" | "message">;

/** The global scope's HUD presentation, `null` when the document had an error, and every finding. */
interface DocumentCheck {
  readonly value: AuthoredPresentation | null;
  readonly diagnostics: ReadonlyArray<DocumentFinding>;
}

/**
 * A preset's rules: rows carry no hand-written mark, so a resolved descriptor compares as the plain
 * value it is, and `layout.preset` selects nothing, so no filesystem is consulted.
 */
const PRESET_RULES: DocumentRules = { markAuthored: false, layoutPreset: () => {} };

/**
 * Validates one configuration document and reads its global scope's presentation back: the members
 * of the validated scope the presentation grammar owns, under the names it gives them.
 *
 * Goes through the entry point production calls, `validateConfigDocument`, so every finding is
 * read at the path a user sees (`$.layout.lines[0][0]`, `$.theme.accent`).
 */
export function validateDocument(document: unknown): DocumentCheck {
  const validation = validateConfigDocument(document, "test", PRESET_RULES);
  const scope = validation.scopes.get("global");
  const failed = validation.diagnostics.some((entry) => entry.severity === "error");
  const value: AuthoredPresentation | null =
    scope && !failed
      ? Object.fromEntries(
          Object.entries({
            separator: scope.separator,
            theme: scope.theme,
            powerline: scope.powerline,
            lines: scope.layout?.lines,
            breakpoints: scope.layout?.breakpoints,
          }).filter(([, member]) => member !== undefined),
        )
      : null;
  return {
    value,
    diagnostics: validation.diagnostics.map(({ code, severity, path, message }) => ({
      code,
      severity,
      path,
      message,
    })),
  };
}

/** Validates a document whose layout is `lines`, with any other root keys `beside` it. */
export function validateRows(lines: unknown, beside: Record<string, unknown> = {}): DocumentCheck {
  return validateDocument({ ...beside, layout: { lines } });
}

/** Validates a document that sets only `[theme]`. */
export function validateThemeDoc(theme: unknown): DocumentCheck {
  return validateDocument({ theme });
}
