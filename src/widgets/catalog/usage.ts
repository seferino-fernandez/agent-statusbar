import { countdown } from "../../text/format";
import { progressBarSpans } from "../shared";
import { concat, text } from "../../text/styled";
import type { Span } from "../../text/styled";
import { defineWidget } from "../define";

/** Later windows earn a second bar only when they are close enough to constrain the user. */
const LATER_WINDOW_BAR_THRESHOLD = 80;

type ResetMode = "countdown" | "clock" | "off";

function resetMode(value: unknown): ResetMode {
  return value === "clock" || value === "off" ? value : "countdown";
}

/**
 * A stale reset is not useful in either spelling; clocks also stop at 24 hours because a time
 * without a date becomes ambiguous beyond tomorrow. Countdowns retain the longer useful horizon.
 */
function resetSuffix(resetsAt: number | undefined, mode: ResetMode, now: Date): string {
  if (resetsAt === undefined || !Number.isFinite(resetsAt) || mode === "off") {
    return "";
  }
  const remainingMs = resetsAt - now.getTime();
  if (remainingMs <= 0) {
    return "";
  }

  if (mode === "clock") {
    if (remainingMs > 24 * 60 * 60 * 1000) {
      return "";
    }
    const reset = new Date(resetsAt);
    const hours = String(reset.getHours()).padStart(2, "0");
    const minutes = String(reset.getMinutes()).padStart(2, "0");
    return ` (resets ${hours}:${minutes})`;
  }

  const remaining = countdown(resetsAt, now);
  return remaining === "" ? "" : ` (resets ${remaining})`;
}

export default defineWidget({
  type: "usage",
  priority: 60,
  // Usage inherits the reset glyph's ownership even though the default spelling stays textual;
  // keeping one catalog owner prevents theme packs from carrying an orphaned public slot.
  icons: ["reset"],
  options: {
    reset: {
      kind: "enum",
      members: ["countdown", "clock", "off"],
      default: "countdown",
      doc: "Reset suffix as a countdown, a local wall clock, or hidden.",
    },
    style: {
      kind: "enum",
      members: ["bar", "text"],
      default: "bar",
      doc: "`text` suppresses every progress bar.",
    },
    width: { kind: "number", integer: true, min: 0, default: 10, doc: "Bar width in columns." },
  },
  render: (widget, ctx) => {
    const windows = ctx.snapshot.usage;
    if (!windows || windows.length === 0) {
      return [];
    }

    // `style = "text"` is the compact form, authored per breakpoint rather than chosen by width
    // here. A width of zero is the explicit zero-column form of the same request.
    const barWidth = typeof widget.width === "number" ? widget.width : 10;
    const barsAllowed = widget.style !== "text" && barWidth > 0;
    const mode = resetMode(widget.reset);
    const detail = ctx.detail;
    const parts = windows.map((window, index) => {
      const pct = Math.round(window.usedPercent);
      const reset = resetSuffix(window.resetsAt, mode, ctx.now);
      const withBar = barsAllowed && (index === 0 || pct >= LATER_WINDOW_BAR_THRESHOLD);
      if (withBar) {
        // progressBar caps the fill at 100; the separate number deliberately preserves overspend.
        return concat(
          detail(window.label),
          text(" "),
          progressBarSpans(pct, pct, barWidth, ctx.config.theme, ctx.tone),
          text(` ${pct}%`),
          reset === "" ? [] : detail(reset),
        );
      }
      return concat(
        detail(`${window.label}:`),
        text(` ${pct}%`),
        reset === "" ? [] : detail(reset),
      );
    });

    // The delimiter is navigation rather than data, so it belongs to the same detail tier as
    // labels and reset suffixes; percentages remain the bright scan targets. The frame spells it.
    const rendered: Array<Span> = [];
    for (const [index, part] of parts.entries()) {
      if (index > 0) {
        rendered.push(detail.join());
      }
      rendered.push(...part);
    }
    return rendered;
  },
});
