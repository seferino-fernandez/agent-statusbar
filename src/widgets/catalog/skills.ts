import { defineWidget } from "../define";
import { renderActivityNames } from "../shared";

export default defineWidget({
  type: "skills",
  color: "counter_rules",
  needs: ["session"],
  options: { icon: { kind: "boolean", default: true, doc: "Draw the status glyphs." } },
  render: (_widget, ctx) => {
    const sessionInfo = ctx.readings.session;
    if (!sessionInfo) {
      return [];
    }
    return renderActivityNames(ctx, "Skills", sessionInfo.skills, "rules");
  },
});
