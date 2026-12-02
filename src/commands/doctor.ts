import { errorMessage } from "../platform/primitives";
import { parseColor } from "../text/color";
import { defaultColorEnabled } from "../config/cascade";
import { ConfigEngine, defaultConfigPath } from "../config/engine";
import { PROVIDER_DEFAULT_PRESETS } from "../providers/defaults";
import type { PlatformRuntime } from "../platform/platformRuntime";
import type { TextStyle } from "../text/styled";
import { parseArguments, reportArgumentError } from "./args";
import { chromePainter } from "./chrome";
import type { ChromePaint } from "./chrome";
import { formatConfigFinding } from "./configFinding";
import { report, writers } from "./report";
import type { ReportWriters } from "./report";
import type { CliCommand, CommandContext } from "./types";
import { INSTALL_AGENTS, diagnoseInstallation, repairInstallation } from "../install/installer";
import { stagedBinaryMissing } from "../install/staging";
import type { DiagnosticCheck, InstallationDiagnosis, RepairOutcome } from "../install/types";
import type { AgentType } from "../providers/types";
import type { ReadingStore } from "../readings/registry";
import { createReadingStore } from "../readings/store";
import { removeOrphanedRootEntries } from "../readings/cacheRootRemoval";
import type { Orphan } from "../readings/cacheRootRemoval";
import { detectThemeSelection } from "../themes";

/**
 * The one cache root, per reading, as `ReadingStore.inspect()` reports it.
 *
 * `insecure` is surfaced because a cache file wider than 0o600 holds a real email and a real
 * repository's dirtiness, and that is exactly what a doctor exists to report.
 *
 * The per-reading number is files, not logical entries: a fenced reading's container also holds
 * its generation claim, so counting only results would hide exactly the state a stuck refresh
 * leaves behind.
 */
function inspectCache(store: ReadingStore): DiagnosticCheck {
  const report = store.inspect();
  if (!report.root) {
    return {
      name: "Cache",
      status: "warn",
      details:
        "No cache root: neither AGENT_STATUSBAR_CACHE_DIR, an absolute XDG_CACHE_HOME, nor a home directory",
      remedy: "Set AGENT_STATUSBAR_CACHE_DIR to a private directory",
    };
  }

  // Every name below comes off the filesystem, and an overridden root may be shared with other
  // tools. They go into the check raw: `printCheckResults` escapes the details and remedy as it
  // prints them, so a name holding ESC or BEL reads as `\u001b` text there. `report` keeps the
  // real names, because `--fix` removes by them.
  const origin = report.overridden ? " (AGENT_STATUSBAR_CACHE_DIR)" : "";
  const readings =
    report.readings.length === 0
      ? "no readings cached yet"
      : report.readings
          .map(
            (reading) =>
              `${reading.name} ${reading.entries} file(s)` +
              (reading.stale > 0 ? `, ${reading.stale} stale` : ""),
          )
          .join(", ");
  const insecure = report.readings.reduce((total, reading) => total + reading.insecure, 0);
  const orphaned =
    report.orphans.length === 0 ? "" : ` — orphaned: ${describeOrphans(report.orphans).join(", ")}`;
  // Links are named and nothing more, so a person can see what is in their cache and read from
  // the same line that agent-statusbar will not touch it.
  const linked =
    report.symlinks.length === 0 ? "" : ` — symlink: ${report.symlinks.join(", ")} (left alone)`;
  const details = `${report.root}${origin}: ${readings}${orphaned}${linked}`;

  if (insecure > 0) {
    // Under an override the root may be shared with other tools, so the remedy names only the
    // reading directories that hold the wide paths; every child of the default root is agent-statusbar's.
    const removable = report.overridden
      ? report.readings
          .filter((reading) => reading.insecure > 0)
          .map((reading) => `${report.root}/${reading.name}`)
          .join(", ")
      : report.root;
    return {
      name: "Cache",
      status: "warn",
      details: `${details} — ${insecure} path(s) wider than 0600/0700`,
      remedy: `Remove ${removable} and let agent-statusbar recreate it`,
    };
  }
  if (orphaned) {
    return {
      name: "Cache",
      status: "warn",
      details,
      // Under an override the orphan list is a report, not a work list: `--fix` will not act on it.
      remedy: report.overridden
        ? "Not removed under AGENT_STATUSBAR_CACHE_DIR — delete them yourself, or unset the override"
        : "agent-statusbar doctor --fix",
      ...(report.overridden ? {} : { fixable: true as const }),
    };
  }
  return { name: "Cache", status: "ok", details };
}

