/**
 * A named-file catalog: one kind of thing a user selects by name (a preset, a theme), answered by
 * one rule for lookup and listing alike.
 *
 * A kind is built from its parameters ({@link NamedFileKind}): its special names, its built-in
 * names and the fold rule that matches a typed name against them, its search directories, the stem
 * a bare name searches for, and its direct-path rule. The file fold rule is
 * {@link selectNamedFile}'s, with every stem that folds to a special or built-in name reserved.
 *
 * {@link NamedFileCatalog.names} is defined by {@link NamedFileCatalog.resolve}: it offers a
 * directory entry's stem only when resolving that stem selects that very entry. So every offered
 * name selects what it was offered for by construction, and a listing cannot drift from lookup.
 *
 * @remarks
 * A leaf beside {@link selectNamedFile}: it imports nothing of the configuration, and it asks for a
 * kind's search directories only once a name is neither special nor built in, so a caller can keep
 * the code that finds them behind a lazy boundary.
 */

import path from "node:path";
import { namedFileStem, selectNamedFile } from "./namedFileSearch";
import type { PlatformRuntime } from "../platform/platformRuntime";

/**
 * What one name resolves to.
 *
 * - `special`: a name the kind answers itself and that has no value, as a theme's `auto`.
 * - `builtin`: a built-in, under its canonical name, with its value.
 * - `file`: the named file a bare name selects in the search directories.
 * - `path`: the file a direct path names, which exists.
 * - `not-found`: none of these.
 */
export type NamedFileEntry<T> =
  | { readonly kind: "special"; readonly name: string }
  | { readonly kind: "builtin"; readonly name: string; readonly value: T }
  | NamedFileOnDisk;

/** The outcomes of a lookup's on-disk step: a direct path, a searched file, or nothing. */
type NamedFileOnDisk =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "path"; readonly path: string }
  | { readonly kind: "not-found" };

/** One kind's catalog, bound to the runtime whose directories and working directory it reads. */
export interface NamedFileCatalog<T> {
  /** What `name` selects, trimmed first: a special name, then a built-in, then the disk. */
  resolve(name: string): NamedFileEntry<T>;
  /**
   * The names the kind offers: its special names, then its built-in names, then, in directory
   * order, each custom stem that {@link NamedFileCatalog.resolve} maps back to the entry it was
   * listed from. The entries taken from each directory listing are capped at the kind's
   * `listingCap`, and a directory that cannot be listed offers nothing.
   */
  names(): Array<string>;
}

/** The parameters that make one kind. */
interface NamedFileKind<T> {
  /** Names answered before any built-in, with no value, in the order they are offered. */
  readonly specialNames: ReadonlyArray<string>;
  /** The built-in names, canonical, in the order they are offered. */
  readonly builtinNames: ReadonlyArray<string>;
  /** A built-in's value, read only once a name has selected it. */
  builtin(name: string): T;
  /**
   * The key a trimmed name is compared by against the special and built-in names, each folded the
   * same way. It also reserves a stem: no pass of {@link selectNamedFile} takes a file whose stem
   * folds to a special or built-in name, and no listing offers it, because lookup answers that
   * name before it searches.
   */
  fold(name: string): string;
  /** Whether a trimmed name is a path to a file, read relative to `runtime.cwd()`. */
  isDirectPath(name: string): boolean;
  /** The name a trimmed bare name searches the directories for. */
  searchName(name: string): string;
  /** The directories searched, in order. Asked for only once the in-process steps miss. */
  searchDirs(runtime: PlatformRuntime): ReadonlyArray<string>;
  /** The most entries of one directory listing that {@link NamedFileCatalog.names} considers. */
  readonly listingCap?: number;
}

/**
 * Wraps a lookup's on-disk step, the direct path and the search, so a caller can answer it from
 * what it already found. `find` runs the step itself.
 */
type NamedFileOnDiskStep = (find: () => NamedFileOnDisk) => NamedFileOnDisk;

/** A kind, ready to bind to a runtime: its fold of every special and built-in name, made once. */
export function namedFileKind<T>(
  kind: NamedFileKind<T>,
): (runtime: PlatformRuntime, onDisk?: NamedFileOnDiskStep) => NamedFileCatalog<T> {
  const special = new Map(kind.specialNames.map((name) => [kind.fold(name), name]));
  const builtins = new Map<string, string>();
  for (const name of kind.builtinNames) {
    const key = kind.fold(name);
    if (!builtins.has(key)) {
      builtins.set(key, name);
    }
  }
  const reserved = (stem: string): boolean => {
    const key = kind.fold(stem);
    return special.has(key) || builtins.has(key);
  };

  return (runtime, onDisk = (find) => find()) => {
    const findOnDisk = (name: string, dirs: () => ReadonlyArray<string>): NamedFileOnDisk => {
      if (kind.isDirectPath(name)) {
        const filePath = path.resolve(runtime.cwd(), name);
        return runtime.statSync(filePath) === null
          ? { kind: "not-found" }
          : { kind: "path", path: filePath };
      }
      const found = selectNamedFile(kind.searchName(name), dirs(), runtime, reserved);
      return found === null ? { kind: "not-found" } : { kind: "file", path: found };
    };

    const resolveIn = (
      name: string,
      dirs: () => ReadonlyArray<string>,
      step: NamedFileOnDiskStep,
    ): NamedFileEntry<T> => {
      const trimmed = name.trim();
      const key = kind.fold(trimmed);
      const specialName = special.get(key);
      if (specialName !== undefined) {
        return { kind: "special", name: specialName };
      }
      const builtinName = builtins.get(key);
      if (builtinName !== undefined) {
        return { kind: "builtin", name: builtinName, value: kind.builtin(builtinName) };
      }
      return step(() => findOnDisk(trimmed, dirs));
    };

    return {
      resolve: (name) => resolveIn(name, () => kind.searchDirs(runtime), onDisk),
      names: () => {
        const offered = [...kind.specialNames, ...kind.builtinNames];
        const seen = new Set(offered);
        const dirs = kind.searchDirs(runtime);
        for (const dir of dirs) {
          let entries: Array<string>;
          try {
            entries = runtime.readdirSync(dir).slice(0, kind.listingCap);
          } catch {
            continue;
          }
          for (const entry of entries) {
            const stem = namedFileStem(entry);
            if (stem === null || seen.has(stem)) {
              continue;
            }
            const found = resolveIn(
              stem,
              () => dirs,
              (find) => find(),
            );
            if (found.kind === "file" && found.path === path.join(dir, entry)) {
              offered.push(stem);
              seen.add(stem);
            }
          }
        }
        return offered;
      },
    };
  };
}
