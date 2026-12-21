import { formatPlanTier, shortModelName } from "../../text/format";
import { sanitizeDisplayText } from "../../text/sanitize";
import { concat, text } from "../../text/styled";
import type { WidgetCellContext } from "../types";
import { defineWidget } from "../define";

/** The task row's cap on a model id (`src/statusline/agentPanel.ts`), so `full` is one width on both. */
const FULL_MODEL_MAX_COLUMNS = 64;

function renderPlan(plan: string, ctx: WidgetCellContext): string {
  if (plan === "Pro" || plan === "Ultra") {
    return `${ctx.glyph("pro")}${plan}`;
  }
  return plan;
}

const full = (candidate: string | undefined): string =>
  sanitizeDisplayText(candidate ?? "", { mode: "strip", maxLength: FULL_MODEL_MAX_COLUMNS });

/**
 * The model badge.
 *
 * Both providers share one visual vocabulary: a short model followed by an optional
 * qualifier. The adapter chooses the qualifier (`HudSnapshot.modelQualifier`); this widget only
 * spells it, by its kind and never by provider, so neither brackets nor a provider-specific
 * separator can appear, and an absent qualifier leaves no orphaned dot.
 *
 * The model is Format's `shortModelName`, the one spelling every surface shares. `format = "full"`
 * is the opt-in to the raw id instead, falling back to the label when the id is absent, blank, or
 * only control characters, so the badge never shows a glyph with no name.
 */
export default defineWidget({
  type: "model",
  priority: 100,
  color: "model_badge",
  slots: ["model_badge"],
  icons: ["model", "pro"],
  options: {
    format: {
      kind: "enum",
      members: ["full"],
      doc: "`full` shows the raw model id in place of the short name.",
    },
  },
  render: (widget, ctx) => {
    const { snapshot } = ctx;
    const model =
      widget.format === "full"
        ? full(snapshot.model?.id) || full(snapshot.modelLabel)
        : shortModelName(snapshot.modelLabel ?? "");
    const { modelQualifier } = snapshot;
    const qualifier =
      modelQualifier === undefined
        ? ""
        : modelQualifier.kind === "tier"
          ? renderPlan(formatPlanTier(modelQualifier.value), ctx)
          : sanitizeDisplayText(modelQualifier.value, { mode: "strip" });
    const detail = ctx.detail;
    const badge = `${ctx.glyph("model")}${model}`;
    return qualifier ? concat(text(`${badge} · `), detail(qualifier)) : [text(badge)];
  },
});
