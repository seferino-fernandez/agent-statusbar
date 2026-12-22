/** CSI styling, terminated OSC commands (such as OSC-8 hyperlinks), and ST-terminated control strings (DCS, SOS, PM, APC). */
const TERMINAL_SEQUENCE_REGEX =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\)/g;

/** Anything but printable ASCII, whose width is its length. */
const NON_PRINTABLE_ASCII_REGEX = /[^\x20-\x7e]/;
/** Fast presence check for C0 controls, DEL, and C1 controls before counting matches. */
const CONTROL_TEST_REGEX = /[\x00-\x1f\x7f-\x9f]/;
/** C0 controls, DEL and C1 controls: the code points `Bun.stringWidth` counts as zero columns. */
const CONTROL_REGEX = /[\x00-\x1f\x7f-\x9f]/g;
const MAX_WIDTH_CACHE_ENTRIES = 256;
const MAX_CACHED_WIDTH_LENGTH = 24;
const SMALL_WIDTH_CACHE = new Map<string, number>();
/** VS15, VS16 and the combining enclosing keycap: `Bun.stringWidth` reads each as restyling a glyph. */
const GLYPH_RESTYLING_REGEX = /[\u20e3\ufe0e\ufe0f]/;
/**
 * A superset of the code points that always end a grapheme cluster (Unicode's Control class):
 * controls, format characters, line and paragraph separators and unassigned code points. ZWJ and
 * ZWNJ are format characters that join a cluster instead, so emoji ZWJ sequences stay off the
 * per-cluster path. Built lazily on first use because `/u` property classes cost measurable CPU at
 * module load even when no text holds a ZWJ or variation selector.
 */
let clusterBreakRegex: RegExp | undefined;
function getClusterBreakRegex(): RegExp {
  return (clusterBreakRegex ??= /(?![\u200C\u200D])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cn}]/u);
}
const ZWJ = "\u200D";
/**
 * A ZWJ that `Intl.Segmenter` does not treat as joining: one before anything but a pictograph, or
 * one not after a pictograph and its combining marks. `Bun.stringWidth` joins across both. Built
 * lazily so renders without a ZWJ never compile the `/u` property class.
 */
let looseJoinerRegex: RegExp | undefined;
function getLooseJoinerRegex(): RegExp {
  return (looseJoinerRegex ??=
    /(?<!\p{Extended_Pictographic}[\p{Mn}\p{Me}\p{Emoji_Modifier}]*)\u200D|\u200D(?!\p{Extended_Pictographic})/u);
}

/**
 * East Asian Ambiguous characters (box drawing, `·`, `…`, `→`) stay one column, as in a Western
 * terminal. Escape bytes are counted rather than skipped because `strip` alone decides which
 * sequences are zero-width; a stray ESC is measured, not silently swallowed.
 */
const WIDTH_OPTIONS = { ambiguousIsNarrow: true, countAnsiEscapeCodes: true } as const;

let graphemeSegmenter: Intl.Segmenter | undefined;

/**
 * The grapheme segmenter, built on first use. Constructing one costs about 0.85 ms of ICU setup,
 * which at module load every process would pay, `--version` included; only text that needs
 * cutting or per-cluster measuring reaches it. Grapheme boundaries are the same in every locale, so it
 * names one rather than have the process resolve the user's.
 */
export function graphemes(input: string): Intl.Segments {
  graphemeSegmenter ??= new Intl.Segmenter("en", { granularity: "grapheme" });
  return graphemeSegmenter.segment(input);
}

export function strip(input: string): string {
  if (!input.includes("\x1b")) {
    return input;
  }
  return input.replaceAll(TERMINAL_SEQUENCE_REGEX, "");
}

/**
 * `input` as the terminal receives it: each lone UTF-16 surrogate becomes U+FFFD.
 *
 * `Bun.stringWidth` counts a lone surrogate as zero columns, but Bun writes it to stdout as U+FFFD,
 * which takes one. Payload text can carry lone surrogates, so measuring and cutting both work on
 * the drawn form. Well-formed input, the common case, is returned without copying.
 */
function asDrawn(input: string): string {
  return input.isWellFormed() ? input : input.toWellFormed();
}

/**
 * Terminal columns occupied by text known not to contain terminal sequences.
 *
 * `Bun.stringWidth` measures whole grapheme clusters, so a VS16, ZWJ, flag or skin-tone sequence
 * is the two columns a terminal draws. Control characters are the one explicit exception: each
 * keeps one column, because the layout's newline collapse (`expandable` in
 * `src/statusline/layout.ts`) relies on a newline measuring as an ordinary column. A lone
 * surrogate measures as the U+FFFD it is drawn as.
 *
 * The whole-string width is not trusted alone: `Bun.stringWidth` can join characters that the
 * terminal draws as separate grapheme clusters, and then measures fewer columns than they take.
 * Two cases are known. Next to a cluster-breaking character such as ZWSP, a variation selector or
 * keycap swallows a spacing mark like U+FF9E. A ZWJ between a pictograph and a symbol that is not
 * one, such as U+2605 in either order, joins them too. Text that can hold either case is summed
 * per grapheme cluster, never below the whole-string width. Sweeps of three-character patterns
 * over every code point, and millions of random strings, found no shortfall outside these two
 * cases; that is evidence, not proof. Segmenting every line instead costs about twenty times more.
 */
