/**
 * Powerline segment rendering.
 *
 * A cap is drawn between two segments with the background of the segment it closes as its
 * foreground, on the background of the one it opens, which is what makes the join look continuous.
 * When the side it would be filled from is unpainted, the cap faces the other way and is filled
 * from the painted side on the terminal's own background, as a run's edge caps are.
 * The vocabulary resolves each segment's base TextStyle before layout, so this module can read
 * the two backgrounds without retaining a descriptor/theme pairing after rendering.
 */

import { NO_COLOR, paints, sameColor } from "../text/color";
import type { Color } from "../text/color";
import type { Config, PowerlineConfig } from "../config/types";
import { concat, text, withBase } from "../text/styled";
import type { StyledText, TextStyle } from "../text/styled";
import { iconsEnabled } from "../themes/icons";

/**
 * Cap glyphs per style.
 *
 * `hard` divides two different backgrounds and is filled; `soft` divides two segments that share
 * one and is a thin stroke, because a filled cap between equal backgrounds is invisible, which
 * is precisely the case on the powerline preset's second row, where every segment is `surface`.
 * Nerd Fonts lays the thin variant one codepoint above its filled partner throughout the range.
 *
 * `closing` opens the left edge of a post-spacer or bridge cluster, which faces the other way. It
 * also opens a painted segment after an unpainted one going forward, and `hard` closes a painted
 * segment before an unpainted one going in reverse, because a cap is only ever filled from a
 * painted side.
 *
 * Orientation follows the glyphs as an installed Nerd Font draws them in a composed transition,
 * not a codepoint table. The filled cap must continue the segment on its left (E0BA and E0BE are
 * the closing forms and leave a detached sliver there), and each thin cap must carry the same
 * diagonal as its filled partner, which for the whole range is the codepoint one above it.
 */
interface PowerlineCapSet {
  hard: string;
  soft: string;
  closingHard: string;
  closingSoft: string;
}

/** The `rect` caps, the set a style with none of its own draws. */
const RECT_CAPS: PowerlineCapSet = {
  hard: "\u{E0B0}",
  soft: "\u{E0B1}",
  closingHard: "\u{E0B2}",
  closingSoft: "\u{E0B3}",
};

/** Cap sets by powerline style. */
interface PowerlineCapTable {
  [style: string]: PowerlineCapSet;
}

export const POWERLINE_CAPS: PowerlineCapTable = {
  rect: RECT_CAPS,
  round: {
    hard: "\u{E0B4}",
    soft: "\u{E0B5}",
    closingHard: "\u{E0B6}",
    closingSoft: "\u{E0B7}",
  },
  slant: {
    hard: "\u{E0B8}",
    soft: "\u{E0B9}",
    closingHard: "\u{E0BA}",
    closingSoft: "\u{E0BB}",
  },
};

const DEFAULT_STYLE = "rect";

/**
 * Whether the active icon set is one a cap glyph would survive.
 *
 * Tested by behaviour, not by pack name: `ascii` and `none` are the two built-in packs with no
 * glyph outside ASCII, but a custom theme that overrode its icons the same way deserves the same
 * treatment, and the resolved `Theme` carries icons rather than the name of the pack they came
 * from. If nothing in the set needs a patched font, a cap glyph would render as a box.
 */
function iconSetHasGlyphs(icons: Record<string, string>): boolean {
  for (const value of Object.values(icons)) {
    if (typeof value === "string" && /[^\x00-\x7F]/.test(value)) {
      return true;
    }
  }
  return false;
}

export type PowerlineRunShape = "forward" | "reverse" | "bridge";

type PowerlineTransitionDirection = "forward" | "reverse";

interface PowerlineCell {
  readonly text: StyledText;
  readonly base: TextStyle;
}

export interface PowerlineStyler {
  /** Styles and joins rendered parts with caps on the run edges selected by its shape. */
  join(cells: ReadonlyArray<PowerlineCell>, shape: PowerlineRunShape): StyledText;
  /** Styles one part as `join` paints it, with no cap on either edge. */
  segment(cell: PowerlineCell): StyledText;
}

function capsFor(style: string | undefined): PowerlineCapSet {
  const key = String(style ?? DEFAULT_STYLE)
    .trim()
    .toLowerCase();
  return POWERLINE_CAPS[key] ?? RECT_CAPS;
}

/**
 * Whether the terminal can be expected to have the glyphs.
 *
 * `auto` reads the icon pack, because that is already the user's statement about what their
 * font carries: asking them to declare it twice is how the two settings end up disagreeing.
 * `never` trusts the font regardless; `always` forces the plain separator, which is the escape
 * hatch for a preset that turns powerline on when you would rather it did not.
 */
export function powerlineFallsBack(config: Config): boolean {
  const mode = String(config.powerline?.fallback ?? "auto")
    .trim()
    .toLowerCase();
  if (mode === "never") {
    return false;
  }
  if (mode === "always") {
    return true;
  }

  // An empty pack is `icons = "none"`: the user has said this terminal gets no glyphs at all, so
  // a cap glyph is out too. `iconSetHasGlyphs` below subsumes this (a pack with nothing in it has
  // no non-ASCII glyph either), but powerline reading the same icons rule the widgets read is
  // what keeps the two from ever disagreeing about whether icons are on.
  if (!iconsEnabled(config.theme)) {
    return true;
  }
  return !iconSetHasGlyphs(config.theme?.icons ?? {});
}

