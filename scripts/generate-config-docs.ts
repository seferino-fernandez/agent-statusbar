#!/usr/bin/env bun
/**
 * Emit every artifact that describes the configuration grammar, from the tables that enforce it.
 *
 * Three documents describe the grammar: `schema.json`, whose `$defs.widget.properties` mirrors
 * `DESCRIPTOR_KEYS` and whose `include` enum mirrors `COUNTER_NAMES`; `config.example.toml`;
 * and `docs/configuration.md`'s descriptor-option list, which carries each catalog file's `doc`
 * prose. Restated by hand, each would drift from the tables it mirrors, and an example that drifts
 * is one the shipped binary rejects.
 *
 * `docs/configuration.md`'s provider capability cells are also rendered through the real
 * ProviderRegistry, adapters, collectors, and widget catalog rather than restating those
 * relationships by hand. `schema.json`, `config.example.toml` and `docs/configuration.md`'s
 * generated sections are all written here, and `test/generatedDocs.test.ts` regenerates them in
 * memory and compares them to the committed bytes, so `bun run verify` fails the moment code and
 * documentation disagree. The example is validated by `ConfigEngine` inside
 * {@link generateConfigDocs}: this script cannot emit an example that the binary would reject.
 *
 * Run with `bun run docs`, or `bun run docs:check` to compare without
 * writing.
 */

import path from "node:path";
import { ConfigEngine } from "../src/config/engine";
import { PROVIDER_DEFAULT_PRESETS } from "../src/providers/defaults";
import { AGENT_KEYS, GLOBAL_KEYS, LAYOUT_KEYS } from "../src/config/documentGrammar";
import type { DescriptorKeySpec, KeySpec } from "../src/config/presentationPrimitives";
import { POWERLINE_KEYS } from "../src/config/themeGrammar";
import {
  breakpointKeys,
  HUD_GRAMMAR,
  TASK_GRAMMAR,
  TASK_ROW_KEYS,
} from "../src/config/widgetGrammar";
import {
  DESCRIPTOR_KEYS,
  descriptorKeyNames,
  TASK_DESCRIPTOR_KEYS,
} from "../src/config/widgetOptions";
import { MockPlatformRuntime } from "../src/platform/mockPlatformRuntime";
import { BUILTIN_THEMES } from "../src/themes";
import {
  ICON_PACK_NAMES,
  ICON_SLOT_NAMES,
  PALETTE_TOKEN_NAMES,
  THEME_SLOT_NAMES,
} from "../src/themes/slots";
import { WIDGETS, getRegisteredWidgetTypes } from "../src/widgets/catalog";
import type { WidgetOptionSpec } from "../src/widgets/define";
import {
  TEMPLATE_FIELDS,
  TEMPLATE_FORMATTERS,
  templateFieldNeeds,
} from "../src/widgets/templateFields";
import { deriveProviderCapabilityMatrix } from "./provider-capability-matrix";
import type { ProviderCapabilityRow } from "./provider-capability-matrix";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

interface GeneratedDocs {
  /** `schema.json`, with a trailing newline. */
  readonly schema: string;
  /** `config.example.toml`, with a trailing newline. */
  readonly example: string;
  /** The whole `docs/configuration.md`, with its generated sections replaced. */
  readonly configuration: string;
}

/** Every widget that declares `key` in its own options table, alphabetically. */
function declaringWidgets(key: string): Array<string> {
  return getRegisteredWidgetTypes()
    .filter((type) => {
      const widget = WIDGETS[type];
      return widget !== undefined && Object.hasOwn(widget.options, key);
    })
    .sort();
}

function optionSpec(type: string, key: string): WidgetOptionSpec | undefined {
  return WIDGETS[type]?.options[key];
}

/** The shared key `key`'s row, or undefined for a key some widget declares instead. */
function sharedKey(key: string): DescriptorKeySpec | undefined {
  return Object.hasOwn(DESCRIPTOR_KEYS, key) ? DESCRIPTOR_KEYS[key] : undefined;
}