export function columns(input: string): number {
  if (!NON_PRINTABLE_ASCII_REGEX.test(input)) {
    return input.length;
  }
  const cacheable = input.length <= MAX_CACHED_WIDTH_LENGTH;
  if (cacheable) {
    const cached = SMALL_WIDTH_CACHE.get(input);
    if (cached !== undefined) {
      return cached;
    }
  }
  const drawn = asDrawn(input);
  const whole = drawnColumns(drawn);
  const joinedByBun =
    (drawn.includes(ZWJ) && getLooseJoinerRegex().test(drawn)) ||
    (GLYPH_RESTYLING_REGEX.test(drawn) && getClusterBreakRegex().test(drawn));
  let result = whole;
  if (joinedByBun) {
    let clusters = 0;
    for (const { segment } of graphemes(drawn)) {
      clusters += drawnColumns(segment);
    }
    result = Math.max(whole, clusters);
  }
  if (cacheable) {
    if (SMALL_WIDTH_CACHE.size >= MAX_WIDTH_CACHE_ENTRIES) {
      SMALL_WIDTH_CACHE.clear();
    }
    SMALL_WIDTH_CACHE.set(input, result);
  }
  return result;
}

/** `Bun.stringWidth` of drawn text, plus the one column each control character keeps. */
function drawnColumns(drawn: string): number {
  const controls = CONTROL_TEST_REGEX.test(drawn) ? (drawn.match(CONTROL_REGEX)?.length ?? 0) : 0;
  return Bun.stringWidth(drawn, WIDTH_OPTIONS) + controls;
}

export function visibleLen(input: string): number {
  return columns(strip(input));
}

/**
 * The longest prefix of plain `input` that fits in `maxColumns`, cut only between graphemes.
 *
 * A cut result is in drawn form, so it may hold U+FFFD where the input had a lone surrogate: those
 * are the bytes the terminal would have received anyway.
 *
 * When the cut falls inside a printable-ASCII run, the segmenter is skipped: each of those
 * characters is its own one-column cluster, and the character after the cut is ASCII too, so it
 * cannot extend the last kept cluster the way a combining mark or variation selector would.
 */
function cutGraphemes(raw: string, maxColumns: number): string {
  const asciiEnd = Math.max(0, maxColumns);
  if (!NON_PRINTABLE_ASCII_REGEX.test(raw.slice(0, asciiEnd + 1))) {
    return raw.slice(0, asciiEnd);
  }
  const input = asDrawn(raw);
  let used = 0;
  let end = 0;
  for (const { segment, index } of graphemes(input)) {
    const clusterColumns = columns(segment);
    if (used + clusterColumns > maxColumns) {
      break;
    }
    used += clusterColumns;
    end = index + segment.length;
  }
  return input.slice(0, end);
}

/**
 * Returns the longest safe visible prefix that fits in the requested terminal columns.
 *
 * Inputs that already fit retain their terminal sequences byte-for-byte. Truncated inputs are
 * normalized first, so a partial style or OSC command can never be emitted, and a lone surrogate
 * becomes the U+FFFD it is drawn as. The cut falls only between grapheme clusters; a cluster that
 * would overflow is dropped whole.
 */
export function truncateToWidth(input: string, width: number): string {
  if (width <= 0 || visibleLen(input) <= width) {
    return input;
  }
  return cutGraphemes(strip(input), width);
}

/**
 * Caps plain text at `maxColumns` terminal columns, appending `ellipsis` when it cuts.
 *
 * The one column cap for display text: the ellipsis is counted inside the budget, the cut falls
 * only between grapheme clusters, and an ellipsis wider than the whole budget is itself cut, so
 * the result never exceeds `maxColumns`. Text that fits is returned unchanged; a cut result holds
 * U+FFFD in place of any lone surrogate, as the terminal draws it.
 */
export function truncateColumns(input: string, maxColumns: number, ellipsis = ""): string {
  if (columns(input) <= maxColumns) {
    return input;
  }
  const room = maxColumns - columns(ellipsis);
  if (room < 0) {
    return cutGraphemes(ellipsis, maxColumns);
  }
  return `${cutGraphemes(input, room)}${ellipsis}`;
}

/** A complete CSI command starting at `lastIndex`, matched the way `strip` matches one. */
const CSI_AT = /\x1b\[[0-?]*[ -/]*[@-~]/y;
/** A complete OSC command starting at `lastIndex`, terminated by BEL or ST as `strip` requires. */
const OSC_AT = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/y;
/** A complete ECMA-48 control string (DCS, SOS, PM, or APC) starting at `lastIndex`, terminated by ST. */
const CONTROL_STRING_AT = /\x1b[PX^_][^\x1b]*\x1b\\/y;
/** The URI of a complete OSC 8 command; an empty one closes the open hyperlink. */
const OSC8_URI = /^\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)/;
const OSC8_CLOSE = "\x1b]8;;\x1b\\";

