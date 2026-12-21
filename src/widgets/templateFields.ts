/**
 * The `text` widget's closed vocabulary, and the parser that reads a template against it.
 *
 * Two statements live here, and they are deliberately separate. {@link TEMPLATE_FIELDS} is *what a
 * template may name*: a fixed table of facts, each spelt the way the catalog widget that already
 * draws that fact spells it, each declaring the reading it costs. {@link parseTemplate} is *what a
 * template says*, and it is pure: it reads a string and a name list and produces either a plan or a
 * diagnostic, with no snapshot, no configuration and no clock in reach. {@link renderTemplate} is
 * the only half that touches a render context.
 *
 * Splitting them is what lets `config validate` report an unknown field without rendering anything,
 * and lets `needs` be derived from a template at plan time (before a snapshot exists) rather than
 * guessed at. It is also why the vocabulary is a table rather than a `switch`: the generated
 * passage in `docs/configuration.md`, the needs resolver, the suggestion list and the renderer
 * are four readers of one list, so a field that is added to the table is documented, costed,
 * suggestible and rendered by that one edit.
 *
 * The vocabulary is closed on purpose. A template is authored configuration, and `{snapshot.foo}`
 * over an open path would make every payload field this build happens to normalize a public
 * interface that no test pins and no provider promises. Fields here are HUD spellings of HUD facts.
 */

import { isActiveAgentStatus } from "../session/types";
import { closestName } from "../text/closestName";
import {
  countdown,
  duration,
  formatInt,
  formatPlanTier,
  shortModelName,
  tokens,
  truncate,
  usd,
} from "../text/format";
import { sanitizeDisplayText } from "../text/sanitize";
import { safeMetaText, sanitizeWidgetText } from "./shared";
import { cwdSegment } from "./catalog/cwd";
import type { WidgetDataNeed } from "./define";
import type { WidgetRenderContext } from "./types";

/** One name a template may reference: what it costs, what it means, and how it is spelt. */
interface TemplateField {
  /** Readings the field reads. A template's `needs` is the union over the fields it names. */
  readonly needs: ReadonlyArray<WidgetDataNeed>;
  /**
   * One sentence, for the generated field table in `docs/configuration.md`. The field's only
   * documentation.
   */
  readonly doc: string;
  /**
   * The fact as text. Empty when the fact is absent.
   *
   * Payload-derived values arrive here unsanitized; {@link renderTemplate} strips control
   * characters and escape sequences from every value before a formatter measures or folds it.
   */
  readonly value: (ctx: WidgetRenderContext) => string;
}

/** One field's readings. */
export function templateFieldNeeds(field: TemplateField): ReadonlyArray<WidgetDataNeed> {
  return field.needs;
}

/**
 * The working directory, sanitized exactly as the `cwd` widget sanitizes it.
 *
 * `ctx.cwd` is provider-normalized but still payload-derived, so the same strip the widget applies
 * before measuring a path applies before a template can interpolate one.
 */
function currentDirectory(ctx: WidgetRenderContext): string {
  return sanitizeDisplayText(ctx.cwd, { mode: "strip" });
}

/**
 * The `cwd` widget's default spelling: its `cwdSegment` at its default depth, with no glyph and no
 * hyperlink.
 *
 * At the widget's default `depth` of 1 this coincides with `cwd.name`. The two are kept apart
 * because they are different statements (this one follows the widget, `cwd.name` is the basename
 * outright), so a change to that default moves one field and leaves the other alone.
 */
function currentDirectorySegment(ctx: WidgetRenderContext): string {
  return cwdSegment(currentDirectory(ctx));
}

/**
 * The dirty marker, under the `git` widget's own rule: the collected working-tree status alone,
 * clean when there is no reading yet. The widget and a template beside it cannot disagree.
 */
function dirtyMarker(ctx: WidgetRenderContext): string {
  return (ctx.readings.gitStatus?.isDirty ?? false) ? "*" : "";
}

/** An integer reading, or empty where the payload carries no such reading at all. */
function integerOrEmpty(value: number | undefined): string {
  return value === undefined || !Number.isFinite(value) ? "" : formatInt(value);
}

