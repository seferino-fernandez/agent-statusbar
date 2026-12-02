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

const DEEP_FROZEN = new WeakSet<object>();

/** Whether `value` has already been deeply frozen through {@link deepFreeze} or {@link markDeepFrozen}. */
export function isDeepFrozen(value: unknown): boolean {
  return typeof value === "object" && value !== null && DEEP_FROZEN.has(value);
}

/**
 * Freeze a shallow leaf object (all properties are primitives or already deeply frozen) and record
 * it so {@link deepFreeze} skips it in O(1).
 */
export function markDeepFrozen<T extends object>(value: T): T {
  Object.freeze(value);
  DEEP_FROZEN.add(value);
  return value;
}

/**
 * Deeply freeze an object graph in place, tolerating shared references and cycles.
 *
 * Subtrees already frozen through {@link deepFreeze} or {@link markDeepFrozen} are skipped in O(1).
 */
export function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || DEEP_FROZEN.has(value)) {
    return value;
  }
  const seen = new WeakSet<object>();
  const freeze = (node: unknown): void => {
    if (typeof node !== "object" || node === null || DEEP_FROZEN.has(node) || seen.has(node)) {
      return;
    }
    seen.add(node);
    if (Array.isArray(node)) {
      for (let index = 0; index < node.length; index++) {
        freeze(node[index]);
      }
    } else {
      for (const key in node) {
        if (Object.hasOwn(node, key)) {
          freeze((node as Record<string, unknown>)[key]);
        }
      }
    }
    Object.freeze(node);
    DEEP_FROZEN.add(node);
  };
  freeze(value);
  return value;
}
