/**
 * A streaming byte pruner for one JSONL record too large for the transcript cursor's per-call
 * budget.
 *
 * The cursor (`transcriptCursor.ts`) never holds more than one budget of a record, so a record
 * past it cannot be handed to an interpreter as written. This module shrinks it instead, one chunk
 * at a time as the cursor reads it, into a record the interpreter can parse:
 *
 * - Bytes outside strings are copied as they are.
 * - At most {@link PRUNED_STRING_BYTES} bytes of each string's content are kept, keys included. The
 *   cut falls before an escape or a UTF-8 sequence that would not fit whole, so what is kept is
 *   still a JSON string. Nothing marks the cut. A cut string's closing quote is written when the
 *   source string's own quote arrives, and the rest of its content is skipped with `indexOf`.
 * - The record handed over, closers included, is at most the caller's `maxBytes`. Before a byte
 *   would break that cap, or nesting would go deeper than {@link PRUNED_DEPTH_MAX}, the pruner
 *   freezes: it rolls back to the last value boundary, closes the containers still open, and skips
 *   the rest of the line.
 * - A line that is not JSON is rejected, by a check made per byte while copying: the first
 *   non-whitespace byte must open an object or array; outside strings only JSON whitespace,
 *   structural bytes, number bytes and the letters of `true`, `false` and `null` may appear; a
 *   closer must match what it closes; nothing but whitespace may follow the top-level value; and no
 *   byte inside a string may be below 0x20. Token order, literal spelling, number syntax and UTF-8
 *   validity are not checked: a line with only those faults is handed over and fails to parse
 *   there, as a malformed line under the budget does.
 *
 * Between calls a pruner is exactly its {@link RecordPruner.skeleton} and {@link RecordPruner.skip}:
 * everything else is rebuilt by re-lexing the skeleton ({@link resumeRecordPruner}).
 *
 * This module imports nothing and knows no provider's fields: the caller passes in the cap.
 */

/** Bytes of each string's content a pruned record keeps. */
export const PRUNED_STRING_BYTES = 1024;

/** The deepest nesting a pruned record keeps; a deeper container freezes the record. */
export const PRUNED_DEPTH_MAX = 64;

/**
 * The one fact a skeleton cannot show about where a pruner is.
 *
 * - `"none"`: copying.
 * - `"string"`: inside a string already cut.
 * - `"escape"`: inside a cut string, and the last byte fed was an escaping backslash.
 * - `"rest"`: frozen; the skeleton is the final closed record.
 */
export type PrunerSkip = "none" | "string" | "escape" | "rest";

/** What one {@link RecordPruner.feed} call reached. */
type PrunerFeed =
  /** Every byte was fed and the line has not ended. */
  | { readonly kind: "open" }
  /** The line is not JSON; the pruner is spent, and the caller skips to the newline itself. */
  | { readonly kind: "rejected" }
  /** The line ended at the newline before `next`; `record` is what the pruner hands over. */
  | { readonly kind: "ended"; readonly record: string | null; readonly next: number };

const NEWLINE = 0x0a;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const LETTER_U = 0x75;

/** Byte classes outside a string; any byte of neither class is structural or not JSON. */
const WHITESPACE = 1;
const LITERAL = 2;

/** Each byte's class outside a string: whitespace, a number or literal byte, or 0 for neither. */
const BYTE_CLASS = new Uint8Array(256);
for (const byte of [0x20, 0x09, 0x0d, NEWLINE]) {
  BYTE_CLASS[byte] = WHITESPACE;
}
for (const char of "-+.0123456789eEtruefalsn") {
  BYTE_CLASS[char.charCodeAt(0)] = LITERAL;
}

/** Why copying one byte stopped short of copying it. */
const COPIED = 0;
const REJECT = 1;
const CUT = 2;
const FROZEN = 3;
type CopyResult = typeof COPIED | typeof REJECT | typeof CUT | typeof FROZEN;

/** The number of consecutive backslashes ending just before `end`, looking no further back than `start`. */
function backslashesBefore(bytes: Uint8Array, start: number, end: number): number {
  let index = end;
  while (index > start && bytes[index - 1] === BACKSLASH) {
    index--;
  }
  return end - index;
}

/**
 * One oversized record being pruned: its skeleton so far, and the lexer state that skeleton
 * implies.
 */