/**
 * A percentage under `context.percent`'s rule (`wholeUsedPercentage` in
 * `src/providers/wireNormalization.ts`): clamped to 0-100, then rounded half up. Empty where the
 * payload carries none, so the used and remaining figures of one frame round the same way.
 */
function wholePercentOrEmpty(value: number | undefined): string {
  if (value === undefined) {
    return "";
  }
  return String(Math.round(Math.min(100, Math.max(0, value))));
}

/** A token count, or empty where the payload carries none. `0` is a reading; absence is not. */
function tokensOrEmpty(value: number | undefined): string {
  return value === undefined || !Number.isFinite(value) ? "" : tokens(value);
}

/** Template fields by name. */
interface TemplateFieldTable {
  [name: string]: TemplateField;
}

/**
 * The three fields of one plan-budget window, 1-based as an author counts them.
 *
 * Generated rather than written out nine times so the three windows cannot drift apart, and so a
 * fourth window would be one number rather than three more entries.
 */
function usageWindowFields(position: number): TemplateFieldTable {
  const index = position - 1;
  const window = (ctx: WidgetRenderContext) => ctx.snapshot.usage?.[index];
  return {
    [`usage.${position}.label`]: {
      needs: [],
      doc: `Label of plan-budget window ${position}, as the agent names it.`,
      value: (ctx) => window(ctx)?.label ?? "",
    },
    [`usage.${position}.percent`]: {
      needs: [],
      doc: `Whole percentage used of plan-budget window ${position}.`,
      value: (ctx) => {
        const used = window(ctx)?.usedPercent;
        return used === undefined || !Number.isFinite(used) ? "" : String(Math.round(used));
      },
    },
    [`usage.${position}.resets`]: {
      needs: [],
      doc: `Countdown to the reset of plan-budget window ${position}, empty once it has passed.`,
      value: (ctx) => countdown(window(ctx)?.resetsAt, ctx.now),
    },
  };
}

/**
 * The whole vocabulary. Adding a field here documents, costs and tests it in one edit.
 *
 * Each entry reuses the spelling of the catalog widget that draws the same fact by calling the same
 * function (`model.short` is Format's `shortModelName`, `cost.usd` is Format's `usd`, `agent.plan`
 * is Format's `formatPlanTier`, `cwd` is the `cwd` widget's `cwdSegment`, `git.dirty` is the `git`
 * widget's marker under the `git` widget's precedence), so a template beside a widget and the
 * widget itself say the same thing about one snapshot, and `test/widgets/text.test.ts` holds the
 * pairs to it. A fact the payload does not carry renders empty rather than as a zero, because `0%`
 * and "this provider does not report it" are different claims and only one of them is true.
 */
