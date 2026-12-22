import { formatInt, tier, tokens } from "../../text/format";
import type { WidgetDescriptor } from "../../config/types";
import type { HudSnapshot } from "../../providers/snapshot";
import { concat, text } from "../../text/styled";
import type { StyledText } from "../../text/styled";
import { defineWidget } from "../define";
import { progressBarSpans } from "../shared";

/**
 * The token count over the window the percentage counts against, as `(812k/1M)`. When the payload
 * does not carry that window it is the derived size, as `(252k/512k)`, or without one the count alone,
 * as `(335k)`: beside `84%`, `/1M` would read as that percentage's denominator.
 */
function tokenDetail(ctx: HudSnapshot["contextWindow"]): string {
  const total = ctx?.totalInputTokens;
  const windowSize = ctx?.contextWindowSize ?? 0;
  if (typeof total !== "number" || total <= 0 || windowSize <= 0) {
    return "";
  }
  const counted = ctx?.usedPercentageWindowUnstated ? ctx.derivedWindowSize : windowSize;
  return counted === undefined ? `(${tokens(total)})` : `(${tokens(total)}/${tokens(counted)})`;
}

/**
 * The reading itself: a percentage, a token count, or both.
 *
 * `both` is the default, read for an unset `format`: the percentage is the figure you scan and the
 * muted `(812k/1M)` is the detail you go looking for. `percent` is the percentage alone. Falls back
 * to the percentage whenever the payload carries no window size, since `tokens` of nothing reads as
 * a bug.
 */
function contextValue(
  widget: WidgetDescriptor,
  ctx: HudSnapshot["contextWindow"],
  pct: number,
): string {
  const tokenText = tokenDetail(ctx);
  switch (widget.format ?? "both") {
    case "tokens":
      if (tokenText !== "") {
        return tokenText.replace(/^\(/, "").replace(/\)$/, "");
      }
      break;
    case "both":
      if (tokenText !== "") {
        return `${formatInt(pct)}% ${tokenText}`;
      }
      break;
  }
  return `${formatInt(pct)}%`;
}

export default defineWidget({
  type: "context",
  priority: 90,
  options: {
    format: {
      kind: "enum",
      members: ["percent", "tokens", "both"],
      default: "both",
      doc: "The reading itself: a percentage, a token count, or both.",
    },
    style: {
      kind: "string",
      doc: "`bar` (default), `compact`/`percent` for the number alone, or `tokens`.",
    },
    width: { kind: "number", integer: true, min: 0, default: 10, doc: "Bar width in columns." },
  },
  render: (widget, ctx) => {
    const snapshot = ctx.snapshot;
    const ctxPct = snapshot.contextPercent;
    // No reading is not an empty context: render nothing rather than a plausible `0%`.
    if (ctxPct === undefined) {
      return [];
    }
    const style = widget.style || "bar";
    // `style` alone chooses between a bar and a bare reading, at every width. A layout that wants
    // the compact form on a narrow terminal authors it in that breakpoint's row.
    // "Context" is a label you already know; the percentage is the thing you are reading for.
    const detail = ctx.detail;
    const label = detail("Context");

    let rendered: StyledText;
    if (style === "compact" || style === "percent") {
      rendered = concat(
        label,
        text(" "),
        text(`${formatInt(ctxPct)}%`, ctx.tone(ctx.config.theme[`progress_${tier(ctxPct)}`])),
      );
    } else if (style === "tokens") {
      rendered = concat(
        label,
        text(" "),
        text(contextValue(widget, snapshot.contextWindow, ctxPct)),
      );
    } else {
      const barWidth = typeof widget.width === "number" ? widget.width : 10;
      const bar = concat(
        progressBarSpans(ctxPct, ctxPct, barWidth, ctx.config.theme, ctx.tone),
        text(" "),
      );
      // `contextValue` can already carry the `(812k/1M)` parenthetical; mute it in place so the
      // percentage stays the only bright token either way.
      const value = contextValue(widget, snapshot.contextWindow, ctxPct);
      const match = /\s(\(.*\))$/.exec(value);
      const main = match ? value.slice(0, match.index) : value;
      const usage = snapshot.contextWindow?.currentUsage;
      const input = usage?.inputTokens ?? 0;
      const cache = (usage?.cacheCreationInputTokens ?? 0) + (usage?.cacheReadInputTokens ?? 0);
      const breakdown =
        style === "bar" && ctxPct >= 85 && usage && (input !== 0 || cache !== 0)
          ? detail(` (in: ${tokens(input)}, cache: ${tokens(cache)})`)
          : [];
      rendered = concat(
        label,
        text(" "),
        bar,
        text(main),
        match ? detail(` ${match[1]}`) : [],
        breakdown,
      );
    }
    return rendered;
  },
});
