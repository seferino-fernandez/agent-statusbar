import { text } from "../../text/styled";
import { defineWidget } from "../define";

/**
 * Session line counts from `payload.cost`, as `+<added> -<removed>`.
 *
 * Claude normalizes both counts onto the snapshot's `cost` object (`src/providers/claude.ts`);
 * Antigravity sends neither, so the widget renders nothing there. A count absent from the payload
 * reads as zero once the other is present, and both zero (including both absent) renders nothing
 * rather than `+0 -0`.
 */
export default defineWidget({
  type: "lines_changed",
  color: "detail",
  priority: 55,
  render: (widget, ctx) => {
    const added = ctx.snapshot.cost?.totalLinesAdded ?? 0;
    const removed = ctx.snapshot.cost?.totalLinesRemoved ?? 0;
    if (added === 0 && removed === 0) {
      return [];
    }
    return [text(`+${added} -${removed}`)];
  },
});