/**
 * Orphan names as listed, such as `transcript/` and `width.json`: a trailing slash is how a reader
 * tells a leftover tree from a file.
 * The names are raw: every line that lists them is written through `report`, which escapes them.
 */
function describeOrphans(orphans: Array<{ name: string; directory: boolean }>): Array<string> {
  return orphans.map((orphan) => (orphan.directory ? `${orphan.name}/` : orphan.name));
}

/** Whether a cache repair acted, and the exit status it owes. */
interface CacheRepair {
  acted: boolean;
  code: number;
}

/**
 * The cache half of `--fix`: sweep every reading, then remove what is not a reading at all.
 *
 * Runs before the agent repairs and regardless of whether any agent needs repairing, because a
 * cache that has grown to 10 MB of dead claims is a fault in its own right. `force` bypasses the
 * sweep's hourly marker: a person who typed `--fix` is not asking to be throttled.
 *
 * Orphans are removed by {@link removeOrphanedRootEntries}, which leaves every one in place under
 * `AGENT_STATUSBAR_CACHE_DIR` and says why. Sweeping still runs under an override, because it only ever
 * descends `<root>/<known-reading>/` and only condemns entries shaped like this store's own.
 *
 * An orphan whose removal failed is reported on stderr and makes `--fix` exit 1; the ✓ line names,
 * and counts, only the orphans that are gone.
 *
 * Returns whether it acted (a failed removal counts), and the exit status it owes.
 */
function repairCache(store: ReadingStore, ctx: CommandContext): CacheRepair {
  const { out, err } = writers(ctx);
  const inspection = store.inspect();
  if (!inspection.root) {
    return { acted: false, code: 0 };
  }
  let acted = false;
  let code = 0;

  for (const reading of inspection.readings) {
    const swept = store.sweep(reading.name, { force: true });
    if (swept.files === 0 && swept.containers === 0) {
      continue;
    }
    out(
      report`  ✓ Swept ${reading.name}: ${swept.containers} container(s), ${swept.files} file(s), ${swept.bytes} byte(s)\n`,
    );
    acted = true;
  }

  const removals = removeOrphanedRootEntries(ctx.runtime, inspection);
  const left = removals.filter((removal) => removal.outcome === "left");
  if (left.length > 0) {
    const leftAlone = describeOrphans(left.map((removal) => removal.orphan));
    out(
      report`  · Left alone under AGENT_STATUSBAR_CACHE_DIR: ${leftAlone.join(", ")} — an overridden root may hold files agent-statusbar does not own\n`,
    );
  }
  const total = { files: 0, directories: 0, bytes: 0 };
  const gone: Array<Orphan> = [];
  for (const removal of removals) {
    if (removal.outcome === "removed") {
      gone.push(removal.orphan);
      total.files += removal.removed.files;
      total.directories += removal.removed.directories;
      total.bytes += removal.removed.bytes;
    } else if (removal.outcome === "failed") {
      err(
        report`  ✗ Removal failed for orphaned root entry ${removal.path}: some entries could not be removed\n`,
      );
      code = 1;
    }
  }
  if (gone.length > 0) {
    out(
      report`  ✓ Removed orphaned root entries: ${describeOrphans(gone).join(", ")} (${total.directories} directory(ies), ${total.files} file(s), ${total.bytes} byte(s))\n`,
    );
  }
  if (removals.length > left.length) {
    acted = true;
  }
  return { acted, code };
}

