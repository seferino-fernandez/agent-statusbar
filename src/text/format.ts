import { columns, truncateColumns } from "./ansi";
import { sanitizeDisplayText } from "./sanitize";

const TOKEN_SCALING = {
  MILLION: 1_000_000,
  THOUSAND: 1000,
  /** Values below 10k use 1 decimal place (e.g. 1.2k) */
  SINGLE_DECIMAL_THRESHOLD: 10,
} as const;

/**
 * `MIN` and `MAX` bound a percentage; each other key is the lowest percentage {@link tier} puts
 * in the tier of that name.
 */
export const PERCENTAGE_THRESHOLDS = {
  MIN: 0,
  MAX: 100,
  HIGH: 90,
  MEDIUM_HIGH: 75,
  MEDIUM: 50,
} as const;

/** Most columns a model display label may take, the `…` that marks a cut included */
const MODEL_NAME_MAX_COLUMNS = 18;

/** Most columns a plan-tier label may take, which is echoed from the agent payload */
const PLAN_TIER_MAX_COLUMNS = 24;

/**
 * Compact token counts reserve a decimal for the small range where it conveys useful precision,
 * then discard it once the whole-number magnitude is easier to scan.
 */
export function tokens(n: number): string {
  if (n >= TOKEN_SCALING.MILLION) {
    if (n % TOKEN_SCALING.MILLION === 0) {
      return `${Math.trunc(n / TOKEN_SCALING.MILLION)}M`;
    }
    return `${Number((n / TOKEN_SCALING.MILLION).toFixed(1))}M`;
  }
  if (n >= TOKEN_SCALING.THOUSAND) {
    const value = n / TOKEN_SCALING.THOUSAND;
    if (value >= TOKEN_SCALING.SINGLE_DECIMAL_THRESHOLD || n % TOKEN_SCALING.THOUSAND === 0) {
      const rounded = Math.trunc(Math.round(value));
      if (rounded >= TOKEN_SCALING.THOUSAND) {
        return "1M";
      }
      return `${rounded}k`;
    }
    return `${Number(value.toFixed(1))}k`;
  }
  return Math.trunc(n).toString(10);
}

/**
 * Durations show the two most significant non-zero units, because a lower zero unit adds no
 * timing information and long sessions need days rather than an ever-growing minute count.
 */
export function duration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) {
    return "<1s";
  }

  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  return `${seconds}s`;
}

/**
 * Remaining time rounds up to a whole minute so a countdown never promises less time than remains.
 * Under an hour: `Nm`. Under a day: `Nh Mm` (or `Nh` when M is 0). A day or more: `Nd Nh` (or `Nd`
 * when H is 0); days retain their remaining whole hours because that is useful planning information.
 */
export function countdown(at: number | undefined, now: Date): string {
  if (at === undefined || !Number.isFinite(at)) {
    return "";
  }

  const remainingMs = at - now.getTime();
  if (remainingMs <= 0) {
    return "";
  }

  const totalMinutes = Math.ceil(remainingMs / 60_000);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }

  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  if (totalHours < 24) {
    return minutes === 0 ? `${totalHours}h` : `${totalHours}h ${minutes}m`;
  }

  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours === 0 ? `${days}d` : `${days}d ${hours}h`;
}

/**
 * Percentage tiers classify a fact without knowing its presentation, so themes remain the sole
 * owner of colours while every caller shares the same threshold boundaries.
 */
export function tier(pct: number): "low" | "medium" | "medium_high" | "high" {
  if (pct >= PERCENTAGE_THRESHOLDS.HIGH) {
    return "high";
  }
  if (pct >= PERCENTAGE_THRESHOLDS.MEDIUM_HIGH) {
    return "medium_high";
  }
  if (pct >= PERCENTAGE_THRESHOLDS.MEDIUM) {
    return "medium";
  }
  return "low";
}

/** The one display ellipsis: a single column, always counted inside the cap it marks. */
const ELLIPSIS = "…";

/** Caps `value` at `max` columns, the ellipsis included, so it never exceeds its column budget. */
export function truncate(value: string, max: number): string {
  return truncateColumns(value, max, ELLIPSIS);
}

