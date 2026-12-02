import { quotedList } from "../text/format";
import { DEFAULT_ICON_PACK, resolveIconPackName } from "../themes/icons";
import { ICON_SLOT_NAMES, PALETTE_TOKEN_NAMES, THEME_SLOT_NAMES } from "../themes/slots";
import { classifyColor, isValidColor } from "./colorTokens";
import { controlCodeIssue, issue, unknownColor } from "./presentationPrimitives";
import type { KeyTable, PresentationDiagnostic } from "./presentationPrimitives";
import { isTable } from "./types";
import type { AuthoredTheme, PowerlineConfig, RawObject } from "./types";

/**
 * The powerline grammar, as data.
 *
 * The validator below and `schema.json`'s generated `$defs.powerline` both read these names and
 * members from here, so a diagnostic names the same members the schema lists.
 */
export const POWERLINE_KEYS: KeyTable<
  { readonly kind: "boolean" } | { readonly kind: "enum"; readonly members: ReadonlyArray<string> }
> = {
  enabled: { kind: "boolean" },
  style: { kind: "enum", members: ["slant", "round", "rect"] },
  invert_bg: { kind: "boolean" },
  fallback: { kind: "enum", members: ["auto", "always", "never"] },
};

/**
 * The keys a custom theme file's root accepts: the nine palette tokens, the icon pack, and the
 * slots and glyphs subtables. A slot or glyph name is not among them; each lives under its own
 * subtable only.
 */
const THEME_FILE_KEYS: ReadonlySet<string> = new Set([
  ...PALETTE_TOKEN_NAMES,
  "icons",
  "slots",
  "glyphs",
]);
/** The keys `[theme]` accepts: a theme file's keys, and the `name` that selects a theme. */
const THEME_KEYS: ReadonlySet<string> = new Set(["name", ...THEME_FILE_KEYS]);
const THEME_SLOT_SET: ReadonlySet<string> = new Set(THEME_SLOT_NAMES);
const ICON_SLOT_SET: ReadonlySet<string> = new Set(ICON_SLOT_NAMES);

/**
 * Where a `[theme]` table is written, which is all that differs between its two homes.
 *
 * Inline, it is a configuration scope's `[theme]` table, and `name` selects the theme it overrides.
 * A custom theme file is the same table without `name`, written at the file's root: the file is
 * named by its file name. The rule, its codes and its severities are one; a site says only the path
 * the table sits at and how a message calls its keys and subtables.
 */
interface ThemeSite {
  /** The path the table sits at: `$.theme` inline, `$` for a theme file. */
  readonly path: string;
  /** The keys the table accepts. */
  readonly keys: ReadonlySet<string>;
  /** A key as a message names it: `theme.accent` inline, `accent` in a theme file. */
  readonly label: (key: string) => string;
  /** A subtable as its header is written: `[theme.slots]` inline, `[slots]` in a theme file. */
  readonly heading: (key: string) => string;
}

const INLINE_THEME: ThemeSite = {
  path: "$.theme",
  keys: THEME_KEYS,
  label: (key) => `theme.${key}`,
  heading: (key) => `[theme.${key}]`,
};

const THEME_FILE: ThemeSite = {
  path: "$",
  keys: THEME_FILE_KEYS,
  label: (key) => key,
  heading: (key) => `[${key}]`,
};

/**
 * Checks one token, slot or glyph value in a theme table, through the classifier descriptor colours
 * use, and returns it when it is a string.
 *
 * A `palette.<token>` or `theme.<slot>` reference is a colour a descriptor can name, but not one a
 * theme can be made of: nothing resolves it here, so it renders unstyled and is warned about as
 * such.
 */
function checkThemeColor(
  entry: unknown,
  path: string,
  where: string,
  diagnostics: Array<PresentationDiagnostic>,
): string | undefined {
  if (typeof entry !== "string") {
    diagnostics.push(issue("presentation.value.type", path, `'${where}' must be a string.`));
    return undefined;
  }
  const color = classifyColor(entry);
  if (!isValidColor(color) || color.kind === "palette" || color.kind === "theme") {
    diagnostics.push(unknownColor(path, where, entry));
  }
  return entry;
}

/**
 * Checks `icons`, which names an icon pack and nothing else. A table here is refused, and the
 * finding says that individual glyphs go under `glyphs`.
 */
