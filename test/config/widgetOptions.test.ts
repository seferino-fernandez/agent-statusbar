import { describe, expect, test } from "bun:test";
import { validateWidgetOptions } from "../../src/config/widgetOptions";
import type { PresentationDiagnostic } from "../../src/config/presentationPrimitives";
import { validateRows } from "../helpers/config";
import { assembleCatalog } from "../../src/widgets/catalog";
import { defineWidget } from "../../src/widgets/define";

/**
 * The `number` spec's `max`, and the `numberConstraintPhrase` branches only it reaches.
 *
 * No widget in the shipped catalog sets a `max`, so three of that function's five branches never
 * execute in production. The arm is correct, but a correct branch that nothing exercises is a
 * branch that is correct today and unverified tomorrow. Rather than invent a `max` on a real widget
 * to make the test possible, this drives the validator against a catalog of its own:
 * `assembleCatalog` is exported for precisely this, and `WIDGETS` is frozen so there is nothing to
 * mutate.
 */
describe("the number spec's max bound", () => {
  const probeCatalog = assembleCatalog([
    defineWidget({
      type: "max_probe",
      render: () => [],
      options: {
        bounded: { kind: "number", min: 2, max: 8, doc: "A bounded probe." },
        capped: { kind: "number", max: 8, doc: "A capped probe." },
        whole_capped: { kind: "number", integer: true, max: 8, doc: "A whole capped probe." },
        at_least: { kind: "number", min: 3, doc: "A lower-bounded probe." },
        whole: { kind: "number", integer: true, doc: "An unbounded whole probe." },
      },
    }),
  ]);

  function check(field: string, value: number): Array<PresentationDiagnostic> {
    const diagnostics: Array<PresentationDiagnostic> = [];
    validateWidgetOptions(
      diagnostics,
      "$.layout.lines[0][0]",
      { type: "max_probe", [field]: value },
      "max_probe",
      probeCatalog,
    );
    return diagnostics;
  }

  test.each([
    ["bounded", 9, "Widget key 'bounded' must be a number between 2 and 8."],
    ["bounded", 1, "Widget key 'bounded' must be a number between 2 and 8."],
    ["capped", 9, "Widget key 'capped' must be a number of at most 8."],
    ["whole_capped", 9, "Widget key 'whole_capped' must be an integer of at most 8."],
    ["whole_capped", 4.5, "Widget key 'whole_capped' must be an integer of at most 8."],
    ["whole", 4.5, "Widget key 'whole' must be an integer."],
  ] as const)("%s = %p is rejected with the constraint spelled out", (field, value, message) => {
    expect(check(field, value)).toEqual([
      {
        code: "presentation.widget.value.range",
        severity: "error",
        path: `$.layout.lines[0][0].${field}`,
        message,
      },
    ]);
  });

  test.each([
    ["bounded", 2],
    ["bounded", 8],
    ["capped", -100],
    ["capped", 8],
    ["whole_capped", 8],
    ["at_least", 3],
    ["whole", 4],
  ] as const)("%s = %p is inside the bound and passes", (field, value) => {
    expect(check(field, value)).toEqual([]);
  });
});

function optionDiagnostics(descriptor: Record<string, unknown>): Array<PresentationDiagnostic> {
  const diagnostics: Array<PresentationDiagnostic> = [];
  validateWidgetOptions(
    diagnostics,
    "$.layout.lines[0][0]",
    descriptor as never,
    String(descriptor.type),
  );
  return diagnostics;
}

/**
 * `validateWidgetOptions`' arms that report nothing, which no assertion on a message can reach.
 *
 * Three of the walk's paths exist to stay silent: a `string-array` with no `members` has nothing to
 * check an entry against, a `string-array` whose value is not an array has already been reported by
 * the descriptor grammar, and a `number` that is not a finite number likewise. Silence is the
 * contract, and the only way to hold it is to author the value and assert the emptiness.
 */
describe("the per-widget option walk's silent arms", () => {
  test("passes a members-less string-array whatever strings it holds", () => {
    const descriptor = { type: "script", script: "true", args: ["--anything", "at-all"] };

    expect(validateRows([[descriptor]]).diagnostics).toEqual([]);
  });

  test("leaves a non-finite number to the descriptor grammar", () => {
    expect(optionDiagnostics({ type: "context", width: Number.NaN })).toEqual([]);
    expect(optionDiagnostics({ type: "context", width: "wide" })).toEqual([]);
  });
});