/** A value `JSON.stringify` writes as it is: the schema document and every fragment of it. */
type JsonValue = string | number | boolean | null | ReadonlyArray<JsonValue> | JsonObject;

/** A JSON object, by key. */
interface JsonObject {
  [key: string]: JsonValue;
}

/** The JSON Schema property shape for any shared key spec or per-widget option spec. */
function valueSpecProperty(spec: KeySpec | WidgetOptionSpec): JsonValue {
  if (spec.kind === "enum") {
    return { enum: [...(spec.members ?? [])] };
  }
  if (spec.kind === "boolean") {
    return { type: "boolean" };
  }
  if (spec.kind === "string") {
    return { type: "string" };
  }
  if (spec.kind === "string-array") {
    const members = "members" in spec ? spec.members : undefined;
    return {
      type: "array",
      items: members ? { enum: [...members] } : { type: "string" },
    };
  }
  const property: JsonObject = {
    type: spec.integer === true ? "integer" : "number",
  };
  if (spec.min !== undefined) {
    property.minimum = spec.min;
  }
  if ("max" in spec && spec.max !== undefined) {
    property.maximum = spec.max;
  }
  return property;
}

/**
 * The values a widget-owned key accepts: what any widget declaring it accepts.
 *
 * The schema describes one `widget` shape for every type, so a key two widgets declare differently
 * accepts either's values. Each widget's own declaration is projected as it stands, and the
 * distinct projections are joined; an enum beside a plain string adds nothing the string does not
 * already accept, so it is dropped rather than listed.
 */
function widgetOwnedProperty(key: string): JsonValue {
  const projected = new Map<string, JsonValue>();
  for (const type of declaringWidgets(key)) {
    const spec = optionSpec(type, key);
    if (spec === undefined) {
      continue;
    }
    const property = valueSpecProperty(spec);
    projected.set(JSON.stringify(property), property);
  }
  const anyString = projected.has(JSON.stringify({ type: "string" }));
  const accepted = [...projected.values()].filter(
    (property) => !(anyString && Object.hasOwn(property as object, "enum")),
  );
  const [only] = accepted;
  return accepted.length === 1 && only !== undefined ? only : { anyOf: accepted };
}

function descriptorProperty(key: string): JsonValue {
  const shared = sharedKey(key);
  if (shared === undefined) {
    return widgetOwnedProperty(key);
  }
  return key === "type" ? { type: "string", minLength: 1 } : valueSpecProperty(shared);
}

function scopeProperties(keys: Iterable<string>): JsonObject {
  const properties: JsonObject = {};
  for (const key of keys) {
    if (key === "$schema") {
      properties.$schema = { type: "string" };
    } else if (key === "layout") {
      properties.layout = { $ref: "#/$defs/layout" };
    } else if (key === "agents") {
      properties.agents = {
        type: "object",
        properties: Object.fromEntries(
          Object.keys(PROVIDER_DEFAULT_PRESETS).map((agent) => [
            agent,
            { $ref: agent === "claude" ? "#/$defs/claude_scope" : "#/$defs/scope" },
          ]),
        ),
        additionalProperties: false,
      };
    } else if (key === "agent_panel") {
      properties.agent_panel = { $ref: "#/$defs/agent_panel" };
    } else if (key === "widgets") {
      properties.widgets = { $ref: "#/$defs/widget_defaults" };
    } else if (key === "theme") {
      properties.theme = { $ref: "#/$defs/theme" };
    } else if (key === "separator") {
      properties.separator = { type: "string" };
    } else if (key === "powerline") {
      properties.powerline = { $ref: "#/$defs/powerline" };
    } else if (key === "color") {
      properties.color = { type: "boolean" };
    } else {
      throw new Error(`generate-config-docs: no schema shape for scope key '${key}'`);
    }
  }
  return properties;
}

