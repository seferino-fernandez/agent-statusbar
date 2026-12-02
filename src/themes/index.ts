import path from "node:path";
import { namedFileKind } from "../config/namedFileCatalog";
import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { BUILTIN_PALETTES, BUILTIN_THEMES } from "./data";
import type { ThemeFileOutcome, loadThemeFile, themePaths as loaderThemePaths } from "./loader";
import type { ThemeResolution } from "./types";

export * from "./types";
export * from "./synthesis";
export * from "./icons";
export * from "./data";
export type { ThemeFileFailureReason } from "./loader";

/** The loader functions this module calls, read from the loader module it requires lazily. */
interface ThemeLoader {
  readonly themePaths: typeof loaderThemePaths;
  readonly loadThemeFile: typeof loadThemeFile;
}

function themeLoader(): ThemeLoader {
  // oxlint-disable-next-line typescript/no-require-imports -- a synchronous lazy load keeps the theme loader off the status line's cold start; import() is asynchronous
  return require("./loader") as ThemeLoader;
}

/** Authored theme I/O stays behind the canonical ThemeEngine's lazy boundary. */
function themePaths(runtime: PlatformRuntime = getDefaultPlatformRuntime()): Array<string> {
  return themeLoader().themePaths(runtime);
}

/** The most entries of one theme directory listing that are offered as near-name suggestions. */
const MAX_THEME_LISTING = 256;

/** `auto`, the one theme name with no value: a selection policy, not a registry alias. */
const THEME_SPECIAL_NAMES = ["auto"];

/** The names a theme value selects without a file, in the order the catalog offers them. */
export const THEME_IN_PROCESS_NAMES: ReadonlyArray<string> = Object.freeze([
  ...THEME_SPECIAL_NAMES,
  ...Object.keys(BUILTIN_THEMES),
]);

/** The built-in theme and palette under `name`, a key both registries hold. */
function builtinResolution(name: string): ThemeResolution {
  const theme = BUILTIN_THEMES[name];
  const palette = BUILTIN_PALETTES[name];
  if (theme === undefined || palette === undefined) {
    throw new Error(`No built-in theme is named '${name}'`);
  }
  return { theme, palette };
}

/**
 * The theme kind's named-file catalog.
 *
 * `auto` is a selection policy, not a registry alias, so it is a special name with no value
 * rather than a built-in entry. A name is compared with `auto` and the built-in keys lower-cased
 * and trimmed, with a `.toml` suffix dropped, so `nord.toml` is Nord. The same strict fold
 * reserves a file stem, so `Nord.toml` is never selected or offered, while `n_ord` is an ordinary
 * custom name. A value is a direct path only when it ends in `.toml` and holds a separator. Any
 * other value holding one names no theme, and a bare `.toml` value searches for the name without
 * its suffix. The search directories come from the loader, which is required only once a name is
 * neither `auto` nor built in.
 */
export const themeCatalog = namedFileKind<ThemeResolution>({
  specialNames: THEME_SPECIAL_NAMES,
  builtinNames: Object.keys(BUILTIN_THEMES),
  builtin: builtinResolution,
  fold: (name) => {
    const folded = name.toLowerCase();
    return folded.endsWith(".toml") ? folded.slice(0, -".toml".length) : folded;
  },
  isDirectPath: (name) => name.endsWith(".toml") && name.includes(path.sep),
  searchName: (name) =>
    name.toLowerCase().endsWith(".toml") ? name.slice(0, -".toml".length) : name,
  searchDirs: themePaths,
  listingCap: MAX_THEME_LISTING,
});

/**
 * The custom theme stems the search path offers, for near-name suggestions: the theme catalog's
 * names after {@link THEME_IN_PROCESS_NAMES}. Bounded; never throws.
 */
export function themeFileNames(
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): Array<string> {
  return themeCatalog(runtime).names().slice(THEME_IN_PROCESS_NAMES.length);
}

/**
 * Resolutions already paid for within one cascade.
 *
 * Search-path discovery can check an exact spelling in each of three directories, then list each
 * of them, plus one read, and one cascade can name a theme four times over: a preset's, the global
 * document's, an agent preset's, and the agent's.
 *
 * The cache a caller passes in lives exactly as long as that caller wants it to, and `cascade`
 * (`src/config/cascade.ts`) makes a fresh one per resolution. That scope is the design: a
 * process-lifetime cache keyed on the runtime would answer the second render of a long-lived host
 * with the first render's disk. Three things can change between two resolutions in one process
 * (the search path, whether the file exists, and the file's contents), and a cache that outlives
 * the resolution is wrong about all three. The `PlatformRuntime` is not a safe key for that,
 * because the default runtime is a process-wide singleton reading a mutable environment and a
 * mutable disk.
 *
 * The key still carries the search path beside the name, so that even inside one resolution the
 * cache cannot answer for a directory list it was not built against. The value is the whole hit,
 * so a second lookup of the same file still carries the warnings the first one found in it.
 */
