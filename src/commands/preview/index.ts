import path from "node:path";
import { antigravityAppDataDir } from "../../providers/antigravityAppDataDir";
import { parseColor } from "../../text/color";
import { withRuntime } from "../../platform/platformRuntime";
import type { PlatformRuntime } from "../../platform/platformRuntime";
import { ProviderRegistry } from "../../providers/registry";
import type { AgentType } from "../../providers/types";
import { defaultCacheRoot } from "../../readings/cacheRootRemoval";
import { ROOT_OVERRIDE_ENV } from "../../readings/registry";
import { AGENT_LABELS, selectAgents } from "../agentSelection";
import { parseArguments, reportArgumentError } from "../args";
import type { ParsedArguments } from "../args";
import { chromePainter } from "../chrome";
import { rendered, report, writers } from "../report";
import type { CliCommand, CommandContext } from "../types";
import { antigravityPreviewPayload } from "./antigravityFixture";
import {
  claudePreviewPayload,
  PREVIEW_CLAUDE_ACCOUNT_JSON,
  PREVIEW_CLAUDE_ACCOUNT_PATH,
  PREVIEW_CLAUDE_CONFIG_DIR,
  PREVIEW_CLAUDE_TRANSCRIPT_BYTES,
  PREVIEW_CLAUDE_TRANSCRIPT_MTIME_MS,
  PREVIEW_CLAUDE_TRANSCRIPT_PATH,
} from "./claudeFixture";
import { PREVIEW_RENDER_TIME } from "./clock";

export class PreviewCommand implements CliCommand {
  readonly description = "Render your configured HUD from sample data at 60, 80 and 120 columns";
  readonly usage = "preview [--agent=claude|antigravity|both] [--width=<columns>]";

  async execute(ctx: CommandContext): Promise<number> {
    const { out, err } = writers(ctx);
    const parse = parseArguments(ctx.args, {
      command: "preview",
      valueFlags: ["--agent", "--width"],
    });
    if (!parse.ok) {
      return reportArgumentError(ctx, parse.error, this.usage);
    }

    const selection = selectAgents(parse.parsed);
    if ("error" in selection) {
      err(report`${selection.error}\n`);
      return 1;
    }
    const sizing = selectWidths(parse.parsed);
    if ("error" in sizing) {
      err(report`${sizing.error}\n`);
      return 1;
    }
    // The chrome around the rows follows the same `NO_COLOR` decision the rows themselves do.
    const paint = chromePainter(ctx.runtime);

    // A preview's whole purpose is showing the same bytes to everyone, so every wall clock a
    // widget can format (`usage`'s `reset = "clock"` countdown, the `time` widget) has to render
    // independently of the host's zone, for the same reason `PREVIEW_RENDER_TIME` pins the
    // instant rather than reading a live one. Restore `process.env.TZ` on exit so in-process
    // callers keep their original timezone.
    const previousTz = process.env.TZ;
    process.env.TZ = "UTC";
    try {
      out(report`${paint("=== agent-statusbar Preview ===", { bold: true })}\n\n`);
      for (const width of sizing.widths) {
        // Each width gets its own runtime, because the Claude payload carries no width of its own:
        // `resolveTerminalWidth` (`src/platform/terminalWidth.ts`) reads the Claude row's width from
        // the runtime's `AGENT_STATUSBAR_COLUMNS`.
        const runtime = createPreviewRuntime(ctx.runtime, width);
        const registry = new ProviderRegistry({ runtime });
        for (const agent of selection.agents) {
          const row = await registry.render(previewRequest(agent, width));
          out(
            report`${paint(`--- ${AGENT_LABELS[agent]} (${width} columns) ---`, { fg: parseColor("gray") })}\n`,
          );
          // HUD rows: the preview's rendered status line.
          out(report`${rendered(row)}\n\n`);
        }
      }
    } finally {
      if (previousTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = previousTz;
      }
    }

    return 0;
  }
}

/**
 * Reads `--width`, defaulting to the three widths 60, 80 and 120.
 *
 * The value must be a positive integer written in decimal digits. Anything else is an error that
 * renders nothing, the way an unknown `--agent=` is: `-5`, `80px`, `8.5`, `0` and `abc` are
 * refused rather than read as some other width or as every default width, so a typo never
 * previews something other than what was asked for. A digit run too long to be an exact integer
 * (past 2^53, or `Infinity`) is refused for the same reason.
 */
function selectWidths(
  args: ParsedArguments,
): { widths: ReadonlyArray<number> } | { error: string } {
  const value = args.values.get("--width");
  if (value === undefined) {
    return { widths: [60, 80, 120] };
  }

  const width = /^[0-9]+$/.test(value) ? Number(value) : Number.NaN;
  if (Number.isSafeInteger(width) && width >= 1) {
    return { widths: [width] };
  }
  return {
    error: `Invalid --width value '${value}'. Expected a positive integer of at least 1.`,
  };
}