export const TEMPLATE_FIELDS: Readonly<Record<string, TemplateField>> = Object.freeze({
  "model.name": {
    needs: [],
    doc: "The model's full display name, as the agent labels it.",
    value: (ctx) => ctx.snapshot.modelLabel ?? "",
  },
  "model.short": {
    needs: [],
    doc: "The model's short name, as the `model` widget's badge spells it.",
    value: (ctx) => shortModelName(ctx.snapshot.modelLabel ?? ""),
  },
  "model.id": {
    needs: [],
    doc: "The model identifier the agent reported, unabbreviated.",
    value: (ctx) => ctx.snapshot.model?.id ?? "",
  },

  "context.percent": {
    needs: [],
    doc: "The `context` widget's whole percentage, of the provider's effective context window.",
    value: (ctx) => integerOrEmpty(ctx.snapshot.contextPercent),
  },
  "context.tokens": {
    needs: [],
    doc: "Input tokens in the context window, compacted as `812k`.",
    value: (ctx) => tokensOrEmpty(ctx.snapshot.contextWindow?.totalInputTokens),
  },
  "context.size": {
    needs: [],
    doc: "The context window's total size, compacted as `1M`.",
    value: (ctx) => tokensOrEmpty(ctx.snapshot.contextWindow?.contextWindowSize),
  },
  "context.remaining_percent": {
    needs: [],
    doc: "What is left of the window `context.percent` counts, as a whole percentage.",
    value: (ctx) => wholePercentOrEmpty(ctx.snapshot.contextWindow?.remainingPercentage),
  },

  "cost.usd": {
    needs: [],
    doc: "Session spend so far, as `$1.23`.",
    value: (ctx) => usd(ctx.snapshot.cost?.totalCostUsd),
  },
  "cost.duration": {
    needs: [],
    doc: "Elapsed session time, in the two most significant non-zero units.",
    value: (ctx) => {
      const ms = ctx.snapshot.cost?.totalDurationMs;
      return ms === undefined ? "" : duration(ms);
    },
  },
  "cost.lines_added": {
    needs: [],
    doc: "Lines added across the session.",
    value: (ctx) => integerOrEmpty(ctx.snapshot.cost?.totalLinesAdded),
  },
  "cost.lines_removed": {
    needs: [],
    doc: "Lines removed across the session.",
    value: (ctx) => integerOrEmpty(ctx.snapshot.cost?.totalLinesRemoved),
  },

  cwd: {
    needs: [],
    doc: "The working directory as the `cwd` widget draws it by default, without its glyph.",
    value: currentDirectorySegment,
  },
  "cwd.name": {
    needs: [],
    doc: "The working directory's basename.",
    value: (ctx) => cwdSegment(currentDirectory(ctx), 1),
  },
  "project.dir": {
    needs: [],
    doc: "The project root the agent reported for this session.",
    value: (ctx) => ctx.snapshot.workspace?.projectDir ?? "",
  },

  "git.branch": {
    needs: ["gitBranch"],
    doc: "The resolved branch name.",
    value: (ctx) => ctx.readings.gitBranch ?? "",
  },
  "git.dirty": {
    needs: ["gitStatus"],
    doc: "`*` when the working tree has changes, empty when it is clean.",
    value: dirtyMarker,
  },
  "git.ahead": {
    needs: ["gitStatus"],
    doc: "Commits ahead of the upstream branch.",
    value: (ctx) => integerOrEmpty(ctx.readings.gitStatus?.ahead),
  },
  "git.behind": {
    needs: ["gitStatus"],
    doc: "Commits behind the upstream branch.",
    value: (ctx) => integerOrEmpty(ctx.readings.gitStatus?.behind),
  },

  ...usageWindowFields(1),
  ...usageWindowFields(2),
  ...usageWindowFields(3),

  "agent.name": {
    needs: [],
    doc: "The agent definition this session runs under, when it runs under one.",
    value: (ctx) => safeMetaText(ctx.snapshot.agent?.name),
  },
  "agent.state": {
    needs: [],
    doc: "The agent's lifecycle state label, where the agent reports one.",
    value: (ctx) => ctx.snapshot.stateLabel ?? "",
  },
  "agent.version": {
    needs: [],
    doc: "The agent version from the payload.",
    value: (ctx) => ctx.snapshot.version ?? "",
  },
  "agent.plan": {
    needs: [],
    doc: "The account plan tier, as the `model` widget's badge spells it.",
    value: (ctx) => formatPlanTier(ctx.snapshot.account?.planTier ?? ""),
  },

  "session.name": {
    needs: [],
    doc: "The session name carried by the payload.",
    value: (ctx) => ctx.snapshot.sessionName ?? "",
  },
  effort: {
    needs: [],
    doc: "The reasoning-effort level the payload reported.",
    value: (ctx) => ctx.snapshot.effort?.level ?? "",
  },
  output_style: {
    needs: [],
    doc: "The output style's name, including `default`.",
    value: (ctx) => safeMetaText(ctx.snapshot.outputStyle?.name),
  },

  "activity.tools": {
    needs: ["activity"],
    doc: "How many tool calls are running right now.",
    value: (ctx) => runningCount(ctx.readings.activity?.tools, "running"),
  },
  "activity.agents": {
    needs: ["activity"],
    doc: "How many subagents are running or waiting right now.",
    value: (ctx) =>
      ctx.readings.activity?.agents === undefined
        ? ""
        : String(
            ctx.readings.activity.agents.filter((agent) => isActiveAgentStatus(agent.status))
              .length,
          ),
  },
  "activity.todos": {
    needs: ["activity"],
    doc: "How many todos are in progress right now.",
    value: (ctx) => runningCount(ctx.readings.activity?.todos, "in_progress"),
  },
});

/**
 * Counts the entries in one activity list that match the active status (`running` for tools,
 * `in_progress` for todos; agents use {@link isActiveAgentStatus} directly). An absent reading
 * is no answer rather than zero items, so it renders empty.
 */
