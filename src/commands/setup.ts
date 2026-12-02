import path from "node:path";
import { INSTALL_ADAPTERS, installAdapter } from "../install/installer";
import { stagedBinaryPath, stagedCommand } from "../install/staging";
import type { ConfigureSettingsResult, SetupFlags } from "../install/types";
import type { PlatformRuntime } from "../platform/platformRuntime";
import type { AgentType } from "../providers/types";
import {
  missingValueError,
  parseArguments,
  reportArgumentError,
  unknownArgumentError,
} from "./args";
import type { ArgumentGrammar, ArgumentToken } from "./args";
import { report, writers } from "./report";
import type { CliCommand, CommandContext } from "./types";

const setupUsage =
  "setup [claude|antigravity] [--agent claude|antigravity|-a claude|antigravity] [--refresh-interval N|--no-refresh] [--padding N] [--hide-vim-mode-indicator|--show-vim-mode-indicator] [--agent-panel|--no-agent-panel] [--stack-with-default|--no-stack-with-default] [--replace-existing]";

/** One `setup` invocation's parsed intent: the agent, and the flags its install adapter reads. */
export interface SetupSelections extends SetupFlags {
  agentArg: AgentType;
}

type SetupBooleanField =
  | "hideVimModeIndicator"
  | "agentPanel"
  | "stackWithDefault"
  | "replaceExisting";

const SETUP_TOGGLE_FLAGS: ReadonlyMap<string, readonly [SetupBooleanField, boolean]> = new Map([
  ["--hide-vim-mode-indicator", ["hideVimModeIndicator", true]],
  ["--show-vim-mode-indicator", ["hideVimModeIndicator", false]],
  ["--agent-panel", ["agentPanel", true]],
  ["--no-agent-panel", ["agentPanel", false]],
  ["--stack-with-default", ["stackWithDefault", true]],
  ["--no-stack-with-default", ["stackWithDefault", false]],
  ["--replace-existing", ["replaceExisting", true]],
]);

const SETUP_AGENTS: ReadonlyArray<AgentType> = ["claude", "antigravity"];

const SETUP_GRAMMAR: ArgumentGrammar = {
  command: "setup",
  valueFlags: ["--agent", "--refresh-interval", "--padding"],
  booleanFlags: ["--no-refresh", ...SETUP_TOGGLE_FLAGS.keys()],
  shortFlags: { "-a": "--agent" },
  repeated: "last",
  maxPositionals: Number.POSITIVE_INFINITY,
  positionalValues: SETUP_AGENTS,
};

/** Every flag some install adapter accepts: the flags whose ownership `setup` checks. */
const SETUP_ADAPTER_FLAGS: ReadonlySet<string> = new Set(
  INSTALL_ADAPTERS.flatMap((adapter) => adapter.acceptedFlags),
);

/**
 * The first adapter flag, in argv order, that the selected agent's install adapter does not
 * accept, and the agents whose adapters do. `setup` refuses it rather than accepting it and leaving
 * the settings file unchanged.
 */
function firstUnacceptedFlag(
  flagsSeen: ReadonlyArray<string>,
  agent: AgentType,
): { flag: string; owners: string } | undefined {
  const accepted = installAdapter(agent).acceptedFlags;
  const flag = flagsSeen.find((candidate) => !accepted.includes(candidate));
  if (flag === undefined) {
    return undefined;
  }
  const owners = INSTALL_ADAPTERS.filter((adapter) => adapter.acceptedFlags.includes(flag));
  return { flag, owners: owners.map((adapter) => adapter.agent).join(" and ") };
}