/** A render request whose provider is always named. */
interface PreviewRequest {
  input: string;
  agent: AgentType;
}

/**
 * The payload each agent's row renders from, and the provider it is rendered as.
 *
 * The agent is forced rather than sniffed. Provider selection reads the payload's own shape
 * (`src/providers/registry.ts selectProvider`), and a preview that asked the registry to guess would be
 * previewing the sniffer instead of the row: `--agent=claude` must render the Claude row or fail,
 * never quietly fall back to Antigravity because a field was mistyped in the fixture.
 */
export function previewRequest(agent: AgentType, width: number): PreviewRequest {
  if (agent === "claude") {
    return {
      agent,
      input: claudePreviewPayload(PREVIEW_CLAUDE_TRANSCRIPT_PATH),
    };
  }
  return {
    agent,
    input: antigravityPreviewPayload(width),
  };
}

/** The host name preview answers `hostname` with, so `host_info` never names the real machine. */
const PREVIEW_HOSTNAME = "agent-statusbar-preview";

/** The one-, five- and fifteen-minute load averages preview answers, so `system_load` is fixed. */
const PREVIEW_LOAD_AVERAGE: ReadonlyArray<number> = [0.42, 0.38, 0.35];

/**
 * The Antigravity settings preview serves in place of the user's, so the Antigravity row's MCP
 * count (`resolveMcpCount` in `src/workspace/workspaceContext.ts`) is a fixed two rather than
 * whatever the real `~/.gemini/antigravity-cli/settings.json` lists.
 */
const PREVIEW_ANTIGRAVITY_SETTINGS_JSON = JSON.stringify({
  mcpServers: { "preview-docs": {}, "preview-search": {} },
});

/**
 * Read-only runtime used only by preview: authored presentation can be read, live state cannot.
 *
 * Preview exists to show what a configuration looks like, so it reads config, presets and themes
 * live, and must show nothing of the account behind them. Two rules produce that: no method may
 * write, spawn, execute or fetch, and every persistent cache is invisible, because a cache holds a
 * real email, a real repository's dirtiness, and a real custom command's output.
 *
 * Every reading lives under one `ReadingStore` root, so the hidden-path list is that root and
 * nothing to keep in step. It is asked of `defaultCacheRoot`, the store's own root resolution with
 * the override masked, which `uninstall` asks for the root it removes, rather than rebuilt from
 * the same three environment variables beside it.
 *
 * A third rule covers the Claude row: two synthetic files are served, each matched exactly, and no
 * other Claude file is. One is the session transcript; see {@link servesPreviewTranscript} for
 * what it shadows and what it refuses. The other is the sample account, because the Claude row's
 * `auth` cell is read by `getAuthInfo` from two live sources (`ANTHROPIC_API_KEY`, and the Claude
 * config file `.claude.json`, inside `CLAUDE_CONFIG_DIR` or else in the home directory), and an
 * authored layout naming `auth` would otherwise print the user's real email, plan and tier. The `env`
 * overlay withholds the key and answers `CLAUDE_CONFIG_DIR` with `PREVIEW_CLAUDE_CONFIG_DIR`, so
 * `getAuthInfo` derives `PREVIEW_CLAUDE_ACCOUNT_PATH` and nothing else; see
 * {@link servesPreviewAccount}. `getAuthInfo` itself stays preview-agnostic. `homedir` is
 * deliberately not overridden (authored config, preset and theme reads depend on it), and it need
 * not be: the overlay's directory is absolute, so the sample account resolves even when the real
 * runtime reports an empty home.
 *
 * A fourth rule covers what describes the machine or the session rather than the configuration:
 * `hostname` and `loadAverage` answer {@link PREVIEW_HOSTNAME} and {@link PREVIEW_LOAD_AVERAGE},
 * `env` withholds `AGENT_STATUSBAR_GIT_BRANCH` (`branchOf` in `src/workspace/gitInfo.ts`), so a `git`
 * cell with no repository renders empty, and `readFileSync` serves {@link PREVIEW_ANTIGRAVITY_SETTINGS_JSON} at
 * the one path `resolveMcpCount` reads, `<home>/.gemini/antigravity-cli/settings.json`, matched
 * exactly and after the hidden-path test. That path is built from the real `homedir`, so with an
 * empty home `resolveMcpCount` reads nothing and the MCP count is zero, as it is for any render.
 *
 * A fifth rule covers the row's width. Given a `width`, `env` answers `AGENT_STATUSBAR_COLUMNS` with
 * `String(width)`, second in the order of `resolveTerminalWidth` (`src/platform/terminalWidth.ts`),
 * because a Claude payload carries no width of its own and that is how `--width` reaches the Claude
 * row. An Antigravity payload's own `terminal_width` is first in that order, so it still decides
 * the Antigravity row. Without a `width`, `AGENT_STATUSBAR_COLUMNS` is forwarded like any other name.
 *
 * Exported so the hidden-path rule can be tested at its own seam.
 *
 * @internal
 */
