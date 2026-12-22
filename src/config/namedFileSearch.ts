/**
 * Finding a TOML file by the name a user typed, across an ordered list of search directories.
 *
 * Custom presets and custom themes are both named by their file name, and both follow this one
 * rule, so a name selects the same kind of file whichever of them it names.
 *
 * @remarks
 * A leaf: it imports nothing of the configuration, so the theme loader can reach it without
 * pulling presets in, and presets without pulling in themes.
 */

import path from "node:path";
import type { PlatformRuntime } from "../platform/platformRuntime";

/**
 * A name as the alias match compares it: case folded, trimmed, `-` and `_` dropped, and in Unicode
 * NFC, so `café` typed precomposed matches a stem stored decomposed, as macOS often stores it.
 */
export function normalizeName(str: string): string {
  return str.toLowerCase().trim().replaceAll(/[-_]/g, "").normalize("NFC");
}

/** Whether two names are the same name once both are in Unicode NFC. */
function sameName(left: string, right: string): boolean {
  return left.normalize("NFC") === right.normalize("NFC");
}

/**
 * The spellings of `name` in NFC and in NFD that differ from it as typed, each once, which the
 * second pass of {@link selectNamedFile} tries after the name as typed. A filesystem that ignores
 * the Unicode form finds the entry by any of them; one that minds it, as Linux's does, finds an
 * entry stored in either form.
 */
function otherSpellings(name: string): Array<string> {
  return [...new Set([name.normalize("NFC"), name.normalize("NFD")])].filter(
    (spelling) => spelling !== name,
  );
}

/**
 * Whether `stem` can be a name: it is not blank, has no leading or trailing whitespace, and does
 * not itself end in `.toml` in any case.
 *
 * Any other stem, ` a`, `b `, ` `, `a.toml` or `b.TOML` for example, is never a name: no pass of
 * {@link selectNamedFile} selects it, whatever name is typed, and no listing offers it. This one
 * predicate holds the rule for presets and themes alike.
 */
function isNameStem(stem: string): boolean {
  return stem !== "" && stem === stem.trim() && !stem.toLowerCase().endsWith(".toml");
}

/**
 * Whether `value` holds a path separator (`path.sep`), so it can be a path but never a name:
 * {@link selectNamedFile} selects nothing for it, and `config validate` tells the author that a
 * theme value holding one is a direct path only when it ends in `.toml`. A backslash is an
 * ordinary file-name character on the platforms built, so `back\slash` is a name.
 */
export function holdsPathSeparator(value: string): boolean {
  return value.includes(path.sep);
}

/**
 * The name a search directory entry offers, or null when the entry is not a named TOML file.
 *
 * A named TOML file's name ends in lower-case `.toml`, whatever its stem's case, and its stem is a
 * name ({@link isNameStem}). Lookup's alias pass and each listing of names decide by this one
 * function, and the exact pass takes only a name that is such a stem, so no listing offers a stem
 * this function refuses, and lookup selects no entry it refuses. It judges the name alone; whether
 * the entry is a directory is {@link isDirectoryEntry}'s question, which lookup and each listing
 * ask too.
 */
export function namedFileStem(entry: string): string | null {
  if (!entry.endsWith(".toml")) {
    return null;
  }
  const stem = entry.slice(0, -".toml".length);
  return isNameStem(stem) ? stem : null;
}

/**
 * Whether the search directory entry at `entryPath` is a directory, or a link to one.
 *
 * Such an entry is never a named TOML file, whatever its name: no pass of {@link selectNamedFile}
 * selects it, so lookup goes on to the next entry or directory, and no listing offers its stem. A
 * link to a file still counts, and a link whose target is missing is left to loading, as an entry
 * that vanished is.
 */
function isDirectoryEntry(entryPath: string, runtime: PlatformRuntime): boolean {
  return runtime.statSync(entryPath)?.isDirectory() ?? false;
}

/**
 * The on-disk name of the entry `candidate` finds when that entry is spelled exactly as its own
 * name, compared in one Unicode form ({@link sameName}), or null.
 *
 * On a filesystem that ignores case, `<name>.toml` also finds `Name.TOML`, which is not a named
 * TOML file. A filesystem that ignores the Unicode form, as APFS and HFS+ do, finds `café.toml`
 * typed precomposed when the entry is stored decomposed, and that entry is exactly named. A plain
 * entry's resolved path ends in its on-disk name, so this costs no directory listing. A link resolves
 * to its target's name, not its own, so a link is decided by its own name in a listing of its
 * directory; only a directory that holds a link candidate pays for that listing. A file that vanished
 * fails the check, and so does a directory or a link to one ({@link isDirectoryEntry}): a plain
 * entry's `lstat` already says so, and only a link pays one `stat` for its target. Whether a link's
 * target exists is left to loading.
 */