/**
 * Report whether the authored config actually loads. Fallback is decided per agent, by
 * `ConfigEngine.resolve`'s `usedFallback`, so the failing line names the agents that render with
 * the built-in defaults and the agents that still render the document, and answers the question
 * the status line's marker can only raise. With no authored document (nothing at the path, an
 * empty file there, or no path at all) the built-in defaults are in use, and the line says so
 * rather than claiming a file loaded.
 */
async function inspectAuthoredConfig(runtime: PlatformRuntime): Promise<DiagnosticCheck> {
  try {
    const report = await new ConfigEngine(runtime).validate();
    if (!report.authored) {
      const where = defaultConfigPath(runtime) === null ? "" : ` at ${report.source}`;
      return {
        name: "Config",
        status: "ok",
        details: `no configuration document${where}; the built-in defaults are in use`,
      };
    }
    if (report.valid) {
      return { name: "Config", status: "ok", details: `${report.source} loads cleanly` };
    }
    const errors = report.diagnostics.filter((entry) => entry.severity === "error");
    const first = errors[0];
    const engine = new ConfigEngine(runtime, PROVIDER_DEFAULT_PRESETS);
    const fallsBack: Array<string> = [];
    const usesDocument: Array<string> = [];
    for (const agent of Object.keys(PROVIDER_DEFAULT_PRESETS) as Array<AgentType>) {
      const resolved = await engine.resolve(agent);
      (resolved.usedFallback ? fallsBack : usesDocument).push(agent);
    }
    const clauses = [
      fallsBack.length > 0 ? `the built-in defaults are used for ${fallsBack.join(" and ")}` : "",
      usesDocument.length > 0 ? `the document is still used for ${usesDocument.join(" and ")}` : "",
    ].filter((clause) => clause !== "");
    return {
      name: "Config",
      status: "fail",
      details:
        `${report.source} has errors: ${clauses.join("; ")} — ${errors.length} error(s), first: ` +
        (first ? formatConfigFinding(first, report.source) : ""),
      remedy: "Run 'agent-statusbar config validate' for the full list",
    };
  } catch (error) {
    // A throw is not "no config": the configured file could not be checked, so it is a failure.
    const source = defaultConfigPath(runtime) ?? "<defaults>";
    const message = errorMessage(error);
    return {
      name: "Config",
      status: "fail",
      details: `${source} could not be validated — ${message}`,
      remedy: "Run 'agent-statusbar config validate' to see the error",
    };
  }
}

/** Report the automatic theme from the detector that rendering itself uses. */
function inspectTheme(runtime: PlatformRuntime): DiagnosticCheck {
  const selection = detectThemeSelection(runtime);
  const colorterm =
    selection.colorterm === undefined ? "COLORTERM unset" : `COLORTERM=${selection.colorterm}`;
  const color = defaultColorEnabled(runtime) ? "" : "; colour off (NO_COLOR is set)";
  return {
    name: "Theme",
    status: "ok",
    details: `auto → ${selection.name} (${colorterm})${color}`,
  };
}

/**
 * `--fix`, and the agent it names. Bare `--fix` repairs each adapter agent-statusbar is already set up
 * for whose check it can clear, and sets up none; a named agent is attempted, and set up when it
 * is not.
 */
interface DoctorInvocation {
  readonly isFix: boolean;
  readonly fixAgent: AgentType | undefined;
}

/**
 * Read `--fix` and the one agent it may name, or the error for the first argument doctor does not
 * recognise. An agent named without `--fix` is accepted and changes nothing.
 */