export function createPreviewRuntime(runtime: PlatformRuntime, width?: number): PlatformRuntime {
  // The `env` overlay below withholds `AGENT_STATUSBAR_CACHE_DIR`, so a preview render always resolves
  // the default root; that is the root to hide. The override is hidden too, because the caller
  // handed us a runtime that can still see it and nothing may leak through a path we were told.
  // Roots and candidates are compared resolved against the working directory, so a trailing slash,
  // a `.` or `..` segment, or a relative spelling names the same directory as the canonical path.
  const defaultRoot = defaultCacheRoot(runtime);
  const hiddenPaths = [defaultRoot ?? "", runtime.env(ROOT_OVERRIDE_ENV) ?? ""]
    .values()
    .filter(Boolean)
    .map((root) => path.resolve(runtime.cwd(), root))
    .toArray();
  // `resolveMcpCount` (`src/workspace/workspaceContext.ts`) builds this path with `path.join` from
  // the same home, so exact equality matches it and nothing beside it.
  const appDataDir = antigravityAppDataDir(runtime);
  const antigravitySettingsPath = appDataDir ? path.join(appDataDir, "settings.json") : null;
  const hidden = (candidate: string): boolean => {
    const resolved = path.resolve(runtime.cwd(), candidate);
    return hiddenPaths.some(
      (hiddenPath) =>
        resolved === hiddenPath ||
        resolved.startsWith(`${hiddenPath}${path.sep}`) ||
        resolved.startsWith(`${hiddenPath}.`),
    );
  };

  return withRuntime(runtime, {
    readFileSync: (filePath) => {
      if (hidden(filePath)) {
        throw new Error("preview cache is hidden");
      }
      if (servesPreviewAccount(filePath)) {
        return PREVIEW_CLAUDE_ACCOUNT_JSON;
      }
      if (filePath === antigravitySettingsPath) {
        return PREVIEW_ANTIGRAVITY_SETTINGS_JSON;
      }
      return runtime.readFileSync(filePath);
    },
    statSync: (filePath) => {
      if (hidden(filePath)) {
        return null;
      }
      if (servesPreviewTranscript(filePath)) {
        return previewTranscriptStat();
      }
      return runtime.statSync(filePath);
    },
    // The overlay forwards every method it is not given, so `lstatSync` has to be gated too:
    // forwarding it would leak a hidden cache entry's size, mtime and mode to any caller that
    // reaches for it.
    lstatSync: (filePath) => (hidden(filePath) ? null : runtime.lstatSync(filePath)),
    // Gated for the same reason: a real path for a hidden entry would confirm that it exists.
    realpathSync: (filePath) => (hidden(filePath) ? null : runtime.realpathSync(filePath)),
    readdirSync: (dirPath) => (hidden(dirPath) ? [] : runtime.readdirSync(dirPath)),
    readFileRangeBytes: (filePath, start, length) => {
      if (hidden(filePath)) {
        return new Uint8Array();
      }
      if (servesPreviewTranscript(filePath)) {
        return previewTranscriptRange(start, length);
      }
      return runtime.readFileRangeBytes(filePath, start, length);
    },
    writeFileSync: () => {},
    writeFileBytesSync: () => {},
    mkdirSync: () => {},
    unlinkSync: () => {},
    rmdirSync: () => {},
    renameSync: () => {},
    spawnSelfBackground: () => false,
    execFileSync: () => null,
    env: (name) => {
      // A relocated store would otherwise route preview at a live cache that the hidden-path list
      // was built before it could see. Withholding the override sends every reading back to the
      // default root, which is hidden.
      if (name === ROOT_OVERRIDE_ENV) {
        return undefined;
      }
      // A real API key would make `getAuthInfo` print `API Key` instead of reading the account.
      if (name === "ANTHROPIC_API_KEY") {
        return undefined;
      }
      // The real config directory holds the real account; the synthetic one holds the sample.
      if (name === "CLAUDE_CONFIG_DIR") {
        return PREVIEW_CLAUDE_CONFIG_DIR;
      }
      // A session's branch override would print in a `git` cell whose payload names no repository.
      if (name === "AGENT_STATUSBAR_GIT_BRANCH") {
        return undefined;
      }
      // The width this render was asked for.
      if (name === "AGENT_STATUSBAR_COLUMNS" && width !== undefined) {
        return String(width);
      }
      return runtime.env(name);
    },
    now: () => new Date(PREVIEW_RENDER_TIME.getTime()),
    hostname: () => PREVIEW_HOSTNAME,
    loadAverage: () => [...PREVIEW_LOAD_AVERAGE],
  });
}