function runningCount(
  entries: ReadonlyArray<{ readonly status?: string }> | undefined,
  running: string,
): string {
  if (entries === undefined) {
    return "";
  }
  return String(entries.filter((entry) => entry.status === running).length);
}

/**
 * Every field name, in table order: the suggestion list's order, and the row order of the field
 * table in `docs/configuration.md`.
 */
export const TEMPLATE_FIELD_NAMES: ReadonlyArray<string> = Object.freeze(
  Object.keys(TEMPLATE_FIELDS),
);

/**
 * The three formatters a hole may apply, keyed by the name before the colon.
 *
 * One table again, and for the same reason: the parser's "is this a formatter" test, the formatter
 * table in `docs/configuration.md` and the diagnostic's candidate set are three readers of it.
 * `spelling` carries the argument because `trunc` is written `trunc:8` and a docs table that said
 * `trunc` would be wrong.
 */
export const TEMPLATE_FORMATTERS = Object.freeze({
  upper: { spelling: "upper", doc: "Upper-cases the value." },
  lower: { spelling: "lower", doc: "Lower-cases the value." },
  trunc: {
    spelling: "trunc:N",
    doc: "Truncates the value to N columns with an ellipsis, where N is a positive integer.",
  },
} as const);

type TemplateFormatter =
  | { readonly name: "upper" }
  | { readonly name: "lower" }
  | { readonly name: "trunc"; readonly columns: number };

function applyFormatter(formatter: TemplateFormatter, value: string): string {
  switch (formatter.name) {
    case "upper":
      return value.toUpperCase();
    case "lower":
      return value.toLowerCase();
    case "trunc":
      return truncate(value, formatter.columns);
  }
}

/** One run of a parsed template: text to emit verbatim, or a field to look up and format. */
type TemplatePart =
  | { readonly kind: "literal"; readonly text: string }
  | {
      readonly kind: "field";
      readonly field: string;
      readonly formatter: TemplateFormatter | null;
    };

export interface ParsedTemplate {
  readonly ok: true;
  readonly parts: ReadonlyArray<TemplatePart>;
  /** The distinct fields the template names, in first-appearance order. */
  readonly fields: ReadonlyArray<string>;
}

interface TemplateParseFailure {
  readonly ok: false;
  /** The whole diagnostic sentence, naming the hole that is wrong. */
  readonly error: string;
}

export type TemplateParseResult = ParsedTemplate | TemplateParseFailure;

/** A hole's body: a dotted lower-case field name, optionally a `|` and one formatter. */
const HOLE = /^([a-z0-9_.]+)(?:\|(.+))?$/;

/**
 * A formatter's whole spelling: a bare lower-case name, optionally `:` and a decimal count.
 *
 * The shape is checked before the name is, so the grammar is the gate rather than
 * `Number`'s. `Number` accepts `1e3`, `0x4`, ` 4` and `+4`: four spellings of a column count that
 * this grammar never promised, that no row of `docs/configuration.md` documents, and that a later
 * change to the argument's meaning would have to keep working. `[1-9][0-9]*` also excludes `0` and
 * leading zeros by construction, so "positive" and "decimal" stop being runtime checks.
 */
const FORMATTER = /^[a-z]+(?::[1-9][0-9]*)?$/;

/** Reads a hole's formatter half, or says why it is not one. */
function parseFormatter(spelling: string): TemplateFormatter | string {
  if (!FORMATTER.test(spelling)) {
    return `Unknown template formatter '${spelling}'.`;
  }

  const separator = spelling.indexOf(":");
  const name = separator === -1 ? spelling : spelling.slice(0, separator);
  const argument = separator === -1 ? null : spelling.slice(separator + 1);

  if (name === "upper" || name === "lower") {
    // An argument here is an author expecting something this formatter does not do, so it is a
    // mistake worth naming rather than one worth ignoring.
    return argument === null ? { name } : `Unknown template formatter '${spelling}'.`;
  }
  if (name === "trunc") {
    // The only case the shape gate lets through with the name right and the argument missing.
    if (argument === null) {
      return `Template formatter 'trunc' needs a positive whole column count, as in 'trunc:8'.`;
    }
    return { name: "trunc", columns: Number(argument) };
  }
  return `Unknown template formatter '${spelling}'.`;
}

