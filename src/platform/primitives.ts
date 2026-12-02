/**
 * Pure, dependency-free primitives shared across layers.
 *
 * This module imports nothing so any layer (`platform`, `text`, `config`, `providers`, `install`,
 * `readings`, `widgets`, `workspace`) can share one statement of plain-object guards, error
 * extraction, BOM stripping, POSIX single-quoting, and deep freezing without introducing upward
 * dependencies.
 */

const UTF8_BOM = 0xfe_ff;

/**
 * Whether `value` is a plain object or an object created with a null prototype.
 *
 * Excludes `null`, arrays, and exotic built-ins (`Date`, `Temporal`, `RegExp`, `Map`, `Set`), so
 * both JSON wire payloads and `Bun.TOML.parse` tables share one guard.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Human-readable message for an unknown thrown value. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** POSIX error code (`ENOENT`, `EEXIST`, ...) from an unknown thrown value, when present. */
export function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Strip a leading UTF-8 BOM (U+FEFF), if present. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === UTF8_BOM ? text.slice(1) : text;
}

/** Wrap a string as one POSIX shell word using single quotes. */
export function quoteShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Deeply freeze an object graph in place, tolerating shared references and cycles.
 */
export function deepFreeze<T>(value: T): T {
  const seen = new WeakSet<object>();
  const freeze = (node: unknown): void => {
    if (typeof node !== "object" || node === null || seen.has(node)) {
      return;
    }
    seen.add(node);
    for (const child of Object.values(node)) {
      freeze(child);
    }
    Object.freeze(node);
  };
  freeze(value);
  return value;
}
