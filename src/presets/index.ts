import path from "node:path";
import { createFinding } from "../config/finding";
import { deepFreeze } from "../platform/primitives";
import { namedFileKind } from "../config/namedFileCatalog";
import { normalizeName } from "../config/namedFileSearch";
import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { BUILTIN_PRESETS } from "./data";
import type { BuiltinPresetName } from "./data";
import { loadPresetFromFile, presetSearchPaths } from "./loader";
import type { FailedPresetResolution, PresetResolution } from "./types";

export * from "./types";
export * from "./data";
export * from "./loader";

function notFound(name: string): FailedPresetResolution {
  const source = name.trim() || "<preset>";
  return {
    status: "failed",
    source,
    diagnostics: [
      createFinding({
        code: "preset.not_found",
        severity: "error",
        source,
        path: "$",
        message: `Unknown preset '${name}'.`,
      }),
    ],
  };
}

const builtinResolutions = new Map<BuiltinPresetName, PresetResolution>();

/**
 * A built-in's canonical resolution: a detached copy of its table, exactly as the table states it.
 *
 * Nothing is added to it. Whether a widget absorbs the row's slack is the compositor's rule, so a
 * built-in carries `flex` only where its table writes one, as an authored document does.
 *
 * Built-ins are trusted constants on every path, bare or authored. Their author is
 * this repository, so no process runs the preset validator over them. Instead
 * `test/presets/presets.test.ts` holds every table to the grammar an authored document goes
 * through, and requires this resolution to be identical to the validator's.
 *
 * Memoized because the tables cannot change at runtime, and `findPreset` is called once per
 * scope per resolve.
 */
const EMPTY_PRESET_DIAGNOSTICS = deepFreeze<ReadonlyArray<never>>([]);

function resolveBuiltinPreset(name: BuiltinPresetName): PresetResolution {
  const cached = builtinResolutions.get(name);
  if (cached) {
    return cached;
  }
  const resolution: PresetResolution = deepFreeze({
    status: "resolved",
    source: `<builtin:${name}>`,
    diagnostics: EMPTY_PRESET_DIAGNOSTICS,
    fragment: BUILTIN_PRESETS[name],
  });
  builtinResolutions.set(name, resolution);
  return resolution;
}

/**
 * The preset kind's named-file catalog. A name is compared with the built-in keys by
 * {@link normalizeName}, so `POWER-LINE` is `powerline`, and a file whose stem folds to a built-in
 * is never selected or offered. A value holding a separator, or ending in `.toml`, is a direct path.
 */
export const presetCatalog = namedFileKind<BuiltinPresetName>({
  specialNames: [],
  builtinNames: Object.keys(BUILTIN_PRESETS),
  builtin: (name) => name as BuiltinPresetName,
  fold: normalizeName,
  isDirectPath: (name) => name.endsWith(".toml") || name.includes(path.sep),
  searchName: (name) => name,
  searchDirs: presetSearchPaths,
});

export function findPreset(
  name: string,
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): PresetResolution {
  if (typeof name !== "string" || !name.trim()) {
    return notFound(typeof name === "string" ? name : "");
  }
  const trimmed = name.trim();

  const found = presetCatalog(runtime).resolve(trimmed);
  if (found.kind === "builtin") {
    return resolveBuiltinPreset(found.value);
  }
  if (found.kind === "file" || found.kind === "path") {
    return loadPresetFromFile(found.path, runtime);
  }
  return notFound(trimmed);
}

/**
 * The built-in names, then the stem of each custom preset file that selects that file: the preset
 * catalog's names. A stem that normalizes to a built-in's name selects the built-in, a stem that is
 * not a name (`namedFileStem`) selects nothing, and an entry that is a directory or a link to
 * one is skipped by lookup, so none of them is listed.
 */
export function listPresets(runtime: PlatformRuntime = getDefaultPlatformRuntime()): Array<string> {
  return presetCatalog(runtime).names();
}