export class RecordPruner {
  readonly #maxBytes: number;
  #out: Buffer;
  #length = 0;
  #skip: PrunerSkip = "none";
  /** True while re-lexing a persisted skeleton: no byte is written, cut, capped or frozen. */
  #lexing = false;
  #started = false;
  /** The open containers, as their opening bytes. */
  #stack: Array<number> = [];
  /** The innermost container is an object whose next string is a key. */
  #expectKey = false;
  #inString = false;
  #stringIsKey = false;
  /** Content bytes kept of the string being copied. */
  #kept = 0;
  /** The last byte copied in this string was an escaping backslash. */
  #escape = false;
  /** Hex digits of a `\\u` escape still to copy. */
  #hexLeft = 0;
  /** A number or literal is being copied; it completes when its delimiter arrives. */
  #inLiteral = false;
  /** Skeleton length just after the last complete value or opening bracket. */
  #boundary = 0;

  constructor(maxBytes: number, preallocate = true) {
    this.#maxBytes = maxBytes;
    this.#out = preallocate ? Buffer.allocUnsafe(maxBytes + 1) : Buffer.alloc(0);
  }

  /** The pruned output so far: the final closed record once {@link skip} is `"rest"`. */
  get skeleton(): Uint8Array {
    return this.#out.subarray(0, this.#length);
  }

  /** Base64 encoding of the pruned output so far, without copying the underlying buffer. */
  skeletonBase64(): string {
    return this.#length === 0 ? "" : this.#out.toString("base64", 0, this.#length);
  }

  get skip(): PrunerSkip {
    return this.#skip;
  }

  /**
   * Feed the line's next bytes, from `from`, up to the first newline or the end of `bytes`.
   * Feeding a line whole, or in pieces split anywhere, gives the same output.
   */
  feed(bytes: Uint8Array, from = 0): PrunerFeed {
    const newline = bytes.indexOf(NEWLINE, from);
    const line = newline < 0 ? bytes : bytes.subarray(0, newline);
    const lineLen = line.length;
    let at = from;
    while (at < lineLen) {
      if (this.#skip === "rest") {
        break;
      }
      if (this.#skip === "string" || this.#skip === "escape") {
        at = this.#skipCutString(line, at);
        continue;
      }
      // Fast bulk path for ordinary printable ASCII bytes inside a string (no escapes, no UTF-8
      // multibyte sequences, no closing quote).
      if (this.#inString && !this.#escape && this.#hexLeft === 0) {
        const roomForString = PRUNED_STRING_BYTES - this.#kept;
        const roomForRecord = this.#maxBytes - this.#need();
        const maxCopy = Math.min(roomForString, roomForRecord, lineLen - at);
        if (maxCopy > 0) {
          let end = at;
          const limit = at + maxCopy;
          while (end < limit) {
            const b = line[end];
            if (b === undefined || b < 0x20 || b >= 0x80 || b === QUOTE || b === BACKSLASH) {
              break;
            }
            end++;
          }
          const count = end - at;
          if (count > 0) {
            if (this.#length + count > this.#out.length) {
              const grown = Buffer.allocUnsafe(
                Math.max(this.#out.length * 2, this.#length + count),
              );
              grown.set(this.#out.subarray(0, this.#length));
              this.#out = grown;
            }
            this.#out.set(line.subarray(at, end), this.#length);
            this.#length += count;
            this.#kept += count;
            at = end;
            continue;
          }
        }
      }
      const byte = line[at];
      if (byte === undefined) {
        break;
      }
      const result = this.#copy(byte);
      if (result === REJECT) {
        return { kind: "rejected" };
      }
      if (result !== CUT) {
        at++;
      }
    }
    if (newline < 0) {
      return { kind: "open" };
    }
    return { kind: "ended", record: this.handOver(), next: newline + 1 };
  }

  /**
   * The record this pruner hands over at its line's end: the frozen record, the complete one, or
   * null when the top-level value never closed. A truncated line is never repaired into a record.
   */
  handOver(): string | null {
    const closed = this.#started && this.#stack.length === 0 && !this.#inString;
    if (this.#skip !== "rest" && !closed) {
      return null;
    }
    return this.#out.toString("utf8", 0, this.#length);
  }

  /** Re-lex a persisted skeleton into this fresh pruner; false where the lexer rejects a byte. */
  lex(skeleton: Uint8Array, skip: PrunerSkip): boolean {
    const needed = Math.max(this.#maxBytes, skeleton.length) + 1;
    if (this.#out.length < needed) {
      this.#out = Buffer.allocUnsafe(needed);
    }
    this.#out.set(skeleton);
    this.#lexing = true;
    let accepted = true;
    const len = skeleton.length;
    let at = 0;
    while (at < len) {
      if (this.#inString && !this.#escape && this.#hexLeft === 0) {
        let end = at;
        while (end < len) {
          const b = skeleton[end];
          if (b === undefined || b < 0x20 || b === QUOTE || b === BACKSLASH) {
            break;
          }
          end++;
        }
        const count = end - at;
        if (count > 0) {
          this.#length += count;
          this.#kept += count;
          at = end;
          continue;
        }
      }
      const byte = skeleton[at];
      if (byte === undefined || this.#copy(byte) === REJECT) {
        accepted = false;
        break;
      }
      at++;
    }
    this.#lexing = false;
    this.#length = skeleton.length;
    this.#skip = skip;
    return accepted;
  }

  /** Inside a string, including a cut string whose closing quote has not arrived yet. */
  get inString(): boolean {
    return this.#inString;
  }

  /** The skeleton is one closed top-level value. */
  get closed(): boolean {
    return this.#started && this.#stack.length === 0 && !this.#inString;
  }

  /** What closing every open container, and a pending string's quote, would add. */
  #need(): number {
    return this.#length + this.#stack.length + (this.#inString ? 1 : 0);
  }

  /** Write one byte, unless doing so would leave no room to close the record within the cap. */
  #put(byte: number, needDelta: number): boolean {
    if (this.#lexing) {
      this.#length++;
      return true;
    }
    if (this.#need() + needDelta > this.#maxBytes) {
      return false;
    }
    this.#write(byte);
    return true;
  }

  /** Write one byte the cap has already reserved room for. */
  #emit(byte: number): void {
    if (this.#lexing) {
      this.#length++;
    } else {
      this.#write(byte);
    }
  }

