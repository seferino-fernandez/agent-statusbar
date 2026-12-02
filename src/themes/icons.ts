import { ICON_SLOT_NAMES } from "./slots";
import type { IconPackName, IconSlot, ThemeIcons } from "./slots";

/**
 * Every slot's glyph in every pack, one row per slot.
 *
 * Locality: a slot's five spellings are the thing you compare when you add or change one, so
 * they sit on one line. The packs below are derived from this table rather than hand-kept
 * beside it, which is what stops a slot from existing in four packs and not the fifth.
 *
 * The `unicode` row is the default and the fallback every sparse theme inherits. It needs no
 * patched font: its glyphs are standard Unicode symbols a stock terminal font draws. Two of them
 * are emoji, though: `cwd` (`📁`) and `execution_mode` (`⚡`) occupy two columns and are
 * rasterized by the terminal's colour-font stack rather than taking the statusline's own colours.
 * The `nerdfonts` row is opt-in and needs a patched Nerd Font: every glyph in it but `reset` is a
 * Private Use Area code point that only such a font draws. The `emoji` pack is emoji throughout.
 */
const GLYPHS: Record<IconSlot, Record<IconPackName, string>> = {
  cwd: { nerdfonts: " ", unicode: "📁 ", emoji: "📁 ", ascii: "[d] ", none: "" },
  model: { nerdfonts: " ", unicode: "✦ ", emoji: "✨ ", ascii: "[m] ", none: "" },
  pro: { nerdfonts: " ", unicode: "★ ", emoji: "⭐ ", ascii: "[+] ", none: "" },
  git: { nerdfonts: " ", unicode: "⎇ ", emoji: "🌿 ", ascii: "[g] ", none: "" },
  reset: { nerdfonts: "↻ ", unicode: "↻ ", emoji: "🔄 ", ascii: "[r] ", none: "" },
  confirm: { nerdfonts: " ", unicode: "⚠ ", emoji: "⚠️ ", ascii: "[!] ", none: "" },
  sandbox: { nerdfonts: " ", unicode: "⛨ ", emoji: "🛡️ ", ascii: "[s] ", none: "" },
  execution_mode: { nerdfonts: " ", unicode: "⚡ ", emoji: "⚡ ", ascii: "[e] ", none: "" },
  subagents: { nerdfonts: "󰚩 ", unicode: "▲ ", emoji: "🤖 ", ascii: "[sub] ", none: "" },
  tasks: { nerdfonts: " ", unicode: "⚙ ", emoji: "⚙️ ", ascii: "[tsk] ", none: "" },
  battery: { nerdfonts: "󰁹 ", unicode: "▰ ", emoji: "🔋 ", ascii: "[bat] ", none: "" },
  host: { nerdfonts: "󰒋 ", unicode: "⌂ ", emoji: "🖥️ ", ascii: "[host] ", none: "" },
  todos: { nerdfonts: "󰄬 ", unicode: "☑ ", emoji: "☑️ ", ascii: "[todo] ", none: "" },
  pending_input: { nerdfonts: " ", unicode: "✉ ", emoji: "📬 ", ascii: "[in] ", none: "" },
  artifacts: { nerdfonts: " ", unicode: "◈ ", emoji: "📦 ", ascii: "[art] ", none: "" },
  rules: { nerdfonts: " ", unicode: "§ ", emoji: "📜 ", ascii: "[rul] ", none: "" },
  mcps: { nerdfonts: " ", unicode: "⬡ ", emoji: "🔌 ", ascii: "[mcp] ", none: "" },
  hooks: { nerdfonts: "󰛢 ", unicode: "⌁ ", emoji: "🪝 ", ascii: "[hok] ", none: "" },
  memory: { nerdfonts: "󰍛 ", unicode: "◉ ", emoji: "🧠 ", ascii: "[mem] ", none: "" },
};

function pack(name: IconPackName): ThemeIcons {
  const icons = {} as ThemeIcons;
  for (const slot of ICON_SLOT_NAMES) {
    icons[slot] = GLYPHS[slot][name];
  }
  return icons;
}

/**
 * A registry whose function-valued entries are built on first read.
 *
 * An object value is stored as it is. A function value is a builder: its key becomes an
 * enumerable accessor that calls the builder once, replaces itself with the built value as a
 * plain data property, and returns it, so every later read returns the same object. Keys keep the
 * order they are given in, and `Object.keys`, `Object.hasOwn` and indexing behave as they do for
 * a plain object; `Object.values` and `Object.entries` read every entry and so build it.
 *
 * The built-in themes and icon packs use this so a render pays only for the ones it reads.
 */
