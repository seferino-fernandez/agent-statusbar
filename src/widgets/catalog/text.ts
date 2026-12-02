import type { WidgetDescriptor } from "../../config/types";
import { sanitizeDisplayText } from "../../text/sanitize";
import { text as span } from "../../text/styled";
import { defineWidget } from "../define";
import { parseTemplate, renderTemplate, templateNeeds } from "../templateFields";
import type { TemplateParseResult } from "../templateFields";

function templateOf(widget: WidgetDescriptor): string {
  return typeof widget.template === "string" ? widget.template : "";
}

function parsedTemplateOf(widget: WidgetDescriptor): TemplateParseResult {
  return parseTemplate(templateOf(widget));
}

/**
 * Templated text on the line.
 *
 * A label beside a reading (`main` next to the branch, `ctx` next to the percentage) is what a
 * literal cell is for, and two cells are two things the layout can separate. A template puts them
 * in one cell, and the closed field vocabulary in `src/widgets/templateFields.ts` is what keeps that from
 * becoming a second, undocumented way to read the snapshot: `{model.short}` is a name this build
 * publishes, not a path into a payload.
 *
 * There are no conditionals, loops or arithmetic, and there is deliberately no escape into a shell.
 * A fact the vocabulary does not carry is a fact for `command` or `script`, which is where the
 * subprocess and its cost belong.
 */
export default defineWidget({
  type: "text",
  color: "detail",
  options: {
    template: {
      // One sentence: the hole's full grammar is the template section of `docs/configuration.md`.
      kind: "string",
      doc: "Literal text with `{field}` holes, each optionally followed by a formatter after a pipe.",
    },
  },
  /**
   * A template pays only for the readings its own fields name.
   *
   * `{hello}` costs nothing, `{git.ahead}` costs one `git status`, and a template that does not
   * parse costs nothing either: a render that is going to produce no text should not open a
   * reading on the way to producing it. The answer depends on the descriptor alone, never on the
   * payload.
   */
  needs: (widget) => {
    const parsed = parsedTemplateOf(widget);
    return parsed.ok ? templateNeeds(parsed) : [];
  },
  /**
   * Every way a template can be wrong, reported against the key that carries it.
   *
   * The whole point of a closed vocabulary is that `{model.shrot}` is answerable before anything
   * renders. Without this the widget would draw nothing, which is indistinguishable from a
   * snapshot that carries no model, so a misspelt field would go unnoticed.
   */
  check: (descriptor) => {
    const template = templateOf(descriptor);
    if (template.trim() === "") {
      return {
        path: "template",
        message: "Widget 'text' requires 'template'.",
      };
    }
    const parsed = parseTemplate(template);
    return parsed.ok ? null : { path: "template", message: parsed.error };
  },
  render: (widget, ctx) => {
    const parsed = parsedTemplateOf(widget);
    if (!parsed.ok) {
      return [];
    }

    // `renderTemplate` already strips each field's value before its formatter runs; this strip over
    // the finished string covers the literal text, so a literal an author pasted out of a terminal
    // cannot smuggle an escape sequence through either.
    const text = sanitizeDisplayText(renderTemplate(parsed, ctx), {
      mode: "strip",
    });
    // A template whose every field is absent renders to nothing, and a cell of nothing must not
    // still cost the row a separator. The rule stops at whitespace on purpose: punctuation the
    // author typed is kept, because deciding which of their characters were only scaffolding is a
    // judgement this widget has no way to make correctly.
    return text.trim() === "" ? [] : [span(text)];
  },
});