function exactEntryName(candidate: string, runtime: PlatformRuntime): string | null {
  const entry = runtime.lstatSync(candidate);
  if (entry === null) {
    return null;
  }
  const ownName = path.basename(candidate);
  if (entry.isSymbolicLink()) {
    if (isDirectoryEntry(candidate, runtime)) {
      return null;
    }
    const listed = runtime.readdirSync(path.dirname(candidate));
    // A filesystem that minds the Unicode form found the entry spelled as `ownName`, so it is listed.
    if (listed.includes(ownName)) {
      return ownName;
    }
    return listed.find((name) => sameName(name, ownName)) ?? null;
  }
  if (entry.isDirectory()) {
    return null;
  }
  const onDisk = runtime.realpathSync(candidate);
  if (onDisk === null) {
    return null;
  }
  const onDiskName = path.basename(onDisk);
  return sameName(onDiskName, ownName) ? onDiskName : null;
}

/**
 * The named TOML file `name` selects in `dirs`, or null.
 *
 * Three passes over the search directories, each in directory order. The first takes an entry
 * stored as `<name>.toml` byte for byte, as typed, from any directory. Only when none has one does
 * the second take an exact `<name>.toml` stored precomposed or decomposed ({@link sameName}), and only
 * when none has that does the third take a match that also ignores `-`, `_` and case
 * ({@link normalizeName}). A selected path names the entry as the directory stores it. So an exact
 * name in a later directory wins over a normalized match in an earlier one, and the file a listing
 * offers under a stem is the file that stem selects, a link included, on a filesystem that ignores
 * case or the Unicode form or one that minds them, even when another directory stores the same name
 * in the other form. A name that is not a name stem (blank, padded with whitespace, or ending in
 * `.toml` in any case) selects nothing, nor does one that holds a path separator
 * ({@link holdsPathSeparator}), so no name reaches into a subdirectory of a search directory or out
 * of it, and no pass takes a file whose stem is not one
 * ({@link namedFileStem}). The third pass also skips a file whose stem `reserved` holds, so a caller
 * that answers those names itself before it looks for a file, as theme lookup answers `auto` and
 * the built-in themes, keeps every other spelling of one from reaching the file. No pass takes an
 * entry that is a directory or a link to one ({@link isDirectoryEntry}), reserved or not, so a
 * directory named `<name>.toml` hands the lookup on as a missing file would.
 */
export function selectNamedFile(
  name: string,
  dirs: ReadonlyArray<string>,
  runtime: PlatformRuntime,
  reserved: (stem: string) => boolean = () => false,
): string | null {
  if (!isNameStem(name) || holdsPathSeparator(name)) {
    return null;
  }
  const typed = `${name}.toml`;
  // What the name as typed finds in each directory, kept so the second pass does not look again.
  const asTyped: Array<{ dir: string; entry: string | null }> = [];
  for (const dir of dirs) {
    const entry = exactEntryName(path.join(dir, typed), runtime);
    if (entry === typed) {
      return path.join(dir, typed);
    }
    asTyped.push({ dir, entry });
  }
  const spellings = otherSpellings(name);
  for (const { dir, entry: typedEntry } of asTyped) {
    let entry = typedEntry;
    for (const spelling of spellings) {
      entry ??= exactEntryName(path.join(dir, `${spelling}.toml`), runtime);
    }
    if (entry !== null) {
      return path.join(dir, entry);
    }
  }
  const normalized = normalizeName(name);
  for (const dir of dirs) {
    if (runtime.statSync(dir) === null) {
      continue;
    }
    let files: Array<string>;
    try {
      // By code unit, so the choice is the same under every locale and needs no collation data.
      files = runtime.readdirSync(dir).sort();
    } catch {
      continue;
    }
    const match = files.find((file) => {
      const stem = namedFileStem(file);
      return (
        stem !== null &&
        !reserved(stem) &&
        normalizeName(stem) === normalized &&
        !isDirectoryEntry(path.join(dir, file), runtime)
      );
    });
    if (match) {
      return path.join(dir, match);
    }
  }
  return null;
}