function powerlineProperties(): JsonObject {
  return Object.fromEntries(
    Object.entries(POWERLINE_KEYS).map(([key, spec]): [string, JsonValue] => [
      key,
      spec.kind === "boolean" ? { type: "boolean" } : { enum: [...spec.members] },
    ]),
  );
}

function subagentWidgetProperties(): JsonObject {
  const types = [...TASK_GRAMMAR.widgetTypes()];
  return Object.fromEntries(
    Object.entries(TASK_DESCRIPTOR_KEYS).map(([key, spec]) => [
      key,
      key === "type" ? { enum: types } : valueSpecProperty(spec),
    ]),
  );
}

/** The whole schema document, as a value, for {@link generateSchema} to serialize. */
function buildSchema(): JsonObject {
  const hudBreakpointKeys = [...breakpointKeys(HUD_GRAMMAR)];
  const sharedAgentKeys = [...AGENT_KEYS].filter((key) => key !== "agent_panel");
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "agent-statusbar Configuration",
    description:
      "Authored configuration consumed by ConfigEngine. Generated by scripts/generate-config-docs.ts — edit the grammar, not this file.",
    type: "object",
    properties: scopeProperties(GLOBAL_KEYS),
    additionalProperties: false,
    $defs: {
      scope: {
        type: "object",
        properties: scopeProperties(sharedAgentKeys),
        additionalProperties: false,
      },
      claude_scope: {
        type: "object",
        properties: scopeProperties(AGENT_KEYS),
        additionalProperties: false,
      },
      layout: {
        type: "object",
        properties: Object.fromEntries(
          [...LAYOUT_KEYS].map((key): [string, JsonValue] => {
            if (key === "preset") {
              return [key, { type: "string", minLength: 1 }];
            }
            if (key === "lines") {
              return [key, { $ref: "#/$defs/lines" }];
            }
            if (key === "breakpoints") {
              return [key, { $ref: "#/$defs/breakpoints" }];
            }
            return [key, { enum: ["auto", "always", "never"] }];
          }),
        ),
        allOf: [
          { not: { required: ["preset", "lines"] } },
          { not: { required: ["preset", "breakpoints"] } },
          // `then` is JSON Schema's conditional keyword, not a promise, so it is spelled as a
          // computed key: the lint rule cannot tell data on its way to `JSON.stringify` from a
          // thenable, and it is right to be suspicious of the literal form.
          { if: { required: ["breakpoints"] }, ["then" as string]: { required: ["lines"] } },
        ],
        additionalProperties: false,
      },
      breakpoints: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          required: hudBreakpointKeys,
          properties: {
            min_width: { type: "integer", minimum: 1 },
            lines: { $ref: "#/$defs/lines" },
          },
          additionalProperties: false,
        },
      },
      lines: {
        type: "array",
        minItems: 1,
        items: {
          type: "array",
          items: { oneOf: [{ type: "string", minLength: 1 }, { $ref: "#/$defs/widget" }] },
        },
      },
      widget: {
        type: "object",
        required: ["type"],
        properties: Object.fromEntries(
          descriptorKeyNames().map((key) => [key, descriptorProperty(key)]),
        ),
        additionalProperties: false,
      },
      /**
       * The per-type descriptor defaults: the `widget` shape with `type` taken out.
       *
       * Taken out rather than merely unused, because the table heading already names the type and
       * `resolveWidgetDefaults` (`src/config/widgetDefaults.ts`) rejects a second naming. Generated
       * from the same `descriptorKeyNames` the grid's `$defs.widget` is generated from, so an
       * editor offers one key set in both places.
       */
      widget_defaults: {
        type: "object",
        additionalProperties: {
          type: "object",
          properties: Object.fromEntries(
            descriptorKeyNames()
              .filter((key) => key !== "type")
              .map((key) => [key, descriptorProperty(key)]),
          ),
          additionalProperties: false,
        },
      },
      agent_panel: {
        type: "object",
        required: ["line"],
        properties: Object.fromEntries(
          [...TASK_ROW_KEYS].map((key): [string, JsonValue] =>
            key === "line"
              ? [key, { $ref: "#/$defs/agent_panel_line" }]
              : [
                  key,
                  {
                    type: "array",
                    items: {
                      type: "object",
                      required: [...breakpointKeys(TASK_GRAMMAR)],
                      properties: {
                        min_width: { type: "integer", minimum: 1 },
                        line: { $ref: "#/$defs/agent_panel_line" },
                      },
                      additionalProperties: false,
                    },
                  },
                ],
          ),
        ),
        additionalProperties: false,
      },
      agent_panel_line: {
        type: "array",
        minItems: 1,
        items: {
          oneOf: [{ enum: [...TASK_GRAMMAR.widgetTypes()] }, { $ref: "#/$defs/subagent_widget" }],
        },
      },
      subagent_widget: {
        type: "object",
        required: ["type"],
        properties: subagentWidgetProperties(),
        additionalProperties: false,
      },
      powerline: {
        type: "object",
        properties: powerlineProperties(),
        additionalProperties: false,
      },
      // The table is the only spelling. `name` and an icon pack offer their known
      // values as completions without rejecting a custom theme name or an unlisted pack spelling,
      // which the binary accepts (a custom theme file) or warns about (a pack) rather than refusing.
      theme: {
        type: "object",
        properties: {
          name: {
            anyOf: [
              { enum: ["auto", ...Object.keys(BUILTIN_THEMES)] },
              { type: "string", minLength: 1 },
            ],
          },
          ...Object.fromEntries(PALETTE_TOKEN_NAMES.map((token) => [token, { type: "string" }])),
          icons: {
            anyOf: [{ enum: [...ICON_PACK_NAMES] }, { type: "string" }],
          },
          slots: {
            type: "object",
            properties: Object.fromEntries(
              THEME_SLOT_NAMES.map((slot) => [slot, { type: "string" }]),
            ),
            additionalProperties: false,
          },
          glyphs: {
            type: "object",
            properties: Object.fromEntries(
              ICON_SLOT_NAMES.map((slot) => [slot, { type: "string" }]),
            ),
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
    },
  };
}