function validateThemeIcons(
  entry: unknown,
  site: ThemeSite,
  diagnostics: Array<PresentationDiagnostic>,
): string | undefined {
  const path = `${site.path}.icons`;
  if (typeof entry === "string") {
    if (resolveIconPackName(entry) === undefined) {
      diagnostics.push(
        issue(
          "presentation.theme.icons.unknown",
          path,
          `Unrecognized icon pack '${entry}'; it will use the ${DEFAULT_ICON_PACK} pack.`,
          "warning",
        ),
      );
    }
    return entry;
  }
  diagnostics.push(
    isTable(entry)
      ? issue(
          "presentation.theme.key.unknown",
          path,
          `Unknown theme table '${site.label("icons")}': 'icons' names an icon pack, and individual glyphs go under ${site.heading("glyphs")}.`,
        )
      : issue(
          "presentation.value.type",
          path,
          `'${site.label("icons")}' must be an icon pack name.`,
        ),
  );
  return undefined;
}

/**
 * Checks one name-keyed subtable, `slots` or `glyphs`: a table whose every key is one of `names`
 * and whose every value is a string, and no glyph holds a control or bidi code point. Returns the
 * entries that pass, in the order written.
 */
function validateThemeSubtable(
  key: "slots" | "glyphs",
  entry: unknown,
  site: ThemeSite,
  diagnostics: Array<PresentationDiagnostic>,
): Record<string, string> | undefined {
  const path = `${site.path}.${key}`;
  if (!isTable(entry)) {
    diagnostics.push(
      issue("presentation.value.type", path, `'${site.label(key)}' must be a table.`),
    );
    return undefined;
  }
  const names = key === "slots" ? THEME_SLOT_SET : ICON_SLOT_SET;
  const noun = key === "slots" ? "slot" : "glyph";
  const accepted: Record<string, string> = {};
  for (const [name, value] of Object.entries(entry)) {
    const entryPath = `${path}.${name}`;
    if (!names.has(name)) {
      diagnostics.push(
        issue("presentation.theme.key.unknown", entryPath, `Unknown theme ${noun} '${name}'.`),
      );
      continue;
    }
    const where = `${site.label(key)}.${name}`;
    if (key === "glyphs") {
      // A glyph is any string without a control or bidi code point, the empty one included: empty
      // suppresses that one icon.
      if (typeof value !== "string") {
        diagnostics.push(
          issue("presentation.value.type", entryPath, `'${where}' must be a string.`),
        );
        continue;
      }
      const refused = controlCodeIssue(value, entryPath, where);
      if (refused) {
        diagnostics.push(refused);
      } else {
        accepted[name] = value;
      }
      continue;
    }
    const color = checkThemeColor(value, entryPath, where, diagnostics);
    if (color !== undefined) {
      accepted[name] = color;
    }
  }
  return accepted;
}

/** The hint an unknown key gets when it is a known name written in the wrong place. */
function misplacedThemeKey(key: string, site: ThemeSite): string {
  if (THEME_SLOT_SET.has(key)) {
    return ` A slot override goes under ${site.heading("slots")}.`;
  }
  if (ICON_SLOT_SET.has(key)) {
    return ` A glyph override goes under ${site.heading("glyphs")}.`;
  }
  if (key === "name" && site === THEME_FILE) {
    return " A theme file is named by its file name.";
  }
  if (key === "palette") {
    return site === THEME_FILE
      ? " Palette tokens go at the top level of a theme file."
      : " Palette tokens go at the top of [theme].";
  }
  if (key === "icons_pack") {
    return ` An icon pack is named with ${site.label("icons")} = "<pack>".`;
  }
  return "";
}

/**
 * The theme rule: validates one theme table where it is written, and returns what it accepted.
 *
 * `name` (inline only) selects a theme and must not be blank; the nine palette tokens and every
 * slot under `slots` go through the colour classifier; `icons` is a pack name; every glyph under
 * `glyphs` is a string without a control or bidi code point. An unknown key, slot or glyph, a value
 * of the wrong type and a glyph holding such a code point are errors; a
 * colour or pack that will not resolve is a warning. The returned table is built from the accepted
 * entries rather than copied, so nothing the rule rejected reaches the cascade.
 */
