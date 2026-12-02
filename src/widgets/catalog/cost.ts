import { duration, usd } from "../../text/format";
import { text } from "../../text/styled";
import { defineWidget } from "../define";

/**
 * Spend and elapsed time, both of which live under `payload.cost`.
 *
 * `format` selects which halves render: `money` for the dollar figure alone, `duration` for
 * the elapsed time alone, anything else for both. Splitting them matters because they answer
 * different questions and belong in different places: elapsed time sits naturally beside the
 * session it measures, while spend is a running total that reads better with the other meters.
 */
export default defineWidget({
  type: "cost",
  color: "detail",
  priority: 60,
  options: {
    format: {
      kind: "string",
      doc: "`money` for spend alone, `duration` for elapsed alone, anything else for both.",
    },
  },
  render: (widget, ctx) => {
    const payload = ctx.snapshot;
    const format = widget.format;
    const parts: Array<string> = [];
    const money = usd(payload.cost?.totalCostUsd);
    if (format !== "duration" && money) {
      parts.push(money);
    }
    if (format !== "money" && format !== "cost" && payload.cost?.totalDurationMs !== undefined) {
      parts.push(duration(payload.cost.totalDurationMs));
    }
    // Money and duration are two facts in one cell; the frame spells the delimiter between them.
    const detail = ctx.detail;
    return parts.flatMap((part, index) =>
      index === 0 ? [text(part)] : [detail.join(), text(part)],
    );
  },
});