export function lazyRegistry<K extends string, V extends object>(
  entries: Record<K, V | (() => V)>,
): Record<K, V> {
  const registry = {} as Record<K, V>;
  for (const key of Object.keys(entries) as Array<K>) {
    const entry: V | (() => V) = entries[key];
    if (typeof entry !== "function") {
      registry[key] = entry;
      continue;
    }
    Object.defineProperty(registry, key, {
      configurable: true,
      enumerable: true,
      get(): V {
        const value = entry();
        Object.defineProperty(registry, key, {
          configurable: true,
          enumerable: true,
          writable: true,
          value,
        });
        return value;
      },
    });
  }
  return registry;
}

/** The pack a theme draws when it names none, and the fallback for an unknown pack name. */
export const DEFAULT_ICON_PACK: IconPackName = "unicode";

/**
 * Complete built-in icon sets read by ThemeEngine when resolving a named pack. The `unicode` pack,
 * {@link DEFAULT_ICON_PACK}, is built eagerly because it is {@link defaultIcons}; every other pack
 * is built on first read.
 */
export const ICON_PACKS: Record<IconPackName, ThemeIcons> = lazyRegistry<IconPackName, ThemeIcons>({
  nerdfonts: () => pack("nerdfonts"),
  unicode: pack("unicode"),
  emoji: () => pack("emoji"),
  ascii: () => pack("ascii"),
  none: () => pack("none"),
});

/**
 * Default glyph set, the `unicode` pack: it needs no patched font, and its `cwd` and
 * `execution_mode` glyphs are emoji two columns wide. Sparse definitions and unknown pack names
 * inherit this set.
 */
export const defaultIcons: ThemeIcons = ICON_PACKS[DEFAULT_ICON_PACK];

/** Resolves a pack name while ignoring case, hyphens, underscores, and whitespace. */
export function resolveIconPackName(value: string): IconPackName | undefined {
  const normalized = value
    .toLowerCase()
    .trim()
    .replaceAll(/[-_\s]/g, "");

  // Deliberately avoid `in`: it reaches the prototype chain and can select an all-undefined icon set.
  return Object.hasOwn(ICON_PACKS, normalized) ? (normalized as IconPackName) : undefined;
}

/**
 * Builds the complete icon set consumed by themes and presentation from a pack name or partial
 * definition. Missing slots and unknown names fall back to `defaultIcons`; string overrides,
 * including empty strings that suppress individual glyphs, replace the selected base by slot.
 */
export function resolveIconSet(
  nameOrPack?: IconPackName | (string & {}) | Partial<ThemeIcons>,
  overrides?: Partial<ThemeIcons>,
): ThemeIcons {
  let base: ThemeIcons = defaultIcons;

  if (typeof nameOrPack === "string") {
    const lookupKey = resolveIconPackName(nameOrPack);

    if (lookupKey) {
      base = ICON_PACKS[lookupKey];
    }
  } else if (typeof nameOrPack === "object" && nameOrPack !== null) {
    base = {
      ...defaultIcons,
      ...Object.fromEntries(Object.entries(nameOrPack).filter(([, v]) => typeof v === "string")),
    };
  }

  if (overrides && typeof overrides === "object") {
    return {
      ...base,
      ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => typeof v === "string")),
    };
  }

  return { ...base };
}

const ICONS_ENABLED_CACHE = new WeakMap<ThemeIcons, boolean>();

/**
 * Whether the active pack renders glyphs at all.
 *
 * There is no icon on/off flag: the icon pack is the statement. `theme = { icons = "none" }`
 * resolves every slot to the empty string, and that (not a second boolean that could disagree with
 * it) is what "icons are off" means. Read this only where no single slot is at stake: powerline's
 * font guess, the config-fallback marker, and a widget cell's glyph helper (`src/widgets/context.ts`).
 */
export function iconsEnabled(theme: { readonly icons?: ThemeIcons }): boolean {
  const icons = theme.icons;
  if (!icons) {
    return false;
  }
  const cached = ICONS_ENABLED_CACHE.get(icons);
  if (cached !== undefined) {
    return cached;
  }
  let enabled = false;
  for (const key in icons) {
    if (Object.hasOwn(icons, key) && icons[key as IconSlot] !== "") {
      enabled = true;
      break;
    }
  }
  if (Object.isFrozen(icons)) {
    ICONS_ENABLED_CACHE.set(icons, enabled);
  }
  return enabled;
}