/**
 * Paths preserve their filename because it distinguishes the target, while discarded directory
 * prefixes are represented by one leading ellipsis rather than a misleading partial hierarchy.
 * The result never exceeds `max` columns: a filename too wide to follow `…/` is shown alone, capped.
 */
export function truncatePath(value: string, max = 20): string {
  const normalized = value.replaceAll("\\", "/");
  if (columns(normalized) <= max) {
    return normalized;
  }

  const parts = normalized.split("/");
  const filename = parts.pop() || normalized;
  const shortened = `${ELLIPSIS}/${filename}`;
  if (columns(shortened) > max) {
    return truncateColumns(filename, max, ELLIPSIS);
  }
  return shortened;
}

/**
 * Antigravity reports the tier verbatim, as in "Google AI Pro". Only the vendor
 * prefix is noise, so strip that and show whatever follows. A tier this build has never heard of
 * then degrades to its own name instead of being mislabelled as something it is not.
 *
 * The label is echoed from the agent payload rather than drawn from a fixed vocabulary, so it is
 * sanitized and length-capped before reaching the terminal. The model badge, `{agent.plan}` and
 * the `account` reading all spell the tier through here, so none of them can disagree about it.
 */
export function formatPlanTier(rawTier: string): string {
  const safe = sanitizeDisplayText(rawTier, {
    mode: "strip",
    maxLength: PLAN_TIER_MAX_COLUMNS,
  });
  if (safe === "") {
    return "";
  }
  const stripped = sanitizeDisplayText(safe.replace(/^Google\s+AI\s+/i, ""), { mode: "strip" });
  return stripped === "" ? safe : stripped;
}

/**
 * The model's short name, from either a display name or an id: `Opus 4.6`. The badge, the
 * `agents` widget, the task row and `{model.short}` all spell a model through here, so one model
 * is spelt one way on every surface.
 *
 * A value with whitespace in it is a display name, and keeps the badge's cleanup:
 * the vendor and the `Thinking` marker go, `Medium` shortens, so `Claude Opus 4.6` is `Opus 4.6`
 * and `Gemini 3.8 Flash High` is `3.8 Flash High`. Anything else is an id. A recognised Claude id
 * (current or legacy grammar, behind any `<vendor>/` prefix, with or without a date or a bracketed
 * suffix such as `[1m]`) is spelt by its family and version. An id this build does not recognise
 * is shown as sent rather than guessed at, because a wrong name is worse than a long one.
 */
export function shortModelName(value: string): string {
  const safe = sanitizeDisplayText(value, { mode: "strip" });
  const short = /\s/.test(safe)
    ? displayModelName(safe)
    : (claudeModelName(safe) ?? antigravityModelName(safe) ?? safe);
  return truncate(short, MODEL_NAME_MAX_COLUMNS);
}

/** The badge's display-name cleanup: vendor, `Thinking` and parentheses out, `Medium` to `Med`, `Orchestrator` to `Orch`. */
function displayModelName(display: string): string {
  return display
    .replaceAll(/Gemini/gi, "")
    .replaceAll(/Claude/gi, "")
    .replaceAll(/Thinking/gi, "")
    .replaceAll(/\bOrchestrator\b/gi, "Orch")
    .replaceAll("(", "")
    .replaceAll(")", "")
    .replaceAll(/Medium/gi, "Med")
    .trim()
    .replaceAll(/\s+/g, " ");
}

function stripModelIdDecorations(id: string): string {
  return id.slice(id.lastIndexOf("/") + 1).replace(/\[[^\]]*\]$/, "");
}

/** Amazon Bedrock's spelling around a Claude id: `us.anthropic.` before it, `-v1:0` after it. */
const BEDROCK_PREFIX = /^(?:[a-z-]+\.)?anthropic\./i;
const BEDROCK_SUFFIX = /-v\d+(?::\d+)?$/i;