  #write(byte: number): void {
    if (this.#length === this.#out.length) {
      const grown = Buffer.allocUnsafe(this.#out.length * 2);
      grown.set(this.#out);
      this.#out = grown;
    }
    this.#out[this.#length++] = byte;
  }

  /**
   * Freeze: roll back to the last value boundary, dropping the member or element being written
   * with any dangling key, colon or comma, and close the containers still open. Before the
   * top-level value opens there is nothing to keep, so the line is rejected instead.
   */
  #freeze(): CopyResult {
    if (!this.#started) {
      return REJECT;
    }
    this.#length = this.#boundary;
    for (let depth = this.#stack.length - 1; depth >= 0; depth--) {
      this.#write(this.#stack[depth] === OPEN_OBJECT ? CLOSE_OBJECT : CLOSE_ARRAY);
    }
    this.#stack = [];
    this.#inString = false;
    this.#inLiteral = false;
    this.#skip = "rest";
    return FROZEN;
  }

  /** Copy one byte of the line, deciding what it means for the skeleton. */
  #copy(byte: number): CopyResult {
    if (this.#inString) {
      return this.#copyStringByte(byte);
    }
    const kind = BYTE_CLASS[byte];
    if (this.#inLiteral && kind !== LITERAL) {
      this.#inLiteral = false;
      this.#boundary = this.#length;
    }
    if (kind === WHITESPACE) {
      return this.#put(byte, 1) ? COPIED : this.#freeze();
    }
    const open = this.#stack.length > 0;
    if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
      return open || !this.#started ? this.#open(byte) : REJECT;
    }
    if (!open) {
      return REJECT;
    }
    const top = this.#stack.at(-1);
    switch (byte) {
      case CLOSE_OBJECT:
      case CLOSE_ARRAY:
        if (top !== (byte === CLOSE_OBJECT ? OPEN_OBJECT : OPEN_ARRAY)) {
          return REJECT;
        }
        // A closer was reserved when its container opened, so it always fits.
        this.#emit(byte);
        this.#stack.pop();
        this.#expectKey = false;
        this.#boundary = this.#length;
        return COPIED;
      case QUOTE:
        if (!this.#put(byte, 2)) {
          return this.#freeze();
        }
        this.#inString = true;
        this.#stringIsKey = top === OPEN_OBJECT && this.#expectKey;
        this.#kept = 0;
        this.#escape = false;
        this.#hexLeft = 0;
        return COPIED;
      case COMMA:
        if (!this.#put(byte, 1)) {
          return this.#freeze();
        }
        this.#expectKey = top === OPEN_OBJECT;
        return COPIED;
      case COLON:
        return this.#put(byte, 1) ? COPIED : this.#freeze();
      default:
        if (kind !== LITERAL) {
          return REJECT;
        }
        if (!this.#put(byte, 1)) {
          return this.#freeze();
        }
        this.#inLiteral = true;
        return COPIED;
    }
  }

  #open(byte: number): CopyResult {
    if (!this.#lexing && this.#stack.length >= PRUNED_DEPTH_MAX) {
      return this.#freeze();
    }
    if (!this.#put(byte, 2)) {
      return this.#freeze();
    }
    this.#stack.push(byte);
    this.#started = true;
    this.#expectKey = byte === OPEN_OBJECT;
    this.#boundary = this.#length;
    return COPIED;
  }

  /** Copy one content byte of a string not yet cut, or cut it here. */
  #copyStringByte(byte: number): CopyResult {
    if (byte < 0x20) {
      return REJECT;
    }
    if (this.#hexLeft > 0) {
      if (!this.#put(byte, 1)) {
        return this.#freeze();
      }
      this.#kept++;
      this.#hexLeft--;
      return COPIED;
    }
    if (this.#escape) {
      // The backslash before this byte reserved two bytes; a \u escape needs six.
      if (byte === LETTER_U && !this.#lexing && this.#kept - 1 + 6 > PRUNED_STRING_BYTES) {
        this.#length--;
        this.#kept--;
        this.#escape = false;
        return this.#cut();
      }
      if (!this.#put(byte, 1)) {
        return this.#freeze();
      }
      this.#kept++;
      this.#escape = false;
      if (byte === LETTER_U) {
        this.#hexLeft = 4;
      }
      return COPIED;
    }
    if (byte === QUOTE) {
      this.#closeString();
      return COPIED;
    }
    const unit =
      byte === BACKSLASH ? 2 : byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    if (!this.#lexing && this.#kept + unit > PRUNED_STRING_BYTES) {
      return this.#cut();
    }
    if (!this.#put(byte, 1)) {
      return this.#freeze();
    }
    this.#kept++;
    if (byte === BACKSLASH) {
      this.#escape = true;
    }
    return COPIED;
  }

  /** Stop keeping this string's content; the byte that did not fit is fed again as cut. */
  #cut(): CopyResult {
    this.#skip = "string";
    return CUT;
  }

  #closeString(): void {
    // The quote was reserved when the string opened, so it always fits.
    this.#emit(QUOTE);
    this.#inString = false;
    this.#skip = "none";
    if (this.#stringIsKey) {
      this.#expectKey = false;
    } else {
      this.#boundary = this.#length;
    }
  }

  /**
   * Skip a cut string's content from `at` to its closing quote, or to the end of `line`, looking
   * for the quote with `indexOf` and telling an escaped one by the backslashes before it.
   */
  #skipCutString(line: Uint8Array, at: number): number {
    let from = at;
    if (this.#skip === "escape") {
      from++;
      this.#skip = "string";
    }
    for (;;) {
      const quote = line.indexOf(QUOTE, from);
      if (quote < 0) {
        if (backslashesBefore(line, from, line.length) % 2 === 1) {
          this.#skip = "escape";
        }
        return line.length;
      }
      if (backslashesBefore(line, from, quote) % 2 === 0) {
        this.#closeString();
        return quote + 1;
      }
      from = quote + 1;
    }
  }
}

