import { parseColor } from "../text/color";
import { ConfigEngine } from "../config/engine";
import { ConfigStore } from "../config/store";
import { effectiveDocument, renderConfigToml } from "../config/render";
import { GLOBAL_KEYS } from "../config/documentGrammar";
import { findPreset, listPresets } from "../presets";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { PROVIDER_DEFAULT_PRESETS } from "../providers/defaults";
import { quotedList } from "../text/format";
import { visibleControlEscapes } from "../text/sanitize";
import { parseArguments, reportArgumentError } from "./args";
import type { ArgumentGrammar, ParsedArguments } from "./args";
import { chromePainter } from "./chrome";
import { formatConfigFinding } from "./configFinding";
import { rendered, report, writers } from "./report";
import type { CliCommand, CommandContext } from "./types";

/**
 * One `config` subcommand: the arguments it accepts after its own name, and the handler that gets
 * the invocation, the store the command opened for it and those arguments once parsed, and answers
 * with the exit code. A handler that has no use for the store or the arguments omits them.
 */
interface Subcommand {
  readonly grammar: Omit<ArgumentGrammar, "command">;
  readonly run: (
    ctx: CommandContext,
    store: ConfigStore,
    args: ParsedArguments,
  ) => Promise<number> | number;
}

const CONFIG_USAGE =
  "config [show [--agent=<name>] [--default] [--raw] | validate | presets | init [--preset=<name>] [--force] | get <key>]";

/**
 * The one sentence every path that could not get at the authored document prints. Reading it is
 * what `--raw` and `get` do before anything else, so a document that will not parse is the same
 * failure in both.
 */
function reportUnreadable(ctx: CommandContext, error: unknown): number {
  writers(ctx).err(report`Unable to read configuration: ${String(error)}\n`);
  return 1;
}

/**
 * `--raw`: the authored document as JSON, as it parses: comments and formatting are not kept.
 *
 * @remarks
 * "What did I actually write" is a different question from "what does that resolve to", which is
 * what `show` answers without the flag. On a machine with no configuration file the honest answer
 * to the first is `{}`, which is why it is the flag and not the default.
 */
function showAuthoredDocument(ctx: CommandContext, store: ConfigStore): number {
  try {
    // `JSON.stringify` escapes only U+0000 to U+001F, so each line goes through
    // `visibleControlEscapes` for the rest of its set: an escape is a JSON `\uXXXX` of the same
    // code point, and every raw newline left is the indentation's, never a string's.
    const json = JSON.stringify(store.read(), null, 2)
      .split("\n")
      .map(visibleControlEscapes)
      .join("\n");
    // `config show --raw` JSON.
    writers(ctx).out(report`${rendered(json)}\n`);
    return 0;
  } catch (error) {
    return reportUnreadable(ctx, error);
  }
}

/** Whose scope `show` resolves. No `--agent`, or an empty or all-blank value, means Claude. */
function requestedAgent(args: ParsedArguments): string {
  return args.values.get("--agent")?.trim() || "claude";
}

/**
 * The configuration the named agent actually runs with, rendered as TOML.
 *
 * @remarks
 * `--default` asks what a machine with no configuration file would get, which is the trusted
 * provider default, so it is resolved against an empty document rather than against whatever
 * happens to be on this disk.
 */
async function showResolvedConfiguration(
  ctx: CommandContext,
  agent: string,
  useDefault: boolean,
): Promise<number> {
  const engine = new ConfigEngine(ctx.runtime, PROVIDER_DEFAULT_PRESETS);
  try {
    const resolution = await engine.resolve(
      agent,
      useDefault
        ? {
            kind: "document",
            path: "<defaults>",
            content: "",
          }
        : undefined,
    );
    // `renderConfigToml` output.
    writers(ctx).out(rendered(renderConfigToml(effectiveDocument(resolution.config, agent))));
    return 0;
  } catch (error) {
    return reportUnreadable(ctx, error);
  }
}

/** `show`: the resolved configuration, or the authored one under `--raw`. */
async function showConfiguration(
  ctx: CommandContext,
  store: ConfigStore,
  args: ParsedArguments,
): Promise<number> {
  if (args.booleans.has("--raw")) {
    return showAuthoredDocument(ctx, store);
  }

  const agent = requestedAgent(args);
  if (!Object.hasOwn(PROVIDER_DEFAULT_PRESETS, agent)) {
    writers(ctx).err(
      report`error: unknown agent '${agent}'; expected ${quotedList(Object.keys(PROVIDER_DEFAULT_PRESETS))}\n`,
    );
    return 1;
  }
  return await showResolvedConfiguration(ctx, agent, args.booleans.has("--default"));
}

/**
 * Validate the authored document, if there is one.
 *
 * @remarks
 * Errors go to stderr and warnings to stdout whether or not the document as a whole passes: a
 * warning describes a configuration that loads and renders, just not the way it reads on the page.
 */
async function validateConfiguration(ctx: CommandContext): Promise<number> {
  const { out, err } = writers(ctx);
  const validation = await new ConfigEngine(ctx.runtime).validate();
  if (!validation.authored) {
    out(report`No configuration document found. The built-in defaults are valid.\n`);
    return 0;
  }

  if (validation.valid) {
    out(report`✓ Configuration at ${validation.source} is valid.\n`);
  } else {
    err(report`✗ Configuration validation errors in ${validation.source}:\n`);
  }
  for (const entry of validation.diagnostics) {
    const output = report`  - ${formatConfigFinding(entry, validation.source)}\n`;
    if (entry.severity === "error") {
      err(output);
    } else {
      out(output);
    }
  }
  return validation.valid ? 0 : 1;
}