/**
 * Reads a template into parts, or into the one sentence that says what is wrong with it.
 *
 * Pure, and total: every string is either a plan or a diagnostic. Nothing here reads a snapshot, so
 * `config validate` gets the same answer as a render, and a template's readings can be derived
 * before there is anything to render against.
 *
 * `{{` and `}}` are the literal braces. A bare `}` is refused rather than passed through, because
 * the two spellings would then both be legal and an author who typed `{model.short}}` would get a
 * stray brace instead of being told about it.
 */
export function parseTemplate(template: string): TemplateParseResult {
  const parts: Array<TemplatePart> = [];
  const fields: Array<string> = [];
  let literal = "";
  let index = 0;

  const flush = (): void => {
    if (literal === "") {
      return;
    }
    parts.push({ kind: "literal", text: literal });
    literal = "";
  };

  while (index < template.length) {
    const char = template.charAt(index);

    if (char === "{" && template[index + 1] === "{") {
      literal += "{";
      index += 2;
      continue;
    }
    if (char === "}" && template[index + 1] === "}") {
      literal += "}";
      index += 2;
      continue;
    }
    if (char === "}") {
      return { ok: false, error: "A template's literal '}' must be written '}}'." };
    }
    if (char !== "{") {
      literal += char;
      index += 1;
      continue;
    }

    const close = template.indexOf("}", index + 1);
    if (close === -1) {
      return {
        ok: false,
        error: `Unterminated template hole '${template.slice(index)}'.`,
      };
    }
    const body = template.slice(index + 1, close);
    index = close + 1;

    const match = HOLE.exec(body);
    const field = match?.[1];
    if (match === null || field === undefined) {
      return {
        ok: false,
        error: `Malformed template hole '{${body}}'. A hole is '{field}' or '{field|formatter}'.`,
      };
    }
    const formatterSpelling = match[2];

    if (!Object.hasOwn(TEMPLATE_FIELDS, field)) {
      const suggestion = closestName(field, TEMPLATE_FIELD_NAMES);
      return {
        ok: false,
        error:
          `Unknown template field '${field}'.` +
          (suggestion === null ? "" : ` Did you mean '${suggestion}'?`),
      };
    }

    let formatter: TemplateFormatter | null = null;
    if (formatterSpelling !== undefined) {
      const parsed = parseFormatter(formatterSpelling);
      if (typeof parsed === "string") {
        return { ok: false, error: parsed };
      }
      formatter = parsed;
    }

    flush();
    parts.push({ kind: "field", field, formatter });
    if (!fields.includes(field)) {
      fields.push(field);
    }
  }

  flush();
  return { ok: true, parts, fields };
}

/** The readings a parsed template costs: the union over the fields it names, and nothing more. */
export function templateNeeds(parsed: ParsedTemplate): ReadonlyArray<WidgetDataNeed> {
  const needs = new Set<WidgetDataNeed>();
  for (const name of parsed.fields) {
    const field = TEMPLATE_FIELDS[name];
    // `parsed.fields` only holds names `parseTemplate` checked with `Object.hasOwn`, so this guard
    // never fires.
    if (field === undefined) {
      continue;
    }
    for (const need of templateFieldNeeds(field)) {
      needs.add(need);
    }
  }
  return [...needs];
}

/**
 * Renders a parsed template against one context.
 *
 * Each field's value is sanitized before its formatter runs. A payload string such as a session
 * name can carry control characters or an escape sequence, and `trunc` counting or cutting those
 * would spend the author's columns on bytes the line never shows, or split a sequence in half.
 *
 * A field with no value contributes the empty string rather than a placeholder: a template is a
 * sentence the author wrote, and the honest rendering of a missing fact is its absence. Whether the
 * result is worth drawing at all is the widget's decision, not this function's.
 */
export function renderTemplate(parsed: ParsedTemplate, ctx: WidgetRenderContext): string {
  let output = "";
  for (const part of parsed.parts) {
    if (part.kind === "literal") {
      output += part.text;
      continue;
    }
    const value = sanitizeWidgetText(TEMPLATE_FIELDS[part.field]?.value(ctx) ?? "");
    output += part.formatter === null ? value : applyFormatter(part.formatter, value);
  }
  return output;
}