/** The complete CSI, OSC, or control string at `index`, or null when the one introduced there never ends. */
function sequenceAt(input: string, index: number): string | null {
  const next = input[index + 1];
  const pattern = next === "[" ? CSI_AT : next === "]" ? OSC_AT : CONTROL_STRING_AT;
  pattern.lastIndex = index;
  return pattern.exec(input)?.[0] ?? null;
}

/** Where the next CSI (`ESC [`), OSC (`ESC ]`), or control string (`ESC P/X/^/_`) introducer at or after `from` starts. */
function nextSequenceStart(input: string, from: number): number {
  let index = input.indexOf("\x1b", from);
  while (index !== -1) {
    const next = input[index + 1];
    if (
      next === "[" ||
      next === "]" ||
      next === "P" ||
      next === "X" ||
      next === "^" ||
      next === "_"
    ) {
      return index;
    }
    index = input.indexOf("\x1b", index + 1);
  }
  return input.length;
}

/** One run of raw input: visible text, or a complete CSI, OSC, or control-string command. */
interface RawRun {
  text: string;
  sequence: boolean;
}

/** The runs of raw input, and whether every CSI, OSC, or control-string command in it completed. */
interface RawRuns {
  runs: Array<RawRun>;
  complete: boolean;
}

/**
 * Splits `input` into text runs and complete CSI, OSC, or ST-terminated control-string commands
 * (DCS, SOS, PM, APC), stopping at the first introducer (`ESC [`, `ESC ]`, `ESC P`, `ESC X`,
 * `ESC ^`, `ESC _`) that never completes. Any other ESC is ordinary text, as `strip` treats it.
 */
export function rawRuns(input: string): RawRuns {
  const runs: Array<RawRun> = [];
  let index = 0;
  while (index < input.length) {
    const start = nextSequenceStart(input, index);
    if (start > index) {
      runs.push({ text: input.slice(index, start), sequence: false });
      index = start;
      continue;
    }
    const sequence = sequenceAt(input, index);
    if (sequence === null) {
      return { runs, complete: false };
    }
    runs.push({ text: sequence, sequence: true });
    index += sequence.length;
  }
  return { runs, complete: true };
}

/** Whether `runs` leave an OSC 8 hyperlink open: the last OSC 8 command among them has a URI. */
function leavesLinkOpen(runs: ReadonlyArray<RawRun>): boolean {
  let open = false;
  for (const run of runs) {
    const link = run.sequence ? OSC8_URI.exec(run.text) : null;
    if (link) {
      open = link[1] !== "";
    }
  }
  return open;
}

/**
 * Caps text that carries its own terminal sequences, such as a `raw = true` command's output, at
 * `maxColumns` visible columns, without an ellipsis.
 *
 * The cut is decided on the visible text joined across the sequences, so a combining mark, VS16
 * or ZWJ that a sequence separates from its base still counts as part of one grapheme cluster,
 * kept or dropped whole. Complete CSI, OSC, and control-string commands are zero width and copied
 * whole; an introducer (`ESC [`, `ESC ]`, `ESC P`, `ESC X`, `ESC ^`, `ESC _`) that never completes
 * is dropped with everything after it, so the cut never falls inside a sequence. Any other ESC is copied as text. Nothing follows the cut
 * except the OSC 8 closer, when the copied text left a hyperlink open. An open hyperlink is closed
 * the same way when the input fits, so a link opened and never closed cannot reach the text drawn
 * after it; a closer with no link open is kept as it is. Input that fits, holds no incomplete
 * sequence and leaves no link open is returned unchanged; a cut result holds U+FFFD in place of any
 * lone surrogate, as the terminal draws it.
 */
export function truncateRawColumns(input: string, maxColumns: number): string {
  const { runs, complete } = rawRuns(input);
  const visible = asDrawn(
    runs
      .filter((run) => !run.sequence)
      .map((run) => run.text)
      .join(""),
  );
  const kept = cutGraphemes(visible, maxColumns).length;
  if (complete && kept === visible.length) {
    return leavesLinkOpen(runs) ? `${input}${OSC8_CLOSE}` : input;
  }

  let out = "";
  let emitted = 0;
  const copied: Array<RawRun> = [];
  for (const run of runs) {
    if (run.sequence) {
      copied.push(run);
      out += run.text;
      continue;
    }
    if (emitted === kept) {
      break;
    }
    const take = Math.min(run.text.length, kept - emitted);
    out += visible.slice(emitted, emitted + take);
    emitted += take;
    if (take < run.text.length) {
      break;
    }
  }
  return leavesLinkOpen(copied) ? `${out}${OSC8_CLOSE}` : out;
}
