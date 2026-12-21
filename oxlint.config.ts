import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

// TSDoc tags this repo writes, which the classic JSDoc vocabulary does not know about.
const definedTags = [
  "remarks",
  "defaultValue",
  "summary",
  "typeParam",
  "privateRemarks",
  "inheritDoc",
  "internal",
  "label",
  "sealed",
  "virtual",
  "eventProperty",
  "experimental",
  "alpha",
  "beta",
];

// typeAware and typeCheck are passed as flags in package.json's lint scripts, and typeAware is off
// here so the preset cannot turn it on: oxlint cannot scope them by path, and plugins/claude/ is
// typechecked against Claude Code's own types, which only the engine has. The type-aware run
// ignores plugins/claude/; a second run without type awareness lints plugins/claude/hooks/ and
// plugins/claude/tests/ under this same config.
export default defineConfig({
  extends: [
    {
      ...cloudflare,
      plugins: cloudflare.plugins?.filter(
        (plugin) => !["react", "jsx-a11y", "vitest"].includes(plugin),
      ),
    },
  ],
  plugins: ["typescript", "unicorn", "oxc", "import", "jsdoc"],
  options: {
    typeAware: false,
    typeCheck: false,
    respectEslintDisableDirectives: true,
  },
  categories: {
    correctness: "error",
  },
  env: {
    builtin: true,
    node: true,
  },
  globals: {
    Bun: "readonly",
  },
  rules: {
    "import/no-duplicates": "error",
    // Set without the preset's allowMixedPromiseArrays option, as this repo had it.
    "typescript/await-thenable": "error",
    // The preset's args: "none" would stop unused parameters reporting; this keeps oxlint's default.
    "no-unused-vars": [
      "error",
      { args: "after-used", argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
    ],
    // The ANSI-parsing regexes match control characters by design.
    "no-control-regex": "off",
    // `\x1b` is the conventional spelling of an ANSI escape.
    "unicorn/no-hex-escape": "off",
    // Bun's transpiler rewrites non-ASCII characters inside a String.raw template into \u escapes,
    // which changes the string.
    "unicorn/prefer-string-raw": "off",
    // Casts at parse boundaries follow the schema check that validates them, which the rule cannot
    // see.
    "typescript/no-unsafe-type-assertion": "off",
    // `Record<string, unknown>` is the honest type of an unparsed TOML or wire object, and a JSON
    // value type is false for TOML: `Bun.TOML.parse` returns Temporal dates.
    "quality/no-unsafe-dictionary-type": "off",
    // `unknown` is the honest return type of a generic forwarder and of a TOML or JSON value before
    // it is parsed.
    "quality/no-unknown-returns": "off",
    // An interface with no index signature converts to a raw record only through `unknown`, at the
    // same boundaries as the casts `typescript/no-unsafe-type-assertion` allows.
    "quality/no-chained-type-assertions": "off",
    // A conditional spread leaves an optional key out at its place in the literal; separate
    // statements would reorder the keys of serialized output.
    "quality/no-conditional-empty-object-spread": "off",

    // Doc comments. The jsdoc plugin's correctness rules are set one by one below, so each
    // level is a choice rather than a category default.
    "jsdoc/check-access": "error",
    "jsdoc/check-property-names": "error",
    // typed:true rejects the tags TypeScript already carries (@public, @readonly,
    // @typedef); definedTags re-admits the TSDoc tags this repo writes.
    "jsdoc/check-tag-names": ["error", { typed: true, definedTags }],
    "jsdoc/empty-tags": "error",
    "jsdoc/implements-on-classes": "error",
    "jsdoc/no-blank-blocks": "error",
    "jsdoc/no-defaults": "error",
    "jsdoc/require-param-name": "error",
    "jsdoc/require-property": "error",
    "jsdoc/require-property-name": "error",

    // Off in TypeScript: the type is always in the signature, so a `@param {T}` would be
    // the signature retyped. The .js override below turns the first three back on.
    "jsdoc/require-param-type": "off",
    "jsdoc/require-returns-type": "off",
    "jsdoc/require-property-type": "off",
    "jsdoc/require-throws-type": "off",

    // Off: these demand a tag per parameter, a `@returns` on every documented function, or a
    // description on every tag, most of which would restate the signature. Block tags belong
    // where they carry a contract.
    "jsdoc/require-param": "off",
    "jsdoc/require-returns": "off",
    "jsdoc/require-yields": "off",
    "jsdoc/require-param-description": "off",
    "jsdoc/require-property-description": "off",
    "jsdoc/require-returns-description": "off",
    "jsdoc/require-throws-description": "off",
    "jsdoc/require-yields-description": "off",
  },
  overrides: [
    {
      // The preset turns these off for TypeScript files; this repo keeps them on.
      files: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"],
      rules: {
        "constructor-super": "error",
        "getter-return": "error",
        "no-class-assign": "error",
        "no-const-assign": "error",
        "no-dupe-class-members": "error",
        "no-dupe-keys": "error",
        "no-func-assign": "error",
        "no-import-assign": "error",
        "no-new-native-nonconstructor": "error",
        "no-obj-calls": "error",
        "no-setter-return": "error",
        "no-this-before-super": "error",
        "no-unreachable": "error",
        "no-unsafe-negation": "error",
        "no-with": "error",
      },
    },
    {
      // In JavaScript the braces in `@param {T}` are the only place a type can be written.
      files: ["**/*.js", "**/*.mjs", "**/*.cjs", "**/*.jsx"],
      rules: {
        // typed:false admits @typedef, @type and the other tags that carry JavaScript's types.
        "jsdoc/check-tag-names": ["error", { typed: false, definedTags }],
        "jsdoc/require-param-type": "error",
        "jsdoc/require-returns-type": "error",
        "jsdoc/require-property-type": "error",
      },
    },
    {
      files: ["test/**/*.ts"],
      rules: {
        "typescript/no-explicit-any": "off",
        "typescript/no-non-null-assertion": "off",
        "typescript/no-unsafe-argument": "off",
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-member-access": "off",
        "typescript/only-throw-error": "off",
        "typescript/unbound-method": "off",
      },
    },
    {
      // The scripts print their reports to the console by design.
      files: ["scripts/**"],
      rules: {
        "no-console": "off",
      },
    },
  ],
  ignorePatterns: [
    ...cloudflare.ignorePatterns,
    "dist/**",
    "node_modules/**",
    "coverage/**",
    ".agents/**",
  ],
});
