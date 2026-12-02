/** Fail-soft filesystem queries built on {@link PlatformRuntime}. */

import type { FileStat, PlatformRuntime } from "./platformRuntime";

/** Read a UTF-8 file, returning `null` when missing or unreadable. */
export function safeRead(filePath: string, runtime: PlatformRuntime): string | null {
  try {
    return runtime.readFileSync(filePath);
  } catch {
    return null;
  }
}

/** Stat the final target of a path, returning `null` when missing or unreadable. */
export function safeStat(filePath: string, runtime: PlatformRuntime): FileStat | null {
  try {
    return runtime.statSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Stat a name without following its final symbolic link, returning `null` when missing or
 * unreadable. The only stat a deletion path may use.
 *
 * {@link safeStat} answers "what is at the end of this name", which is the right question for
 * reading a claim and the wrong one for removing a file: a `<hash>.json` that is a symbolic link to
 * somebody's notes stats as a plain file of the right age, and unlinking through the resolved
 * target is how a cache sweep destroys data agent-statusbar never wrote. Every caller that counts,
 * recurses into, or removes an entry asks this instead, and treats a link as a foreign object to
 * be left exactly where it is.
 */
export function safeLstat(filePath: string, runtime: PlatformRuntime): FileStat | null {
  try {
    return runtime.lstatSync(filePath);
  } catch {
    return null;
  }
}

/** List a directory's entry names, returning an empty list when missing or unreadable. */
export function safeReaddir(directory: string, runtime: PlatformRuntime): Array<string> {
  try {
    return runtime.readdirSync(directory);
  } catch {
    return [];
  }
}