function parseInvocation(
  args: ReadonlyArray<string>,
): DoctorInvocation | { readonly error: string } {
  const parse = parseArguments(args, {
    command: "doctor",
    booleanFlags: ["--fix"],
    maxPositionals: 1,
    positionalValues: INSTALL_AGENTS,
  });
  if (!parse.ok) {
    return { error: parse.error };
  }
  const [named] = parse.parsed.positionals;
  const fixAgent = INSTALL_AGENTS.find((agent) => agent === named);
  return { isFix: parse.parsed.booleans.has("--fix"), fixAgent };
}

/**
 * The checks one run produced, the installation diagnosis among them that `--fix` repairs, and the
 * store that produced the cache one: `--fix` sweeps through the same store this run read, so the
 * repair acts against the clock it checked against.
 */
interface DoctorCheckRun {
  readonly checks: Array<DiagnosticCheck>;
  readonly installation: InstallationDiagnosis;
  readonly store: ReadingStore;
}

/**
 * Runs every check in a fixed order. Config precedes Theme because a rejected config is why the
 * detected theme fell back to defaults; the remaining checks have no such dependency on each
 * other and keep this order run to run.
 */
async function runChecks(runtime: PlatformRuntime): Promise<DoctorCheckRun> {
  const checks: Array<DiagnosticCheck> = [];

  checks.push(
    // 0. The authored config. First because a failure here explains the rest: an agent that falls
    //    back renders with the built-in defaults, which the status line reports only as a terse
    //    "config ignored" marker. This is where the actual reason lives.
    await inspectAuthoredConfig(runtime),

    // 1. The automatic theme, immediately after config because it is layer zero beneath it.
    inspectTheme(runtime),
  );

  // 2. The installation, in the engine's order: each provider's checks, with their hints, then
  //    the staged binary when some provider runs agent-statusbar's own command.
  const installation = await diagnoseInstallation(runtime);
  checks.push(...installation.checks);

  // 3. The cache, as the store itself describes it.
  const store = createReadingStore(runtime, runtime.now());
  checks.push(inspectCache(store));

  return { checks, installation, store };
}

/** Each status's tag text and the style it is printed in when colour is on. */
const STATUS_TAGS: Readonly<Record<DiagnosticCheck["status"], { text: string; style: TextStyle }>> =
  {
    ok: { text: "[OK]", style: { fg: parseColor("green") } },
    warn: { text: "[WARN]", style: { fg: parseColor("yellow") } },
    fail: { text: "[FAIL]", style: { fg: parseColor("red") } },
  };
/** The widest tag's visible width, so every check name starts in the same column. */
const TAG_WIDTH = Math.max(...Object.values(STATUS_TAGS).map(({ text }) => text.length));

/**
 * Prints one line per check, tag first.
 *
 * Details, remedies and hints carry paths built from `HOME`, `CLAUDE_CONFIG_DIR` and the running
 * executable, the `COLORTERM` value, and text read out of settings files, so each field is written
 * through `report`, which escapes it: ESC, BEL and bidi code points read as `\u001b` text instead
 * of reaching the terminal as a sequence. Fields are escaped, never whole lines, because the escape
 * also covers the newline that ends each line. The checks themselves keep the real text.
 *
 * The tag is painted through the chrome painter, whose colour decision is the one the Theme line
 * reports, so `NO_COLOR` turns the chrome off along with the HUD. It is padded on its visible text
 * rather than on the escaped string: padding the escapes would leave `[OK]` names one column left
 * of `[WARN]` and `[FAIL]` names.
 */
function printCheckResults(
  checks: Array<DiagnosticCheck>,
  out: ReportWriters["out"],
  isFix: boolean,
  paint: ChromePaint,
): void {
  for (const check of checks) {
    const { text, style } = STATUS_TAGS[check.status];
    const padding = " ".repeat(TAG_WIDTH - text.length);
    out(report`${paint(text, style)}${padding} ${check.name}: ${check.details}\n`);
    // Under `--fix` the remedy of a check `--fix` can clear is dropped, since `--fix` is that
    // remedy. A check it cannot clear keeps its remedy: that is what the user still has to do.
    if (check.remedy && !(isFix && check.fixable)) {
      out(report`               💡 Remedy: ${check.remedy}\n`);
    }
    for (const hint of check.hints ?? []) {
      out(report`               ℹ️ Hint: ${hint}\n`);
    }
  }
}