function generateSchema(): string {
  return `${JSON.stringify(buildSchema(), null, 2)}\n`;
}

type TomlWidget = Record<string, unknown>;

function tomlScalar(value: unknown): string {
  if (typeof value === "string") {
    return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  }
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(tomlScalar).join(", ")}]`;
  }
  throw new Error(`generate-config-docs: cannot render ${typeof value} as a TOML scalar`);
}

function tomlInlineTable(widget: TomlWidget): string {
  return `{ ${Object.entries(widget)
    .map(([key, value]) => `${key} = ${tomlScalar(value)}`)
    .join(", ")} }`;
}

function tomlRows(rows: ReadonlyArray<ReadonlyArray<TomlWidget>>, indent: string): string {
  return rows
    .map(
      (row) =>
        `${indent}[\n${row.map((widget) => `${indent}  ${tomlInlineTable(widget)},`).join("\n")}\n${indent}],`,
    )
    .join("\n");
}

/**
 * The worked example, as data.
 *
 * Written against the same grammar every other artifact here is generated from, and validated
 * before it is returned (see {@link generateConfigDocs}). Every widget named below is in the
 * catalog and every option on it is in that widget's own options table, so the example cannot
 * demonstrate a key that does not exist.
 */
const EXAMPLE = {
  theme: { name: "tokyo-night" },
  separator: " │ ",
  powerline: { enabled: false, style: "slant", invert_bg: false },
  dropMarkerOnlyRows: "auto",
  lines: [
    [
      { type: "model", fg: "cyan", bold: true },
      { type: "cwd", fg: "yellow", depth: 1, icon: true },
      { type: "git", fg: "magenta", dirty: true },
      { type: "sandbox", fg: "green" },
      { type: "spacer", flex: true },
      { type: "tool_confirmation" },
      { type: "execution_mode" },
      { type: "agent_state" },
    ],
    [
      { type: "context", style: "bar", width: 10, format: "percent" },
      { type: "usage" },
      { type: "spacer", flex: true },
      { type: "counters", include: ["subagents", "tasks", "mcp", "rules", "artifacts"] },
      { type: "time", fg: "muted" },
    ],
  ],
  breakpoint: {
    min_width: 140,
    lines: [
      [
        { type: "model", fg: "cyan", bold: true },
        { type: "cwd", fg: "yellow", depth: 2 },
        { type: "git", fg: "magenta", dirty: true, stats: "both" },
        { type: "spacer", flex: true },
        { type: "host_info" },
        { type: "time" },
      ],
      [
        { type: "context", style: "bar", width: 16, format: "both" },
        { type: "usage" },
        { type: "spacer", flex: true },
        { type: "counters" },
      ],
    ],
  },
  claudeLines: [
    [
      { type: "model", fg: "magenta" },
      { type: "cwd", depth: 1 },
      { type: "git" },
      { type: "spacer", flex: true },
      { type: "flags" },
    ],
    [
      { type: "context", style: "bar" },
      { type: "cost", format: "money" },
      { type: "usage", style: "text" },
      { type: "cache", scope: "request", format: "hit_rate" },
      { type: "spacer", flex: true },
      { type: "counters" },
    ],
  ],
  claudeAgentPanelLine: [
    { type: "status" },
    { type: "identity" },
    { type: "spacer", flex: true },
    { type: "context" },
  ],
} as const;

function generateExample(): string {
  return `# agent-statusbar — a full worked configuration.
