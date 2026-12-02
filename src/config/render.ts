/**
 * Render a resolved {@link Config} back out as TOML.
 *
 * `config show` prints the configuration ConfigEngine resolves, presets applied, rather than the
 * raw authored document, so what it shows is the thing that renders. The resolved configuration
 * is only useful if you can paste it back into `config.toml`, which means TOML and not JSON.
 *
 * The contract is a round trip: `Bun.TOML.parse(renderConfigToml(document))` deep-equals
 * `document`. Anything this cannot render that way is a bug, not a formatting preference, so
 * {@link renderConfigToml} throws rather than emitting something it cannot read back.
 *
 * @remarks
 * Off the render path: reached only by `config show`, which is already behind the lazy boundary.
 */

import { PALETTE_TOKEN_NAMES } from "../themes/slots";
import { acceptsAgentPanel } from "./documentGrammar";
import { isTable } from "./types";
import { tomlString } from "./tomlString";
import type { AuthoredThemeRecord, Config, RawObject } from "./types";

function tomlValue(value: unknown): string {
  if (typeof value === "string") {
    return tomlString(value);
  }
  if (typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`cannot render ${String(value)} as TOML`);
    }
    // `String` prints an integer past 2^53 - 1 below 1e21 as an integer literal, which
    // `Bun.TOML.parse` refuses; exponent form is a TOML float that reads back to the same double.
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      return value.toExponential();
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(tomlValue).join(", ")}]`;
  }
  if (isTable(value)) {
    return `{ ${Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .map(([key, entry]) => `${tomlKey(key)} = ${tomlValue(entry)}`)
      .join(", ")} }`;
  }
  throw new Error(`cannot render ${typeof value} as TOML`);
}

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

function tomlKey(key: string): string {
  return BARE_KEY.test(key) ? key : tomlString(key);
}

/**
 * One `[table]` section, then one `[table.child]` section per object it holds.
 *
 * A child table gets its own heading rather than an inline `child = { ... }`, so `[theme.slots]`
 * prints the way an author writes it. The parent heading is left out when it would head nothing,
 * since a TOML child heading defines its parent; an object with no entries at all keeps it.
 */
function tomlTable(heading: string, value: RawObject): Array<string> {
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
  const lines = entries
    .filter(([, entry]) => !isTable(entry))
    .map(([nested, entry]) => `${tomlKey(nested)} = ${tomlValue(entry)}`);
  const children = entries.filter((entry): entry is [string, RawObject] => isTable(entry[1]));
  const sections =
    lines.length > 0 || children.length === 0 ? [`[${heading}]\n${lines.join("\n")}`] : [];
  for (const [nested, entry] of children) {
    sections.push(...tomlTable(`${heading}.${tomlKey(nested)}`, entry));
  }
  return sections;
}

/**
 * Render a plain document as TOML.
 *
 * Deliberately flat in structure: scalars at the top, then one `[table]` per nested object and one
 * `[table.child]` per object inside that. An array of tables is rendered inline rather than as
 * `[[table]]`, because an inline table round-trips through `Bun.TOML.parse` with no ambiguity about
 * where the array ends, and readability of a *resolved* configuration matters less than being able
 * to paste it back.
 */
export function renderConfigToml(document: RawObject): string {
  const scalars: Array<string> = [];
  const tables: Array<string> = [];

  for (const [key, value] of Object.entries(document)) {
    if (value === undefined) {
      continue;
    }
    if (isTable(value)) {
      tables.push(...tomlTable(tomlKey(key), value));
      continue;
    }
    scalars.push(`${tomlKey(key)} = ${tomlValue(value)}`);
  }

  return [scalars.join("\n"), ...tables].filter((section) => section !== "").join("\n\n") + "\n";
}

/**
 * The resolved configuration, in the shape an authored document uses.
 *
 * `lines` and `breakpoints` move under `layout`, and `agentPanel` becomes
 * `agents.<agent>.agent_panel` for an agent whose scope accepts that grammar
 * (`acceptsAgentPanel`); any other agent's task row is the default no document can change,
 * so it is not printed. So what `config show` prints is a document you can paste into
 * `config.toml`, and it validates for every agent: `test/config/render.test.ts` asserts
 * exactly that against the printed bytes. A descriptor's colour prints as written, a `palette.` or
 * `theme.` reference included, because a reference resolves at render, not in the `Config`.
 *
 * `theme` is the authored theme, not the resolved one: the `name` some layer set, every token and
 * slot override, the icon pack and every glyph, each as written. Printing the resolved slots
 * instead would freeze one theme's synthesized colours into the document and hide which of them
 * anybody chose; printing what was authored is what resolves back to the same theme and palette.
 * See {@link authoredTheme}.
 */
export function effectiveDocument(config: Config, agent: string) {
  const layout: RawObject = {};
  if (config.layout?.drop_marker_only_rows !== undefined) {
    layout.drop_marker_only_rows = config.layout.drop_marker_only_rows;
  }
  layout.lines = config.lines;
  if (config.layout?.breakpoints !== undefined) {
    layout.breakpoints = config.layout.breakpoints.map((breakpoint) => ({
      min_width: breakpoint.min_width,
      lines: breakpoint.lines,
    }));
  }

  const document: RawObject = { color: config.color };
  if (config.separator !== undefined) {
    document.separator = config.separator;
  }
  if (config.powerline !== undefined) {
    document.powerline = config.powerline;
  }
  const theme = authoredTheme(config.authoredTheme);
  if (theme !== undefined) {
    document.theme = theme;
  }
  document.layout = layout;
  if (config.agentPanel !== undefined && acceptsAgentPanel(`agent:${agent}`)) {
    document.agents = {
      [agent]: {
        agent_panel: {
          line: config.agentPanel.line,
          ...(config.agentPanel.breakpoints === undefined
            ? {}
            : {
                breakpoints: config.agentPanel.breakpoints.map((breakpoint) => ({
                  min_width: breakpoint.min_width,
                  line: breakpoint.line,
                })),
              }),
        },
      },
    };
  }
  return document;
}

/**
 * The `[theme]` table that reproduces a merged theme record, or nothing when it would be empty.
 *
 * `name` is printed only when some layer set it, and never as `auto`, which is what an absent
 * `name` already selects. Tokens print at the top of the table, the icon pack as `icons`, slots
 * under `[theme.slots]` and glyphs under `[theme.glyphs]`, each as the layers authored it.
 */
function authoredTheme(record: AuthoredThemeRecord): RawObject | undefined {
  const theme: RawObject = {};
  if (record.name !== undefined && record.name.trim().toLowerCase() !== "auto") {
    theme.name = record.name;
  }
  for (const token of PALETTE_TOKEN_NAMES) {
    const value = record.palette[token];
    if (value !== undefined) {
      theme[token] = value;
    }
  }
  if (record.iconPack !== undefined) {
    theme.icons = record.iconPack;
  }
  if (Object.keys(record.slots).length > 0) {
    theme.slots = { ...record.slots };
  }
  if (Object.keys(record.glyphs).length > 0) {
    theme.glyphs = { ...record.glyphs };
  }
  return Object.keys(theme).length > 0 ? theme : undefined;
}