/** A fresh pruner for a record whose handed-over form may be at most `maxBytes`. */
export function startRecordPruner(maxBytes: number): RecordPruner {
  return new RecordPruner(maxBytes);
}

/** A pruner rebuilt from a cursor's persisted state, and whether a pruner could have left it. */
interface ResumedRecordPruner {
  pruner: RecordPruner;
  resumable: boolean;
}

/**
 * Rebuild a pruner from what a cursor persisted, re-lexing `skeleton` once. The pruner is always
 * returned; `resumable` says whether `(skeleton, skip)` is a state a pruner could have left:
 * the lexer accepts the skeleton (an empty one is a fresh pruner's), a cut string's `skip` finds
 * the skeleton inside a string, and `"rest"` finds it one closed top-level value. The re-lex
 * enforces neither cap, so it judges only the skeleton's shape.
 */
export function resumeRecordPruner(
  skeleton: Uint8Array,
  skip: PrunerSkip,
  maxBytes: number,
): ResumedRecordPruner {
  const pruner = new RecordPruner(maxBytes, false);
  const lexed = pruner.lex(skeleton, skip);
  const resumable =
    lexed &&
    (skip === "string" || skip === "escape" ? pruner.inString : true) &&
    (skip === "rest" ? pruner.closed : true);
  return { pruner, resumable };
}

/**
 * Prune one whole line, without its newline: the record a cursor would hand over for it, or null
 * where the cursor hands over none (a line that is not JSON, or one whose top-level value never
 * closes).
 */
export function pruneLine(line: string, maxBytes: number): string | null {
  const pruner = startRecordPruner(maxBytes);
  const fed = pruner.feed(Buffer.from(line, "utf8"));
  if (fed.kind === "rejected") {
    return null;
  }
  return fed.kind === "ended" ? fed.record : pruner.handOver();
}