/**
 * What a preset's listing says after its name, if anything. A preset with `layout.lines` is listed
 * by its name alone. A custom preset that fails to parse still exists and still has to be listed,
 * marked unreadable until it is fixed. A preset that resolves without `layout.lines` is not broken:
 * a preset is a fragment of the configuration document and may set only a theme, a separator or a
 * `[widgets.<type>]` table, so the listing names the top-level keys it sets, in the order it wrote
 * them. A preset that sets nothing at all is valid too, and is listed as having no layout and
 * nothing else.
 */
function presetLabel(name: string, runtime: PlatformRuntime): string | undefined {
  const resolved = findPreset(name, runtime);
  if (resolved.status === "failed") {
    return "unreadable";
  }
  if ((resolved.fragment.layout?.lines?.length ?? 0) > 0) {
    return undefined;
  }
  const keys = Object.keys(resolved.fragment);
  return keys.length > 0 ? `no layout; sets ${keys.join(", ")}` : "no layout";
}

/**
 * `presets`.
 *
 * @remarks
 * Through PresetEngine's discovery, not the built-in table: a name you can pass to `--preset=` and
 * not see listed here is the listing being wrong about what exists.
 */
function listAvailablePresets(ctx: CommandContext): number {
  // Chrome follows the same `NO_COLOR` decision as the HUD itself.
  const paint = chromePainter(ctx.runtime);
  const { out } = writers(ctx);

  out(report`${paint("Available agent-statusbar Presets:", { bold: true })}\n\n`);
  for (const name of listPresets(ctx.runtime)) {
    const painted = paint(name, { fg: parseColor("cyan") });
    const label = presetLabel(name, ctx.runtime);
    out(label === undefined ? report`  - ${painted}\n` : report`  - ${painted} (${label})\n`);
  }
  out(
    report`\nApply with: ${paint("agent-statusbar config init --preset=<name>", { fg: parseColor("yellow") })}\n`,
  );
  return 0;
}

/** `init`: write the starter document for a preset, once, unless `--force` says otherwise. */
async function initializeConfiguration(
  ctx: CommandContext,
  store: ConfigStore,
  args: ParsedArguments,
): Promise<number> {
  const force = args.booleans.has("--force");
  const presetName = args.values.get("--preset")?.trim() || "default";

  const result = await store.initialize(presetName, { force });
  if (!result.success) {
    writers(ctx).err(report`Failed to initialize configuration: ${String(result.error)}\n`);
    return 1;
  }
  writers(ctx).out(report`Initialized '${presetName}' configuration at ${String(result.path)}\n`);
  return 0;
}

/** Scalars print as themselves so a shell can consume them; anything else prints as JSON. */
function renderValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value, null, 2);
}

/** `get <key>`: one authored dotted path, read from the document as written. */
function readConfigurationKey(
  ctx: CommandContext,
  store: ConfigStore,
  args: ParsedArguments,
): number {
  const { out, err } = writers(ctx);
  const key = args.positionals[0];
  if (!key) {
    err(report`error: missing key for config get\n`);
    return 1;
  }

  let value: unknown;
  try {
    value = store.get(key);
  } catch (error) {
    return reportUnreadable(ctx, error);
  }

  if (value === undefined) {
    // Only the first segment is checked against the grammar's top-level keys: a key under one of
    // them that the file does not set reads as not set, which is true of the file.
    const segments = store.pathSegments(key);
    if (segments === null || !GLOBAL_KEYS.has(segments[0] ?? "")) {
      err(report`error: unknown config key '${key}'\n`);
    } else {
      err(
        report`error: config key '${key}' is not set in the configuration file; 'agent-statusbar config show' prints the resolved values\n`,
      );
    }
    return 1;
  }
  // `config get`'s value: machine output, which a shell consumes as it is.
  out(report`${rendered(renderValue(value))}\n`);
  return 0;
}

/** Every name `config` answers to. A Map so no key comes from a prototype. */
const SUBCOMMANDS = new Map<string, Subcommand>([
  [
    "show",
    {
      grammar: { valueFlags: ["--agent"], booleanFlags: ["--default", "--raw"] },
      run: showConfiguration,
    },
  ],
  ["validate", { grammar: {}, run: validateConfiguration }],
  ["presets", { grammar: {}, run: listAvailablePresets }],
  [
    "init",
    {
      grammar: { valueFlags: ["--preset"], booleanFlags: ["--force"] },
      run: initializeConfiguration,
    },
  ],
  ["get", { grammar: { maxPositionals: 1 }, run: readConfigurationKey }],
]);

/** Every subcommand name `config` answers to, read off {@link SUBCOMMANDS}. */
export const CONFIG_SUBCOMMAND_NAMES: ReadonlyArray<string> = Object.freeze([
  ...SUBCOMMANDS.keys(),
]);

export class ConfigCommand implements CliCommand {
  readonly description = "Show, validate, initialise and query the authored configuration";
  readonly usage = CONFIG_USAGE;

  async execute(ctx: CommandContext): Promise<number> {
    const sub = ctx.args[0] ?? "show";

    const subcommand = SUBCOMMANDS.get(sub);
    if (!subcommand) {
      return reportArgumentError(ctx, `error: unknown config command '${sub}'`, CONFIG_USAGE);
    }
    // Everything after the subcommand's name is its arguments; a bare `config` has none.
    const parse = parseArguments(ctx.args.slice(1), {
      command: `config ${sub}`,
      ...subcommand.grammar,
    });
    if (!parse.ok) {
      return reportArgumentError(ctx, parse.error, CONFIG_USAGE);
    }
    return await subcommand.run(ctx, new ConfigStore(ctx.runtime), parse.parsed);
  }
}