#
# Generated by scripts/generate-config-docs.ts from the grammar that validates it, and proven to
# pass \`agent-statusbar config validate\` before it is written. Every key below exists; copy the parts
# you want into your own config.toml and delete the rest.
#
# The document lives at $AGENT_STATUSBAR_CONFIG when set, else $XDG_CONFIG_HOME/agent-statusbar/config.toml
# when XDG_CONFIG_HOME is an absolute path, else ~/.config/agent-statusbar/config.toml.

"$schema" = "https://raw.githubusercontent.com/seferino-fernandez/agent-statusbar/main/schema.json"

# Text drawn between widgets on the same row.
separator = ${tomlScalar(EXAMPLE.separator)}

# Whether the terminal gets escape sequences at all. The only global boolean: whether a widget
# renders is the grid's decision.
color = true

# The palette every widget paints from when it does not set its own colour. \`name\` selects a
# built-in or custom theme (absent means \`auto\`); any of the nine palette tokens written beside it
# overrides that token, and every slot drawn from the token follows it. One slot alone is
# overridden under \`[theme.slots]\`. \`icons\` names an icon pack, and one glyph alone is
# overridden under \`[theme.glyphs]\`. A custom theme file is this table without \`name\`.
[theme]
name = ${tomlScalar(EXAMPLE.theme.name)}
# accent = "#ff9e64"
# icons = "nerdfonts"

# [theme.slots]
# git_branch = "#bb9af7"

# [theme.glyphs]
# git = "⑂ "

# Cap glyphs between segments, for a terminal with a patched font.
[powerline]
${Object.entries(EXAMPLE.powerline)
  .map(([key, value]) => `${key} = ${tomlScalar(value)}`)
  .join("\n")}

# A scope has one layout intent: either a named \`preset\` or hand-written \`lines\`, never both.
# This example hand-writes the grid; to use a preset instead, delete \`lines\` and the
# \`[[layout.breakpoints]]\` block below and write \`preset = "default"\` here.
[layout]
drop_marker_only_rows = ${tomlScalar(EXAMPLE.dropMarkerOnlyRows)}

# Each entry is one line, top to bottom; each line is a list of widgets, left to right. A
# widget is a bare name or a table of options. Every \`spacer\` opens another flex gap, and the
# available width is divided evenly across them.
lines = [
${tomlRows(EXAMPLE.lines, "  ")}
]