/**
 * Prints one line per repair outcome, in the order the repair produced them, then the agents it
 * configured. A failure is reported on its own `✗` line and the next outcome is still printed, so
 * one agent that cannot be repaired never hides another that can. Returns 1 when any outcome is a
 * failure, else 0; the caller reports overall success.
 *
 * Paths and error text are written through `report`, which escapes them, as {@link printCheckResults}
 * writes them; the repair has already acted on the real ones.
 */
function reportRepairOutcomes(outcomes: ReadonlyArray<RepairOutcome>, ctx: CommandContext): number {
  const { out, err } = writers(ctx);
  const repaired: Array<string> = [];
  let code = 0;
  for (const outcome of outcomes) {
    switch (outcome.kind) {
      case "staged":
        out(report`  ✓ Staged agent-statusbar binary at ${outcome.path}\n`);
        break;
      case "staging-failed":
        err(report`  ✗ Staging failed: ${outcome.error}\n`);
        code = 1;
        break;
      case "configured":
        out(report`  ✓ Configured statusLine for ${outcome.agent} in ${outcome.settingsPath}\n`);
        for (const { label, path, outcome: staged } of outcome.staged ?? []) {
          out(report`  ✓ ${label}: ${path} (${staged})\n`);
        }
        repaired.push(outcome.agent);
        break;
      case "kept-foreign":
        err(
          report`  ✗ Repair kept a foreign status line for ${outcome.agent}: ${outcome.details}. ${outcome.remedy}\n`,
        );
        code = 1;
        break;
      case "failed":
        err(report`  ✗ Repair failed for ${outcome.agent}: ${outcome.error}\n`);
        code = 1;
        break;
      case "plugin-files-staged":
        out(report`  ✓ Staged ${outcome.agent} plugin files in ${outcome.path}\n`);
        break;
      case "plugin-files-failed":
        err(
          report`  ✗ Staging ${outcome.agent} plugin files in ${outcome.path} failed: ${outcome.error}\n`,
        );
        code = 1;
        break;
      case "not-repaired":
        err(
          report`  ✗ Not repaired: ${outcome.agent}, because the agent-statusbar binary could not be staged\n`,
        );
        code = 1;
        break;
    }
  }
  if (repaired.length > 0) {
    out(report`  ✓ Repaired: ${repaired.join(", ")}\n`);
  }
  return code;
}

/**
 * The `--fix` half of `execute`: sweep the cache, then repair the installation this run diagnosed
 * ({@link repairInstallation}) and print what it did. An orphaned cache entry still there after its
 * removal (reported on stderr) still lets the repair run; it, and any repair outcome that is a
 * failure, makes `--fix` exit 1. From source with nothing at the staged path, it refuses after the
 * sweep and repairs nothing, as `setup` refuses: any settings it wrote would name a missing binary.
 * Without an agent named, when agent-statusbar is set up for no agent, no check the repair reads is
 * fixable, so it repairs nothing; it says so, names `setup`, and exits with the sweep's status.
 */