/** The background colour a segment paints, `none` when unpainted. */
function backgroundOf(base: TextStyle | undefined): Color {
  return base?.bg ?? NO_COLOR;
}

function foregroundOf(base: TextStyle | undefined): Color {
  return base?.fg ?? NO_COLOR;
}

/**
 * Resolves the styler for a config, or `null` when the line should use its plain separator.
 *
 * Returning `null` rather than a no-op styler keeps the decision in one place: the layout asks
 * once and otherwise joins with its ordinary separator.
 */
export function resolvePowerline(config: Config): PowerlineStyler | null {
  const powerline: PowerlineConfig | undefined = config.powerline;
  if (!powerline?.enabled) {
    return null;
  }
  if (!config.color) {
    return null;
  }
  if (powerlineFallsBack(config)) {
    return null;
  }

  const caps = capsFor(powerline.style);
  const invert = powerline.invert_bg === true;

  const effectiveBase = (base: TextStyle): TextStyle => {
    if (!invert) {
      return base;
    }
    // Inversion is defined at the segment boundary: swap the resolved base before it is
    // painted under span-local styles, so a detail run in a colour of its own remains a detail run.
    // A colour has no channel, so the swap is the two values trading fields. A span coloured like
    // the cell's own foreground would now be drawn on its own background; `spansUnder` gives it
    // the swapped foreground instead.
    return { ...base, fg: base.bg ?? NO_COLOR, bg: base.fg ?? NO_COLOR };
  };

  // A span whose `fg` is the inverted cell's background (`cost`'s delimiter, drawn in the
  // `detail` its cell declares) drops that `fg`, so the base fills the swapped one. Before
  // inversion it matched the text around it, so it still does, and no other span is touched.
  const spansUnder = (spans: StyledText, base: TextStyle): StyledText => {
    const bg = backgroundOf(base);
    if (!invert || !paints(bg)) {
      return spans;
    }
    return spans.map((span) => {
      if (span.kind === "raw" || span.style?.fg === undefined) {
        return span;
      }
      if (!sameColor(span.style.fg, bg)) {
        return span;
      }
      const { fg: _drawnOnItself, ...style } = span.style;
      return { ...span, style };
    });
  };

  const transition = (
    left: PowerlineCell,
    right: PowerlineCell,
    direction: PowerlineTransitionDirection,
  ): StyledText => {
    const leftBackground = backgroundOf(left.base);
    const rightBackground = backgroundOf(right.base);

    // The cap's two colours go in its two fields: the fill in `fg`, the background it sits on in
    // `bg`, so the serializer holds the cap's own background while it writes the glyph.
    if (!paints(leftBackground) && !paints(rightBackground)) {
      return [text(" ")];
    }
    if (sameColor(leftBackground, rightBackground)) {
      // Soft cap: a stroke in the segment's foreground on the background both sides share.
      const strokeBase = direction === "forward" ? left.base : right.base;
      const strokeFg = foregroundOf(strokeBase);
      const cap = direction === "forward" ? caps.soft : caps.closingSoft;
      return [text(cap, { fg: strokeFg, bg: leftBackground })];
    }

    // Hard cap: forward fills with the left background over the right one; reverse fills with
    // the right background over the left one. A hard cap is always filled from a painted side:
    // SGR cannot put the default background on the foreground channel, so when the side the
    // direction fills from is unpainted, the opposite-facing glyph is drawn instead, filled with
    // the painted side's colour on the default background, exactly like a run's own edge cap.
    // An unpainted side the cap only sits on leaves its background channel default.
    if (direction === "forward") {
      if (!paints(leftBackground)) {
        return [text(caps.closingHard, { fg: rightBackground })];
      }
      return [text(caps.hard, { fg: leftBackground, bg: rightBackground })];
    }
    if (!paints(rightBackground)) {
      return [text(caps.hard, { fg: leftBackground })];
    }
    return [text(caps.closingHard, { fg: rightBackground, bg: leftBackground })];
  };

  const segment = (cell: PowerlineCell): StyledText =>
    withBase(spansUnder(cell.text, cell.base), cell.base);

  return {
    segment(cell: PowerlineCell): StyledText {
      return segment({ ...cell, base: effectiveBase(cell.base) });
    },

    join(cells: ReadonlyArray<PowerlineCell>, shape: PowerlineRunShape): StyledText {
      const parts = cells.map((cell) => ({ ...cell, base: effectiveBase(cell.base) }));
      const first = parts[0];
      if (first === undefined) {
        return [];
      }

      const opensReverse = shape !== "forward";
      const closesForward = shape !== "reverse";
      const transitionDirection: PowerlineTransitionDirection =
        shape === "reverse" ? "reverse" : "forward";
      const out: Array<StyledText> = [];

      if (opensReverse) {
        // Reverse and bridge runs open on their left in the first segment's background colour.
        const capFg = backgroundOf(first.base);
        if (paints(capFg)) {
          out.push([text(caps.closingHard, { fg: capFg })]);
        }
      }

      let last = first;
      for (const part of parts) {
        if (part !== first) {
          out.push(transition(last, part, transitionDirection));
        }
        out.push(segment(part));
        last = part;
      }

      if (closesForward) {
        // Closing cap: the last background bleeding out onto the terminal's own.
        const capFg = backgroundOf(last.base);
        if (paints(capFg)) {
          out.push([text(caps.hard, { fg: capFg })]);
        }
      }
      return concat(...out);
    },
  };
}