# A complete replacement grid, active at or above its width in columns. The greatest eligible
# minimum wins; breakpoints require base \`lines\` in the same layout.
[[layout.breakpoints]]
min_width = ${EXAMPLE.breakpoint.min_width}
lines = [
${tomlRows(EXAMPLE.breakpoint.lines, "  ")}
]

# Descriptor defaults for every widget of one type, so changing one option is one line instead of
# a copy of the whole grid. Any descriptor key except \`type\`; the preset underneath stays live,
# this table wins over the preset's own, and a key you wrote on a widget in \`lines\` above always
# wins over it.
# [widgets.context]
# style = "compact"

# An agent scope overrides the global one for that agent alone. Agent hand-written lines inherit
# global styling; an agent preset would apply everything it sets at the bottom of this scope, beneath
# what the scope writes by hand.
[agents.claude.layout]
lines = [
${tomlRows(EXAMPLE.claudeLines, "  ")}
]

# Claude's agent-panel rows, which are a separate lifecycle from the main HUD. The mod
# 'agent-statusbar setup claude' stages draws them. Supported only here, under agents.claude.
[agents.claude.agent_panel]
line = [
${EXAMPLE.claudeAgentPanelLine.map((widget) => `  ${tomlInlineTable(widget)},`).join("\n")}
]

[[agents.claude.agent_panel.breakpoints]]
min_width = 80
line = [
${EXAMPLE.claudeAgentPanelLine.map((widget) => `  ${tomlInlineTable(widget)},`).join("\n")}
  { type = "elapsed" },
]
`;
}

const CONFIG_DOC_WIDGET_HEADING = "## Widgets";
const CONFIG_DOC_HEADING = "## Configuration";
const OPTIONS_START = "<!-- generated:descriptor-options:start -->";
const OPTIONS_END = "<!-- generated:descriptor-options:end -->";
const TEMPLATE_START = "<!-- generated:template-reference:start -->";
const TEMPLATE_END = "<!-- generated:template-reference:end -->";

function rewriteProviderCapabilityCells(
  doc: string,
  matrix: ReadonlyArray<ProviderCapabilityRow>,
): string {
  const start = doc.indexOf(CONFIG_DOC_WIDGET_HEADING);
  const end = doc.indexOf(CONFIG_DOC_HEADING);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(
      "generate-config-docs: could not find the Widgets table in docs/configuration.md",
    );
  }

  const byWidget = new Map(matrix.map((row) => [row.widget, row]));
  if (byWidget.size !== matrix.length) {
    throw new Error("generate-config-docs: provider capability matrix contains duplicate widgets");
  }

  const seen = new Set<string>();
  const section = doc
    .slice(start, end)
    .split("\n")
    .map((line) => {
      const match = line.match(
        /^(\|\s*`([^`]+)`\s*\|.*\|)\s*(?:✅|➖|🔷)\s*\|\s*(?:✅|➖|🔷)\s*\|$/u,
      );
      const widget = match?.[2];
      if (match === null || widget === undefined) {
        return line;
      }
      const row = byWidget.get(widget);
      if (!row) {
        throw new Error(
          `generate-config-docs: docs/configuration.md has unknown widget row '${widget}'`,
        );
      }
      if (seen.has(widget)) {
        throw new Error(
          `generate-config-docs: docs/configuration.md has duplicate widget row '${widget}'`,
        );
      }
      seen.add(widget);
      return `${match[1]} ${row.symbols.antigravity} | ${row.symbols.claude} |`;
    })
    .join("\n");

  const missing = matrix
    .values()
    .map((row) => row.widget)
    .filter((widget) => !seen.has(widget))
    .toArray();
  if (missing.length > 0) {
    throw new Error(
      `generate-config-docs: docs/configuration.md is missing widget rows: ${missing.join(", ")}`,
    );
  }
  return doc.slice(0, start) + section + doc.slice(end);
}

function quoted(values: ReadonlyArray<string>): string {
  return values.map((value) => `\`${value}\``).join(", ");
}

