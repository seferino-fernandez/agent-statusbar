/**
 * The theme loader: where custom theme files are looked for, and reading one.
 *
 * It does not interpret a theme file. A file's content is a `[theme]` table without `name`, so
 * `validateThemeFile` (`src/config/themeGrammar.ts`) judges it by the theme rule an inline
 * `[theme]` goes through, and `themeOverrides` (`src/config/themeOverrides.ts`) and
 * `overrideTheme` (`src/themes/synthesis.ts`) resolve it, the step the cascade applies a scope's
 * `[theme]` with. This module only hands the one to the other.
 *
 * @remarks
 * Off the render fast path: `themeLoader` (`src/themes/index.ts`) requires it only once a theme
 * name is neither `auto` nor built in, so a render that names `auto` or a built-in theme reads
 * no theme file.
 */

import path from "node:path";
import type { PresentationDiagnostic } from "../config/presentationPrimitives";
import { validateThemeFile } from "../config/themeGrammar";
import { themeOverrides } from "../config/themeOverrides";
import { getDefaultPlatformRuntime, xdgBaseDirectory } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { defaultPalette } from "./data";
import { overrideTheme, synthesizeTheme } from "./synthesis";
import type { ThemeResolution } from "./types";

interface SearchPathMemo {
  readonly key: string;
  readonly paths: ReadonlyArray<string>;
}

const searchPathCache = new WeakMap<PlatformRuntime, SearchPathMemo>();

/**
 * Returns candidate directory paths to search for user-defined TOML theme files.
 *
 * Returned in search order: `AGENT_STATUSBAR_THEMES_DIR`, then `$XDG_CONFIG_HOME/agent-statusbar/themes`,
 * then `~/.config/agent-statusbar/themes`. An earlier directory wins.
 *
 * Memoized per runtime on the environment it read, so a repeat call rebuilds nothing: the two
 * `path.join`s and the array are the cost, and a cascade can name up to four themes. The
 * environment itself is still read on every call, because that is the question this function
 * answers: an answer cached against an environment that has since changed would be wrong.
 */
export function themePaths(runtime: PlatformRuntime = getDefaultPlatformRuntime()): Array<string> {
  const explicitDir = runtime.env("AGENT_STATUSBAR_THEMES_DIR");
  const xdg = xdgBaseDirectory(runtime, "XDG_CONFIG_HOME");
  const home = runtime.homedir();
  const key = `${explicitDir ?? ""}\u0000${xdg ?? ""}\u0000${home ?? ""}`;

  const memo = searchPathCache.get(runtime);
  if (memo?.key === key) {
    return [...memo.paths];
  }

  const paths: Array<string> = [];
  if (explicitDir) {
    paths.push(explicitDir);
  }
  if (xdg) {
    paths.push(path.join(xdg, "agent-statusbar", "themes"));
  }
  if (home) {
    paths.push(path.join(home, ".config", "agent-statusbar", "themes"));
  }

  searchPathCache.set(runtime, { key, paths: Object.freeze([...paths]) });
  return paths;
}

/**
 * Why a theme file that was found does not yield a theme, before its content is judged.
 *
 * - `unreadable`: the read failed.
 * - `unparseable`: the content is not TOML.
 * - `empty`: the content is TOML that sets no key at all: an empty or comment-only file.
 */
export type ThemeFileFailureReason = "unreadable" | "unparseable" | "empty";

/** One finding the theme rule made about a theme file's content, at its path in that file. */
type ThemeFileFinding = PresentationDiagnostic;

/**
 * What one custom theme file yields.
 *
 * - `file`: the file is a theme, with every warning the theme rule made about it.
 * - `unreadable`: it could not be read, is not TOML, or sets nothing; see {@link ThemeFileFailureReason}.
 * - `invalid`: the theme rule found at least one error in it, and these are its findings.
 *
 * Rendering treats every outcome but `file` alike: it falls back to `auto`. Authored configuration
 * reports each, with the file as the source of every finding about its content.
 */
export type ThemeFileOutcome =
  | {
      readonly kind: "file";
      readonly path: string;
      readonly resolution: ThemeResolution;
      readonly findings: ReadonlyArray<ThemeFileFinding>;
    }
  | {
      readonly kind: "unreadable";
      readonly path: string;
      readonly reason: ThemeFileFailureReason;
      readonly detail?: string;
    }
  | {
      readonly kind: "invalid";
      readonly path: string;
      readonly findings: ReadonlyArray<ThemeFileFinding>;
    };

/**
 * What a custom theme file is drawn over: Classic's palette under the file's own name, with every
 * slot synthesized from that palette's tokens. Not Classic's hand-tuned slots: a file theme
 * inherits Classic's tokens and nothing else, and the slots it does not override follow the tokens
 * it does.
 */
function fileThemeBase(name: string): ThemeResolution {
  return { palette: { ...defaultPalette, name }, theme: synthesizeTheme(defaultPalette) };
}

/**
 * Reads one theme file and resolves it, or says why it cannot be used.
 *
 * Its content goes through the theme rule an inline `[theme]` goes through, and its overrides onto
 * {@link fileThemeBase} through the same step the cascade applies a layer's `[theme]` with. Its
 * display name is its file name stem.
 */
export function loadThemeFile(
  filePath: string,
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): ThemeFileOutcome {
  let content: string;
  try {
    // No `existsSync` probe first: the theme catalog has already found this entry, and a read that
    // fails for any reason, a link to nothing included, is reported exactly as a missing file would be.
    content = runtime.readFileSync(filePath);
  } catch (error) {
    return { kind: "unreadable", path: filePath, reason: "unreadable", detail: String(error) };
  }
  let document: Record<string, unknown>;
  try {
    // A TOML document is always a table.
    document = Bun.TOML.parse(content) as Record<string, unknown>;
  } catch (error) {
    return { kind: "unreadable", path: filePath, reason: "unparseable", detail: String(error) };
  }
  if (Object.keys(document).length === 0) {
    return { kind: "unreadable", path: filePath, reason: "empty" };
  }
  const { theme, diagnostics } = validateThemeFile(document);
  if (diagnostics.some((entry) => entry.severity === "error")) {
    return { kind: "invalid", path: filePath, findings: diagnostics };
  }
  const name = path.basename(filePath, ".toml");
  return {
    kind: "file",
    path: filePath,
    resolution: overrideTheme(fileThemeBase(name), themeOverrides(theme)),
    findings: diagnostics,
  };
}