async function runFix(
  checkRun: DoctorCheckRun,
  fixAgent: AgentType | undefined,
  ctx: CommandContext,
): Promise<number> {
  const { out } = writers(ctx);
  out(report`\n🔧 Auto-repair in progress...\n`);

  // Cache work first, and unconditionally: `--fix claude` still leaves a swept cache behind,
  // because the argument names which agent to reconfigure, not which faults to ignore.
  const cache = repairCache(checkRun.store, ctx);

  // From source nothing can be staged, so a repair would write settings naming a missing binary.
  if (fixRefusedFromSource(ctx.runtime)) {
    writers(ctx).err(
      report`error: doctor --fix configures the staged agent-statusbar binary, which is missing, and this is running from source; ${BUILD_FIRST}\n`,
    );
    return 1;
  }

  const outcomes = await repairInstallation(checkRun.installation, fixAgent);
  const code = Math.max(cache.code, reportRepairOutcomes(outcomes, ctx));
  if (!outcomes.some((outcome) => "agent" in outcome)) {
    if (fixAgent === undefined && checkRun.installation.setUpFor.length === 0) {
      out(
        report`  ✓ Nothing to repair: agent-statusbar is not set up for any agent. Run ${SETUP_EACH}.\n`,
      );
    } else if (outcomes.length === 0 && !cache.acted) {
      out(report`  ✓ Nothing to repair — no diagnosed agent has a fault --fix can clear.\n`);
    }
    return code;
  }
  if (code === 0) {
    out(report`  ✓ Repair completed successfully.\n`);
  }
  return code;
}

/** `setup` for each agent, as a bare `--fix` that finds agent-statusbar set up for none names it. */
const SETUP_EACH = INSTALL_AGENTS.map((agent) => `'agent-statusbar setup ${agent}'`).join(" or ");

/** What both the `--fix` refusal and the closing tip tell a from-source run to do instead. */
const BUILD_FIRST = "build it first: 'bun run build' then 'dist/agent-statusbar doctor --fix'";

/** From source with nothing at the staged path: `--fix` would configure a missing binary, so it refuses. */
function fixRefusedFromSource(runtime: PlatformRuntime): boolean {
  return runtime.compiledExecutablePath() === null && stagedBinaryMissing(runtime);
}

/**
 * The non-`--fix` closing line: a nudge toward `--fix` when at least one warning or failure is one
 * a bare `--fix` repairs, a pointer to the per-check remedies when none is, otherwise a clean bill
 * of health. A bare `--fix` never repairs an agent agent-statusbar is not set up for, so a fresh home
 * gets the pointer, each warning naming `setup <agent>`. Where `--fix` would refuse (from source,
 * nothing staged) the nudge becomes the build-first tip.
 */
function printClosingTip(
  checks: Array<DiagnosticCheck>,
  runtime: PlatformRuntime,
  out: ReportWriters["out"],
): void {
  const issues = checks.filter((c) => c.status === "warn" || c.status === "fail");
  if (issues.some((c) => c.fixable) && fixRefusedFromSource(runtime)) {
    out(report`\n💡 Tip: --fix needs the staged binary; ${BUILD_FIRST}\n`);
  } else if (issues.some((c) => c.fixable)) {
    out(
      report`\n💡 Tip: Run 'agent-statusbar doctor --fix' to automatically resolve configuration warnings.\n`,
    );
  } else if (issues.length > 0) {
    out(report`\n💡 Each warning above names its own remedy.\n`);
  } else {
    out(report`\n✨ All systems healthy and ready!\n`);
  }
}

export class DoctorCommand implements CliCommand {
  readonly description =
    "Diagnose agent-statusbar configuration, hooks, and environment; without --fix, exits 1 when a check fails";
  readonly usage = "doctor [--fix [claude|antigravity]]";

  async execute(ctx: CommandContext): Promise<number> {
    const invocation = parseInvocation(ctx.args);
    if ("error" in invocation) {
      return reportArgumentError(ctx, invocation.error, this.usage);
    }
    const { isFix, fixAgent } = invocation;

    const { out } = writers(ctx);
    out(report`🩺 agent-statusbar Diagnostic Doctor\n`);
    out(report`=================================\n\n`);

    const checkRun = await runChecks(ctx.runtime);
    printCheckResults(checkRun.checks, out, isFix, chromePainter(ctx.runtime));

    if (isFix) {
      return await runFix(checkRun, fixAgent, ctx);
    }
    printClosingTip(checkRun.checks, ctx.runtime, out);
    return checkRun.checks.some((c) => c.status === "fail") ? 1 : 0;
  }
}