/** One widget's own statement of a key: its prose, then what it accepts and its default. */
function optionNote(type: string, option: WidgetOptionSpec): string {
  const detail: Array<string> = [option.doc];
  if (option.kind === "enum") {
    detail.push(`Accepts ${quoted([...option.members])}.`);
  }
  if (option.kind === "string-array" && option.members !== undefined) {
    detail.push(`Accepts ${quoted([...option.members])}.`);
  }
  if (option.kind === "number") {
    const bounds: Array<string> = [];
    if (option.integer === true) {
      bounds.push("whole");
    }
    if (option.min !== undefined) {
      bounds.push(`at least ${option.min}`);
    }
    if (option.max !== undefined) {
      bounds.push(`at most ${option.max}`);
    }
    if (bounds.length > 0) {
      detail.push(`Must be ${bounds.join(", ")}.`);
    }
  }
  if ("default" in option && option.default !== undefined) {
    detail.push(`Default \`${String(option.default)}\`.`);
  }
  return `\`${type}\`: ${detail.join(" ")}`;
}

/**
 * One configuration-doc list item per descriptor key: a shared key's own prose, or one nested item
 * per declaring widget, holding that widget's own statement of the key.
 *
 * A widget-owned key has no prose of its own. It is stated only by the widgets that declare it, so
 * its item is what each of them says about it.
 */
function optionItems(): Array<string> {
  return descriptorKeyNames().map((key) => {
    const shared = sharedKey(key);
    if (shared !== undefined) {
      return `- \`${key}\` (all): ${shared.doc}`;
    }
    const notes = declaringWidgets(key).flatMap((type) => {
      const spec = optionSpec(type, key);
      return spec === undefined ? [] : [`  - ${optionNote(type, spec)}`];
    });
    return [`- \`${key}\`:`, ...notes].join("\n");
  });
}

/**
 * The `text` widget's field vocabulary and formatters, emitted from the tables that implement them.
 *
 * Written by hand, this passage would restate `TEMPLATE_FIELDS` row by row with nothing checking
 * it. A field added to the table is documented by that one edit, and a field deleted from it cannot
 * leave a row behind.
 */
function templateFieldRows(): Array<string> {
  return Object.entries(TEMPLATE_FIELDS).map(([name, field]) => {
    // No snapshot, so a field whose cost depends on the payload documents its conservative
    // answer: the reading it takes when nothing has already supplied the fact.
    const declared = templateFieldNeeds(field);
    const needs = declared.length === 0 ? "—" : quoted([...declared]);
    return `| \`${name}\` | ${needs} | ${field.doc} |`;
  });
}

function templateFormatterRows(): Array<string> {
  return Object.values(TEMPLATE_FORMATTERS).map(
    (formatter) => `| \`${formatter.spelling}\` | ${formatter.doc} |`,
  );
}

function templateReferenceTables(): string {
  return `| Field | Needs | What it is |
| --- | --- | --- |
${templateFieldRows().join("\n")}

| Formatter | What it does |
| --- | --- |
${templateFormatterRows().join("\n")}`;
}

/** Replace the content strictly between an opening and closing HTML marker comment. */
function replaceMarkedSection(
  doc: string,
  startMarker: string,
  endMarker: string,
  body: string,
): string {
  const start = doc.indexOf(startMarker);
  const end = doc.indexOf(endMarker);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(
      `generate-config-docs: could not find markers '${startMarker}' .. '${endMarker}' in docs/configuration.md`,
    );
  }
  return `${doc.slice(0, start + startMarker.length)}\n\n${body}\n\n${doc.slice(end)}`;
}

/**
 * Run one document through the repository's formatter, so generated bytes are committable bytes.
 *
 * `bun run verify` runs `format:check` over the whole tree, so a generator that emitted its own
 * spacing would produce a file the gate immediately rejects: two authorities on one file's shape.
 * `oxfmt` is the authority; this asks it, over stdin, and the generator only decides content.
 */
