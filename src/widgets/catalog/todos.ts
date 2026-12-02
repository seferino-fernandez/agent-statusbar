import { truncate } from "../../text/format";
import { concat, text } from "../../text/styled";
import { defineWidget } from "../define";
import { sanitizeWidgetText } from "../shared";

export default defineWidget({
  type: "todos",
  color: "counter_tasks",
  needs: ["activity"],
  icons: ["todos"],
  options: { icon: { kind: "boolean", default: true, doc: "Draw the status glyphs." } },
  render: (_widget, ctx) => {
    const todos = ctx.readings.activity?.todos;
    if (!todos || todos.length === 0) {
      return [];
    }

    const inProgress = todos.find((todo) => todo.status === "in_progress");
    const completed = todos.filter((todo) => todo.status === "completed").length;
    const iconsEnabled = ctx.glyph.on;
    const detail = ctx.detail;
    const prefix = ctx.glyph("todos");
    const tally = detail(` (${completed}/${todos.length})`);

    let content: string;
    if (inProgress) {
      const current = truncate(sanitizeWidgetText(inProgress.content), 50);
      content = `${prefix}${iconsEnabled ? "▸ " : ""}${current}`;
    } else if (completed === todos.length) {
      // No done-marker here: the widget's own category icon is already a checkmark, so adding
      // one would produce `☑ ✓ All todos complete`: two ticks saying the same thing.
      content = `${prefix}All todos complete`;
    } else {
      return [];
    }

    return concat(text(content), tally);
  },
});
