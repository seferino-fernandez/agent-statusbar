import { uninstallInstallation } from "../install/installer";
import type { StagedRemoval } from "../install/types";
import { removeDefaultCacheRoot } from "../readings/cacheRootRemoval";
import type { DefaultRootLeftReason } from "../readings/cacheRootRemoval";
import { ROOT_OVERRIDE_ENV } from "../readings/registry";
import { report, writers } from "./report";
import type { CliCommand, CommandContext } from "./types";

/** What one step of the uninstall printed, so the command can tell "not installed" from a failure. */
interface Tally {
  removed: number;
  failed: number;
}

/**
 * One `Removed:` line per path removed, a `Left in place:` line, and a stderr line per failure.
 * Each path derives from the home directory and may hold ESC or BEL; `report` escapes it as it is
 * written, and the removal has already acted on the real path.
 */
function reportRemoval(ctx: CommandContext, removal: StagedRemoval, tally: Tally): void {
  const { out, err } = writers(ctx);
  for (const removed of removal.removed) {
    out(report`Removed: ${removed}\n`);
  }
  for (const failed of removal.failed) {
    err(report`Failed to remove: ${failed}\n`);
  }
  if (removal.leftInPlace !== undefined) {
    const { path: left, reason } = removal.leftInPlace;
    out(report`Left in place: ${left} (${reason})\n`);
  }
  tally.removed += removal.removed.length;
  tally.failed += removal.failed.length;
}

/** The parenthesised reason each `Left in place:` line for the cache gives. */
const LEFT_IN_PLACE: Readonly<Record<DefaultRootLeftReason, string>> = {
  override: ROOT_OVERRIDE_ENV,
  "overlaps-override": `holds or is held by ${ROOT_OVERRIDE_ENV}`,
  "override-unplaceable": `cannot tell where ${ROOT_OVERRIDE_ENV} lies`,
  "symbolic-link": "symbolic link",
};

/**
 * Print what removing the default cache root did; {@link removeDefaultCacheRoot} decides it. Each
 * path comes from the environment and may hold ESC or BEL; `report` escapes it as it is written,
 * and the outcome keeps the real path, because the removal acted on it.
 */
function reportCacheRoot(ctx: CommandContext, tally: Tally): void {
  const { out, err } = writers(ctx);
  for (const target of removeDefaultCacheRoot(ctx.runtime)) {
    if (target.outcome === "left") {
      out(report`Left in place: ${target.path} (${LEFT_IN_PLACE[target.reason]})\n`);
    } else if (target.outcome === "removed") {
      out(report`Removed: ${target.path}\n`);
      tally.removed++;
    } else {
      err(report`Failed to remove: ${target.path} (some entries could not be removed)\n`);
      tally.failed++;
    }
  }
}

export class UninstallCommand implements CliCommand {
  readonly description =
    "Remove agent-statusbar's settings entries, staged binary, plugin files, agent-panel mod and cache; keep .bak files, other tools' status lines and your config";
  readonly usage = "uninstall";

  /**
   * Uninstall the installation ({@link uninstallInstallation}), then remove the default cache root,
   * and print what each did. A refused settings file is reported and skipped, and everything else
   * is still removed; the exit code is 1 when anything was refused or failed. The settings path
   * comes from `CLAUDE_CONFIG_DIR` or the home directory, and a refusal's error can quote the file,
   * so each is written through `report`, which escapes it one field at a time.
   */
  async execute(ctx: CommandContext): Promise<number> {
    const { out, err } = writers(ctx);
    const [argument] = ctx.args;
    if (argument !== undefined) {
      err(
        report`error: unknown uninstall argument '${argument}'; uninstall takes no arguments and removes agent-statusbar for every agent\n`,
      );
      err(report`usage: agent-statusbar ${this.usage}\n`);
      return 1;
    }

    const tally: Tally = { removed: 0, failed: 0 };
    const installation = await uninstallInstallation(ctx.runtime);
    for (const result of installation.adapters) {
      const { settingsPath } = result;
      for (const key of result.removed) {
        out(report`Removed: ${key} from ${settingsPath}\n`);
      }
      tally.removed += result.removed.length;
      for (const { key } of result.preserved) {
        out(report`Preserved: ${key} in ${settingsPath} (another tool's command)\n`);
      }
      if (result.refusal !== undefined) {
        const { error, remedy } = result.refusal;
        const where = settingsPath ? report` (${settingsPath})` : report``;
        err(report`Refused: ${error}${where}\n`);
        if (remedy !== undefined) {
          err(report`${remedy}\n`);
        }
        tally.failed++;
      }
      if (result.plugin !== undefined) {
        reportRemoval(ctx, result.plugin, tally);
      }
    }
    reportRemoval(ctx, installation.stagedBinary, tally);
    reportCacheRoot(ctx, tally);

    if (tally.failed > 0) {
      return 1;
    }
    if (tally.removed === 0) {
      out(report`agent-statusbar is not installed; nothing to remove\n`);
    }
    return 0;
  }
}
