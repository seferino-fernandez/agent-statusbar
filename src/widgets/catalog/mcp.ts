import { defineWidget } from "../define";
import { distinctActivityNames, renderActivityNames } from "../shared";

export default defineWidget({
  type: "mcp",
  color: "counter_mcps",
  needs: ["session"],
  options: { icon: { kind: "boolean", default: true, doc: "Draw the status glyphs." } },
  render: (widget, ctx) => {
    const sessionInfo = ctx.readings.session;
    if (!sessionInfo) {
      return [];
    }
    const errors = new Set(distinctActivityNames(sessionInfo.mcpErrors));
    return renderActivityNames(
      ctx,
      "MCPs",
      sessionInfo.mcpServers,
      "mcps",
      errors.size > 0 ? ctx.config.theme.tool_confirm : undefined,
      errors,
    );
  },
});