/**
 * Whether a path is the synthetic transcript, one of the files preview invents, and therefore
 * served instead of forwarded. The sample account is {@link servesPreviewAccount}; the Antigravity
 * settings are matched inside {@link createPreviewRuntime}, because their path depends on the home.
 *
 * The match is exact string equality against a single module constant. Not a prefix, not a
 * directory, not a pattern: a prefix rule would let `.../claude-preview-session.jsonl.bak` or any
 * sibling under an invented directory route through the synthetic branch, and a fixture that can
 * grow into a namespace is a fixture that can shadow something a user cares about. One path in,
 * one path out.
 *
 * What it shadows: `/agent-statusbar-preview/claude-preview-session.jsonl`, a path under a root-level
 * directory that no part of this project creates and no installer writes to. If a file ever did
 * exist there, preview would read the fixture rather than that file, which is the safe direction:
 * the branch only ever *withholds* real bytes, it never produces them.
 *
 * What it refuses: the check runs *after* {@link createPreviewRuntime}'s hidden-path test in every
 * method, so no synthetic entry can un-hide a cache path even if the store root were relocated on
 * top of it. And it is wired into only the two methods the transcript scanner actually calls:
 * `statSync` (`src/session/transcriptCursor.ts scanTranscript`) and `readFileRangeBytes`
 * (`src/session/transcriptCursor.ts budgetedTranscriptReader`).
 *
 * Be precise about what that second point buys, because it is narrower than "the fixture is
 * unreachable". The fixture is served only by the two methods the scanner calls. `statSync` is
 * also the runtime's one existence door, so an existence check made with this path sees a file
 * there: `findPreset` named with it finds the file and then fails to read it, a `preset.read`
 * failure rather than `preset.not_found`. That is harmless, because the path is internal and no
 * real configuration names it. Every other read door (`readFileSync`, `lstatSync`,
 * `realpathSync` and `readdirSync`) is not taught about this path and does not deny it either:
 * each forwards it to the real runtime exactly as it forwards any other non-hidden path, so it
 * answers as if nothing were there, and on a machine where a file happened to exist at it, it
 * would report and read that real file. This whole mechanism is unreachable outside
 * `createPreviewRuntime`, which nothing but preview constructs. The guarantee is "only `statSync`
 * and `readFileRangeBytes` serve the fixture", not "no other caller can see it".
 */
function servesPreviewTranscript(filePath: string): boolean {
  return filePath === PREVIEW_CLAUDE_TRANSCRIPT_PATH;
}

/**
 * Whether a path is the sample account's config file, another file preview invents.
 *
 * The same rules as {@link servesPreviewTranscript}, for the same reasons: exact string equality
 * against one module constant, never a prefix, so `.../.claude.json.bak`, a sibling or the synthetic
 * directory itself forward to the real runtime as any other path does; and the check runs *after*
 * the hidden-path test, so a store root relocated onto `/agent-statusbar-preview/claude` still denies it.
 *
 * It is wired into `readFileSync` alone, the one method `getAuthInfo` reads the config through.
 * Every other method forwards this path untouched, so it is narrower than "the path is
 * unreachable": the guarantee is that the sample is served to `getAuthInfo` and to nothing else.
 */
function servesPreviewAccount(filePath: string): boolean {
  return filePath === PREVIEW_CLAUDE_ACCOUNT_PATH;
}

/**
 * A stat for the fixture: a regular file, never a directory or a link.
 *
 * `size` is the fixture's real byte length rather than a stated number, so the scanner's own
 * clipping (`budgetedTranscriptReader` bounds every read to `size - start`) stays honest, and
 * `mtimeMs` is a fixed offset from the preview clock rather than wall time so two renders agree.
 */
function previewTranscriptStat(): ReturnType<PlatformRuntime["statSync"]> {
  return {
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
    mtimeMs: PREVIEW_CLAUDE_TRANSCRIPT_MTIME_MS,
    size: PREVIEW_CLAUDE_TRANSCRIPT_BYTES.byteLength,
  };
}

/** The requested byte window of the fixture, clipped to it, like a real range read. */
function previewTranscriptRange(start: number, length: number): Uint8Array {
  const from = Math.max(0, Math.trunc(start));
  const to = Math.min(
    PREVIEW_CLAUDE_TRANSCRIPT_BYTES.byteLength,
    from + Math.max(0, Math.trunc(length)),
  );
  return to > from ? PREVIEW_CLAUDE_TRANSCRIPT_BYTES.slice(from, to) : new Uint8Array();
}