async function formatted(content: string, filename: string): Promise<string> {
  const child = Bun.spawn(["bun", "x", "oxfmt", `--stdin-filepath=${filename}`], {
    cwd: REPO_ROOT,
    stdin: new TextEncoder().encode(content),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    throw new Error(`generate-config-docs: oxfmt failed on ${filename}:\n${error}`);
  }
  return out;
}

/**
 * Generate all three artifacts, with the example proven valid.
 *
 * Deterministic: given the same `docs/configuration.md` and repository fixtures it returns the
 * same bytes, which is what lets the drift test compare in memory. Its external reads are all
 * repository-owned: the capability derivation renders the documented payloads through in-memory
 * runtimes, ConfigEngine validates the example against an in-memory runtime, and `oxfmt` decides
 * artifact spacing. None decides what the documents say.
 *
 * No live host state reaches the generated capability cells. The rendered text behind them is not
 * equally insulated: `time` formats its pinned instant with `Date.getHours()`
 * (`src/widgets/catalog/time.ts render`), so that one render differs by host timezone. It is non-empty
 * in every zone, which is why the cell and the emitted bytes stay stable, but a derivation hash
 * taken over the render text is timezone-dependent.
 */
export async function generateConfigDocs(currentConfiguration: string): Promise<GeneratedDocs> {
  const capabilityMatrix = await deriveProviderCapabilityMatrix();
  const docWithCapabilities = rewriteProviderCapabilityCells(
    currentConfiguration,
    capabilityMatrix,
  );
  const example = await formatted(generateExample(), "config.example.toml");

  const report = await new ConfigEngine(new MockPlatformRuntime()).validate({
    kind: "document",
    path: "config.example.toml",
    content: example,
  });
  if (!report.valid) {
    const errors = report.diagnostics
      .filter((entry) => entry.severity === "error")
      .map((entry) => `  [${entry.code}] ${entry.path}: ${entry.message}`)
      .join("\n");
    throw new Error(`generate-config-docs: the example does not validate:\n${errors}`);
  }

  const withOptions = replaceMarkedSection(
    docWithCapabilities,
    OPTIONS_START,
    OPTIONS_END,
    optionItems().join("\n"),
  );
  const withTemplates = replaceMarkedSection(
    withOptions,
    TEMPLATE_START,
    TEMPLATE_END,
    templateReferenceTables(),
  );
  const configuration = await formatted(withTemplates, "docs/configuration.md");

  return { schema: await formatted(generateSchema(), "schema.json"), example, configuration };
}

export const ARTIFACT_PATHS = {
  schema: path.join(REPO_ROOT, "schema.json"),
  example: path.join(REPO_ROOT, "config.example.toml"),
  configuration: path.join(REPO_ROOT, "docs/configuration.md"),
} as const;

/** Return the artifact keys whose committed bytes differ from the freshly generated output. */
export function findDriftedDocs(
  current: GeneratedDocs,
  generated: GeneratedDocs,
): Array<keyof GeneratedDocs> {
  return (["schema", "example", "configuration"] as const).filter(
    (key) => current[key] !== generated[key],
  );
}

async function main(): Promise<number> {
  const check = process.argv.includes("--check");
  const current: GeneratedDocs = {
    schema: await Bun.file(ARTIFACT_PATHS.schema).text(),
    example: await Bun.file(ARTIFACT_PATHS.example).text(),
    configuration: await Bun.file(ARTIFACT_PATHS.configuration).text(),
  };
  const generated = await generateConfigDocs(current.configuration);
  const drifted = findDriftedDocs(current, generated);

  for (const key of drifted) {
    const target = ARTIFACT_PATHS[key];
    if (check) {
      console.error(`✗ ${path.relative(REPO_ROOT, target)} is out of date`);
    } else {
      await Bun.write(target, generated[key]);
      console.log(`✓ wrote ${path.relative(REPO_ROOT, target)}`);
    }
  }

  if (check && drifted.length > 0) {
    console.error("\nRun `bun run docs` to regenerate.");
    return 1;
  }
  if (drifted.length === 0) {
    console.log("✓ generated configuration documentation is up to date");
  }
  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