function capitalizeWord(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

function formatEffortSuffix(effort: string | undefined): string {
  if (effort === undefined) {
    return "";
  }
  switch (effort.toLowerCase()) {
    case "medium":
      return " Med";
    case "xhigh":
      return " XHigh";
    default:
      return ` ${capitalizeWord(effort)}`;
  }
}

/**
 * Both Claude id grammars, plus optional Antigravity effort suffixes (`-low`, `-medium`, `-high`,
 * `-xhigh`, `-max`). The date is exactly eight digits and a version part at most two, so
 * `claude-opus-5-20261001` is Opus 5 and never Opus 5.20261001. Google Vertex AI writes the date
 * after an `@`.
 */
const CURRENT_CLAUDE_ID =
  /^claude-(fable|mythos|opus|sonnet|haiku)-(\d{1,2})(?:-(\d{1,2}))?(?:[-@]\d{8})?(?:-(low|medium|high|xhigh|max))?$/i;
const LEGACY_CLAUDE_ID = /^claude-(\d{1,2})(?:-(\d{1,2}))?-(opus|sonnet|haiku)(?:[-@]\d{8})?$/i;

/** `<Family> <major>[.<minor>][ <Effort>]` for a recognised Claude id, or `undefined`. */
function claudeModelName(id: string): string | undefined {
  const bare = stripModelIdDecorations(id).replace(BEDROCK_PREFIX, "").replace(BEDROCK_SUFFIX, "");
  const current = CURRENT_CLAUDE_ID.exec(bare);
  const legacy = current ? undefined : LEGACY_CLAUDE_ID.exec(bare);
  const family = current?.[1] ?? legacy?.[3];
  const major = current?.[2] ?? legacy?.[1];
  const minor = current?.[3] ?? legacy?.[2];
  const effort = current?.[4];
  if (family === undefined || major === undefined) {
    return undefined;
  }
  return `${capitalizeWord(family)} ${major}${minor === undefined ? "" : `.${minor}`}${formatEffortSuffix(effort)}`;
}

const GEMINI_NAMED_ID =
  /^gemini-(?:4-)?(neon|carbon|hydrogen|argon|helium)(?:-(low|medium|high|xhigh|max))?$/i;
const GEMINI_ORCHESTRATOR_ID = /^gemini-pro-orchestrator(?:-(neon|carbon))?$/i;

/** Short name for recognised Antigravity Gemini 4 / Helium / Orchestrator model ids, or `undefined`. */
function antigravityModelName(id: string): string | undefined {
  const bare = stripModelIdDecorations(id);
  const named = GEMINI_NAMED_ID.exec(bare);
  const family = named?.[1];
  if (family !== undefined) {
    return `${capitalizeWord(family)}${formatEffortSuffix(named?.[2])}`;
  }
  const orch = GEMINI_ORCHESTRATOR_ID.exec(bare);
  if (orch) {
    return `Orch ${capitalizeWord(orch[1] ?? "carbon")}`;
  }
  return undefined;
}

/**
 * A subagent status's tone, named for what it means rather than how it is drawn. Each surface
 * resolves a tone to its own theme slot, as it does for {@link tier}.
 */
export type SubagentStatusTone =
  | "active"
  | "success"
  | "failure"
  | "pending"
  | "neutral"
  | "unknown";

/** One status as a surface draws it: its glyph, the label it reads as with icons off, its tone. */
interface SubagentStatusSpelling {
  readonly glyph: string;
  readonly label: string;
  readonly tone: SubagentStatusTone;
}

interface SubagentStatusRow {
  /** The reported spellings this row answers to, lowercase. */
  readonly statuses: ReadonlyArray<string>;
  readonly glyph: string;
  /** The icon-off label. Absent, the status reads as reported. */
  readonly label?: string;
  readonly tone: SubagentStatusTone;
}

/**
 * The subagent status table: every status a surface knows, and how it is spelt.
 *
 * `killed` is its own row because a deliberate stop is not an error: it has a glyph no other
 * status uses and a neutral tone, where `failed` is a warning sign in the danger tone.
 */
export const SUBAGENT_STATUSES = Object.freeze({
  running: {
    statuses: ["running", "active", "in_progress"],
    glyph: "◐",
    label: "running",
    tone: "active",
  },
  done: {
    statuses: ["completed", "complete", "done", "success"],
    glyph: "✓",
    label: "done",
    tone: "success",
  },
  failed: { statuses: ["failed", "error", "cancelled", "canceled"], glyph: "⚠", tone: "failure" },
  killed: { statuses: ["killed", "stopped"], glyph: "■", label: "killed", tone: "neutral" },
  waiting: { statuses: ["waiting", "idle", "pending", "blocked"], glyph: "◌", tone: "pending" },
} satisfies Record<string, SubagentStatusRow>);

/** Canonical row key in {@link SUBAGENT_STATUSES}. */
export type SubagentStatusKey = keyof typeof SUBAGENT_STATUSES;

const SUBAGENT_STATUS_ENTRIES: ReadonlyArray<readonly [SubagentStatusKey, SubagentStatusRow]> =
  Object.entries(SUBAGENT_STATUSES) as Array<readonly [SubagentStatusKey, SubagentStatusRow]>;

/**
 * Look up the canonical {@link SUBAGENT_STATUSES} key for a raw status string, or `null` when
 * unrecognized or empty.
 */
export function subagentStatusKey(reported: string | undefined): SubagentStatusKey | null {
  const normalized = reported?.toLowerCase().trim();
  if (!normalized) {
    return null;
  }
  const match = SUBAGENT_STATUS_ENTRIES.find(([, row]) => row.statuses.includes(normalized));
  return match ? match[0] : null;
}

/**
 * One reported status, spelt from {@link SUBAGENT_STATUSES}. A status the table does not know
 * keeps its own name behind a bullet, in the `unknown` tone, so it is shown rather than hidden.
 */
export function subagentStatus(reported: string | undefined): SubagentStatusSpelling {
  const status = (reported ?? "unknown").toLowerCase().trim() || "unknown";
  const key = subagentStatusKey(reported);
  if (key === null) {
    return { glyph: `• ${status}`, label: status, tone: "unknown" };
  }
  const row: SubagentStatusRow = SUBAGENT_STATUSES[key];
  return { glyph: row.glyph, label: row.label ?? status, tone: row.tone };
}

/**
 * The dollar figure, to the cent: `$1.23`. Empty for an absent figure or one that is not finite,
 * because `$NaN` is not a spend. The `cost` widget and `{cost.usd}` both print it.
 */
export function usd(amount: number | undefined): string {
  return amount !== undefined && Number.isFinite(amount) ? `$${amount.toFixed(2)}` : "";
}

/**
 * Renders a closed set of string values for diagnostics: `'a'`, `'a' or 'b'`, or
 * `'a', 'b', or 'c'`.
 */
export function quotedList(values: ReadonlyArray<string>): string {
  const quoted = values.map((value) => `'${value}'`);
  if (quoted.length <= 2) {
    return quoted.join(" or ");
  }
  return `${quoted.slice(0, -1).join(", ")}, or ${quoted.at(-1)}`;
}

/** Truncate a number to an integer and format it in base 10. */
export function formatInt(n: number): string {
  return Math.trunc(n).toString(10);
}

/**
 * Title-cases a free-text label from the payload.
 *
 * Sanitizes first, because both call sites are the default arms that pass an *unrecognised*
 * payload value straight through (`execution_mode` and `agent_state`), and the case-folding
 * below is not a defence. It lowercases the letter that terminates a CSI sequence, turning
 * `ESC[2A` into `ESC[2a`, which reads as neutralised to a naive search while still moving the
 * cursor. SGR and OSC-8 pass through untouched regardless.
 */
export function title(raw: string): string {
  const fields = sanitizeDisplayText(raw, { mode: "strip" }).trim().split(/\s+/).filter(Boolean);
  if (fields.length === 0) {
    return "Active";
  }
  const titledFields: Array<string> = [];
  for (const field of fields) {
    if (!field) {
      continue;
    }
    titledFields.push(capitalizeWord(field));
  }
  return titledFields.join(" ");
}