export type ThemeResolutionCache = Map<string, ThemeFileHit>;

/** A custom theme file that loaded, with the warnings its content drew. */
type ThemeFileHit = Extract<ThemeFileOutcome, { kind: "file" }>;

/** A cache for one resolution. Held by the caller; nothing here keeps a reference to it. */
export function createThemeResolutionCache(): ThemeResolutionCache {
  return new Map();
}

/** What ThemeAuto selected: the built-in theme, and the `COLORTERM` it read to pick it. */
interface ThemeAutoSelection {
  name: "agent-statusbar" | "classic";
  colorterm: string | undefined;
}

/**
 * Detect the one automatic theme selection shared by rendering and doctor output.
 *
 * `COLORTERM` is advisory rather than a full terminal capability database. The two spellings in
 * common use are deliberately the whole rule: guessing from `TERM` would make an SSH or tmux
 * session claim colour depth it may not preserve.
 */
export function detectThemeSelection(
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): ThemeAutoSelection {
  const colorterm = runtime.env("COLORTERM");
  const normalized = colorterm?.trim().toLowerCase();
  return {
    name: normalized === "truecolor" || normalized === "24bit" ? "agent-statusbar" : "classic",
    colorterm,
  };
}

/**
 * What one theme name resolves to.
 *
 * `auto` and `builtin` are answered from in-process data. `file` is a custom theme file that loaded,
 * with its path and the warnings its content drew; `unreadable` is one that was found and could
 * not be read, parsed, or found to set anything, with its path and the reason; `invalid` is one
 * whose content the theme rule rejected, with every finding; `not-found` is a name that is neither
 * a built-in nor a file on the search path.
 */
export type ThemeLookup =
  | { readonly kind: "auto" }
  | { readonly kind: "builtin"; readonly resolution: ThemeResolution }
  | ThemeFileOutcome
  | { readonly kind: "not-found" };

/**
 * What `name` selects, by the theme catalog, which {@link resolveTheme} and {@link lookupTheme}
 * share. The cache wraps only the on-disk step, so a name the catalog answers in process, `auto`
 * or a built-in, never reaches the loader.
 */
function lookup(
  name: string,
  runtime: PlatformRuntime,
  cache: ThemeResolutionCache | undefined,
): ThemeLookup {
  let key = "";
  let cached: ThemeFileHit | undefined;
  const found = themeCatalog(runtime, (find) => {
    // The search path is part of the question, so it is part of the key: `AGENT_STATUSBAR_THEMES_DIR`
    // moving turns the same name into a different theme.
    key = `${themePaths(runtime).join("\u0000")}\u0000${name}`;
    cached = cache?.get(key);
    return cached ? { kind: "file", path: cached.path } : find();
  }).resolve(name);

  if (found.kind === "special") {
    return { kind: "auto" };
  }
  if (found.kind === "builtin") {
    return { kind: "builtin", resolution: found.value };
  }
  if (found.kind === "not-found") {
    return found;
  }
  if (cached) {
    return cached;
  }
  // The catalog has found the entry, so `loadThemeFile` reads it without a second stat.
  const loaded = themeLoader().loadThemeFile(found.path, runtime);
  // A miss is deliberately not cached. "This theme does not exist" is the one answer that a file
  // appearing on disk can falsify, and the saving is an lstat, a stat and a listing per search
  // directory against a name that was going to fall back to the default theme anyway.
  if (loaded.kind === "file") {
    cache?.set(key, loaded);
  }
  return loaded;
}

/**
 * Answer what `name` resolves to, exactly as {@link resolveTheme} would select it.
 *
 * This is the validator's question, so it stays off the render fast path: rendering asks
 * {@link resolveTheme}, which shares the same lookup but never calls this. Pass the cache the
 * later cascade will use, and a custom theme file is read once for both.
 */
export function lookupTheme(
  name: string,
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
  cache?: ThemeResolutionCache,
): ThemeLookup {
  return lookup(name, runtime, cache);
}

/**
 * The theme one `name` selects. Absent or blank selects `auto`, which is also what an authored
 * configuration with no `name` in any layer selects.
 */
export function resolveTheme(
  themeName?: string,
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
  cache?: ThemeResolutionCache,
): ThemeResolution {
  const fallback = (): ThemeResolution => {
    const selection = detectThemeSelection(runtime).name;
    return builtinResolution(selection);
  };
  if (typeof themeName !== "string" || !themeName) {
    return fallback();
  }

  // Any answer but a theme (`auto`, a miss, or a file that could not be used) renders `auto`.
  // Authored configuration reports the last two as errors before it gets here.
  const found = lookup(themeName, runtime, cache);
  return found.kind === "builtin" || found.kind === "file" ? found.resolution : fallback();
}