function validateThemeTable(
  value: RawObject,
  site: ThemeSite,
  diagnostics: Array<PresentationDiagnostic>,
): AuthoredTheme {
  const theme: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const path = `${site.path}.${key}`;
    if (!site.keys.has(key)) {
      diagnostics.push(
        issue(
          "presentation.theme.key.unknown",
          path,
          `Unknown theme key '${key}'.${misplacedThemeKey(key, site)}`,
        ),
      );
    } else if (key === "name") {
      if (typeof entry !== "string") {
        diagnostics.push(issue("presentation.value.type", path, "'theme.name' must be a string."));
      } else if (!entry.trim()) {
        diagnostics.push(
          issue("presentation.theme.empty", path, "'theme.name' must not be empty."),
        );
      } else {
        theme.name = entry;
      }
    } else if (key === "icons") {
      const pack = validateThemeIcons(entry, site, diagnostics);
      if (pack !== undefined) {
        theme.icons = pack;
      }
    } else if (key === "slots" || key === "glyphs") {
      const table = validateThemeSubtable(key, entry, site, diagnostics);
      if (table !== undefined) {
        theme[key] = table;
      }
    } else {
      const color = checkThemeColor(entry, path, site.label(key), diagnostics);
      if (color !== undefined) {
        theme[key] = color;
      }
    }
  }
  return theme;
}

/**
 * Validates one layer's `[theme]` table.
 *
 * The table is the only spelling. An empty table is valid and changes nothing.
 */
export function validateTheme(
  value: unknown,
  diagnostics: Array<PresentationDiagnostic>,
): AuthoredTheme | undefined {
  if (typeof value === "string") {
    const name = value.trim() ? JSON.stringify(value) : '"<theme>"';
    diagnostics.push(
      issue(
        "presentation.value.type",
        "$.theme",
        `'theme' must be a table: write [theme] with name = ${name}.`,
      ),
    );
    return undefined;
  }
  if (!isTable(value)) {
    diagnostics.push(issue("presentation.value.type", "$.theme", "'theme' must be a table."));
    return undefined;
  }
  return validateThemeTable(value, INLINE_THEME, diagnostics);
}

/** A custom theme file's content, as the theme rule judged it. */
interface ThemeFileValidation {
  /** What the file states, as an inline `[theme]` without `name` would state it. */
  readonly theme: AuthoredTheme;
  /** Every finding, at its path in the file. The file is usable exactly when none is an error. */
  readonly diagnostics: ReadonlyArray<PresentationDiagnostic>;
}

/**
 * Validates a custom theme file's parsed root, which is a `[theme]` table without `name`.
 *
 * The same rule an inline `[theme]` goes through, so the same mistake gets the same code and
 * severity in both places, at its path as written in the file. The caller supplies the file as
 * each finding's source: this module never learns where a document came from.
 */
export function validateThemeFile(root: RawObject): ThemeFileValidation {
  const diagnostics: Array<PresentationDiagnostic> = [];
  const theme = validateThemeTable(root, THEME_FILE, diagnostics);
  return { theme, diagnostics };
}

export function validatePowerline(
  value: unknown,
  diagnostics: Array<PresentationDiagnostic>,
): PowerlineConfig | undefined {
  if (!isTable(value)) {
    diagnostics.push(
      issue("presentation.value.type", "$.powerline", "'powerline' must be a table."),
    );
    return undefined;
  }
  const accepted: RawObject = {};
  for (const [key, entry] of Object.entries(value)) {
    const spec = Object.hasOwn(POWERLINE_KEYS, key) ? POWERLINE_KEYS[key] : undefined;
    if (!spec) {
      diagnostics.push(
        issue(
          "presentation.powerline.key.unknown",
          `$.powerline.${key}`,
          `Unknown powerline key '${key}'.`,
        ),
      );
      continue;
    }
    if (entry === undefined) {
      continue;
    }
    if (spec.kind === "boolean") {
      if (typeof entry !== "boolean") {
        diagnostics.push(
          issue(
            "presentation.value.type",
            `$.powerline.${key}`,
            `'powerline.${key}' must be a boolean.`,
          ),
        );
        continue;
      }
      accepted[key] = entry;
      continue;
    }
    if (typeof entry !== "string" || !spec.members.includes(entry)) {
      diagnostics.push(
        issue(
          "presentation.value.enum",
          `$.powerline.${key}`,
          `'powerline.${key}' must be ${quotedList(spec.members)}.`,
        ),
      );
      continue;
    }
    accepted[key] = entry;
  }
  return accepted;
}