function parseSetupInteger(value: string, minimum: number): number | null {
  if (!/^\d+$/.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : null;
}

function isSetupAgent(value: string): value is AgentType {
  return (SETUP_AGENTS as ReadonlyArray<string>).includes(value);
}

/**
 * The selections one value flag sets, or the error it earns. An empty value is refused, never
 * taken as a blank setting.
 */
function readSetupValue(
  token: Extract<ArgumentToken, { kind: "value" }>,
): { readonly error: string } | { readonly fields: Partial<SetupSelections> } {
  const { name, written, value } = token;
  if (name === "--refresh-interval") {
    const parsed = parseSetupInteger(value, 1);
    if (parsed === null) {
      return { error: "error: --refresh-interval must be an integer of at least 1" };
    }
    return { fields: { refreshInterval: parsed } };
  }
  if (name === "--padding") {
    const parsed = parseSetupInteger(value, 0);
    if (parsed === null) {
      return { error: "error: --padding must be a non-negative integer" };
    }
    return { fields: { padding: parsed } };
  }
  if (value === "") {
    return { error: missingValueError(SETUP_GRAMMAR.command, written) };
  }
  if (name === "--agent") {
    if (!isSetupAgent(value)) {
      return { error: `error: unknown agent '${value}'` };
    }
    return { fields: { agentArg: value } };
  }
  // Unreachable while every flag in `SETUP_GRAMMAR.valueFlags` has a branch above.
  return { error: unknownArgumentError(SETUP_GRAMMAR.command, written) };
}

/**
 * The agents named in argv order, whether as the positional or with `--agent` or `-a`.
 * `setup` takes one, so a second naming is an error even when it repeats the first.
 */
function agentsNamed(tokens: ReadonlyArray<ArgumentToken>): Array<string> {
  return tokens.flatMap((token) =>
    token.kind === "positional" || (token.kind === "value" && token.name === "--agent")
      ? [token.value]
      : [],
  );
}

type SetupParse =
  | { readonly ok: true; readonly selections: SetupSelections }
  | { readonly ok: false; readonly error: string };

/**
 * Read `setup`'s arguments into the selections its install adapter runs with, or the first error.
 *
 * @remarks
 * The agent is named at most once, as the positional or with `--agent` or `-a`; naming it again,
 * even the same one, is an error. Every other argument is last-wins, unlike in `config`, `preview`
 * and `doctor`: the grammar keeps the last occurrence of a repeated value flag, and the tokens are
 * folded in argv order, so a later flag overrides an earlier one that sets the same field
 * (`--agent-panel --no-agent-panel` is off, `--refresh-interval 5 --no-refresh` has no interval).
 * Every occurrence of a value flag is still validated, so a later valid value never hides an earlier
 * invalid one. Errors come in four tiers: an argument the grammar does not recognise, then an
 * invalid value in argv order, then a second naming of the agent, then a flag the settled agent's
 * adapter does not accept.
 */
export function readSetupSelections(args: ReadonlyArray<string>): SetupParse {
  const parse = parseArguments(args, SETUP_GRAMMAR);
  if (!parse.ok) {
    return parse;
  }
  const { tokens, values } = parse.parsed;

  const selections: SetupSelections = { agentArg: "antigravity", replaceExisting: false };
  // The agent can follow the flags (`setup --no-refresh claude`), so ownership is checked once
  // the fold has settled it.
  const adapterFlagsSeen: Array<string> = [];
  for (const token of tokens) {
    if (token.kind === "positional") {
      // The grammar's positionalValues already admits only agents; this narrows the type.
      if (isSetupAgent(token.value)) {
        selections.agentArg = token.value;
      }
      continue;
    }
    if (SETUP_ADAPTER_FLAGS.has(token.name)) {
      adapterFlagsSeen.push(token.name);
    }
    if (token.kind === "value") {
      const read = readSetupValue(token);
      if ("error" in read) {
        return { ok: false, error: read.error };
      }
      // Applied at the occurrence the grammar's repeat rule kept, so its argv position still
      // decides against a different flag that sets the same field.
      if (values.get(token.name) === token.value) {
        Object.assign(selections, read.fields);
      }
    } else if (token.name === "--no-refresh") {
      selections.refreshInterval = null;
    } else {
      const toggle = SETUP_TOGGLE_FLAGS.get(token.name);
      if (toggle !== undefined) {
        selections[toggle[0]] = toggle[1];
      }
    }
  }

  const named = agentsNamed(tokens);
  if (named.length > 1) {
    return {
      ok: false,
      error: `error: setup takes one agent, and '${named[0]}' and '${named[1]}' were both named`,
    };
  }

  const unaccepted = firstUnacceptedFlag(adapterFlagsSeen, selections.agentArg);
  if (unaccepted !== undefined) {
    return {
      ok: false,
      error: `error: ${unaccepted.flag} applies only to ${unaccepted.owners}, not ${selections.agentArg}`,
    };
  }

  return { ok: true, selections };
}

function reportSetupResult(ctx: CommandContext, res: ConfigureSettingsResult): number {
  const { out, err } = writers(ctx);
  if (!res.success) {
    err(
      res.stageFailure !== undefined
        ? report`Failed to stage ${res.stageFailure}: ${String(res.error)}\n`
        : report`Failed to configure statusLine: ${String(res.error)}\n`,
    );
    return 1;
  }

  out(
    report`${res.changed ? "Successfully configured statusLine in" : "Configuration already current in"} ${res.settingsPath}\nCommand: ${res.command}\n`,
  );
  for (const { label, path, outcome } of res.staged ?? []) {
    out(report`${label}: ${path} (${outcome})\n`);
  }
  for (const item of res.skipped ?? []) {
    out(report`Preserved: ${item}\n`);
  }
  const binaryPath = stagedBinaryPath(ctx.runtime);
  if (binaryPath !== null && !onPath(ctx.runtime, binaryPath)) {
    out(
      report`Not on PATH: call ${stagedCommand(binaryPath)} directly, or add ${path.dirname(binaryPath)} to PATH to run it as agent-statusbar.\n`,
    );
  }
  return 0;
}

/**
 * Whether some directory on `PATH` holds an `agent-statusbar` that resolves to the staged binary at
 * `binaryPath`, so the user can already run it by name. Another `agent-statusbar` there does not count.
 */
function onPath(runtime: PlatformRuntime, binaryPath: string): boolean {
  const staged = runtime.realpathSync(binaryPath);
  if (staged === null) {
    return false;
  }
  return (runtime.env("PATH") ?? "")
    .split(":")
    .filter((directory) => directory !== "")
    .some((directory) => runtime.realpathSync(path.join(directory, "agent-statusbar")) === staged);
}

export class SetupCommand implements CliCommand {
  readonly description =
    "Stage this agent-statusbar binary and configure Claude Code or Antigravity to run it";
  readonly usage = setupUsage;

  async execute(ctx: CommandContext): Promise<number> {
    const parse = readSetupSelections(ctx.args);
    if (!parse.ok) {
      return reportArgumentError(ctx, parse.error, setupUsage);
    }

    const { agentArg, ...flags } = parse.selections;
    // Setup stages the binary it is running from. From source that would be Bun, so it refuses
    // before reading a settings file or writing anything.
    if (ctx.runtime.compiledExecutablePath() === null) {
      writers(ctx).err(
        report`error: setup stages the compiled agent-statusbar binary, and this is running from source; build it first: 'bun run build' then 'dist/agent-statusbar setup ${agentArg}'\n`,
      );
      return 1;
    }
    const res = await installAdapter(agentArg).setup(flags, ctx.runtime);

    return reportSetupResult(ctx, res);
  }
}
