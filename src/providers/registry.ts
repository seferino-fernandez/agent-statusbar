import { visibleLen } from "../text/ansi";
import { paints } from "../text/color";
import { ConfigEngine } from "../config/engine";
import type { Config } from "../config/types";
import { isPlainObject } from "../platform/primitives";
import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import type { ReadingStore } from "../readings/registry";
import { memoizeReadingStore } from "../readings/store";
import { memoizeChosenRepository } from "../workspace/repository";
import type { HudSnapshot } from "./snapshot";
import { frameFor, planLines, selectLayout } from "../statusline/layout";
import { iconsEnabled } from "../themes/icons";
import {
  DEFAULT_SEPARATOR,
  serialize,
  text,
  truncateSpans,
  width as styledWidth,
} from "../text/styled";
import type { StyledText } from "../text/styled";
import { CLAUDE_COLUMNS_INSET, resolveRenderWidth } from "../platform/terminalWidth";
import { createWidgetRenderContext } from "../widgets/context";
import {
  CORE_WIDGETS,
  allWidgetsInCatalog,
  buildHudVocabulary,
  layoutDataNeedsFor,
} from "../widgets/catalog/core";
import type { WidgetCatalog, WidgetDataNeed, WidgetReadings } from "../widgets/define";
import type { WorkspaceContextEngine } from "../workspace/workspaceContext";
import type { ProviderAdapter } from "./adapter";
import { antigravityProvider } from "./antigravity";
import { claudeProvider } from "./claude";
import { COLLECTORS, deferredNeeds } from "./collectors";
import type { CollectorContext, CollectorTable } from "./collectors";
import { PROVIDER_DEFAULT_PRESETS } from "./defaults";
import type { AgentType, ProviderRegistryDependencies, ProviderRenderRequest } from "./types";

const FALLBACK = "agent-statusbar";
const providers = Object.freeze([antigravityProvider, claudeProvider] as const);
const providersById: Readonly<Record<AgentType, ProviderAdapter>> = Object.freeze({
  antigravity: antigravityProvider,
  claude: claudeProvider,
});

/**
 * Picks the provider that matches an incoming status-line payload and renders it.
 *
 * @remarks
 * Construction is cheap and touches nothing outside the process: it stores its dependencies and
 * loads non-default widgets and individual collector modules lazily on demand. The workspace engine
 * is held per instance once loaded, so reusing one registry across renders keeps whatever it has
 * cached; a fresh instance starts cold.
 *
 * Rendering is fail-soft by design. An unparseable payload, or one no provider claims, returns the
 * plain fallback string rather than raising, because the caller is a status line that must print
 * something.
 */
export class ProviderRegistry {
  private readonly runtime: PlatformRuntime;
  private workspaceEngineInstance: WorkspaceContextEngine | undefined;
  private readonly injectedCatalog: WidgetCatalog | undefined;
  private readonly collectors: CollectorTable;
  private readonly deferred: ReadonlySet<WidgetDataNeed>;

  constructor(dependencies: ProviderRegistryDependencies = {}) {
    this.runtime = dependencies.runtime ?? getDefaultPlatformRuntime();
    this.injectedCatalog = dependencies.catalog;
    this.collectors = dependencies.collectors ?? COLLECTORS;
    this.deferred = deferredNeeds(this.collectors);
  }

  private async ensureWorkspaceEngine(): Promise<WorkspaceContextEngine> {
    if (this.workspaceEngineInstance === undefined) {
      const { WorkspaceContextEngine } = await import("../workspace/workspaceContext");
      this.workspaceEngineInstance = new WorkspaceContextEngine(this.runtime);
    }
    return this.workspaceEngineInstance;
  }

  async render(request: ProviderRenderRequest): Promise<string> {
    try {
      const payload =
        request.parsedInput !== undefined
          ? isPlainObject(request.parsedInput)
            ? request.parsedInput
            : null
          : parseWireObject(request.input);
      if (!payload) {
        return FALLBACK;
      }

      const selection = selectProvider(payload, request.agent);
      if (selection.kind !== "selected") {
        return FALLBACK;
      }
      const provider = selection.provider;

      const resolution = await new ConfigEngine(this.runtime, PROVIDER_DEFAULT_PRESETS).resolve(
        provider.metadata.id,
        request.configSource,
      );
      const config = resolution.config;
      const now = this.runtime.now();
      const snapshot = provider.createSnapshot(payload, now);
      if (!snapshot) {
        return FALLBACK;
      }

      const width = resolveRenderWidth(
        snapshot.terminalWidth,
        this.runtime,
        provider.metadata.id === "claude" ? CLAUDE_COLUMNS_INSET : 0,
      );
      const lines = selectLayout(
        config.lines ?? [],
        config.layout?.breakpoints,
        width.terminal,
        (breakpoint) => breakpoint.lines,
      );
      const catalog =
        this.injectedCatalog ??
        (allWidgetsInCatalog(lines, CORE_WIDGETS)
          ? CORE_WIDGETS
          : (await import("../widgets/catalog")).WIDGETS);
      const initialNeeds = layoutDataNeedsFor(lines, snapshot, catalog);
      for (const need of this.deferred) {
        initialNeeds.delete(need);
      }
      // One repository per render, chosen on first need from the payload's candidates and shared
      // by both collector passes, so the branch, the status and the hooks read the same one.
      const repository = memoizeChosenRepository(snapshot, this.runtime);
      // One store per render, on the render clock, built only if some reading asks for it. The
      // same accessor goes into both collector contexts and the widget context.
      const readingStore = memoizeReadingStore(this.runtime, now);
      const collectorContext = this.createCollectorContext(
        provider.metadata.id,
        snapshot,
        now,
        repository,
        readingStore,
      );
      const readings = await this.collect(collectorContext, initialNeeds);
      return await this.composeStatusline(
        collectorContext,
        config,
        catalog,
        lines,
        width.drawable,
        readings,
        resolution.usedFallback,
      );
    } catch {
      return FALLBACK;
    }
  }

  private createCollectorContext(
    provider: AgentType,
    snapshot: HudSnapshot,
    now: Date,
    repository: CollectorContext["repository"],
    readingStore: () => ReadingStore,
  ): CollectorContext {
    return {
      provider,
      snapshot,
      cwd: workingDirectory(snapshot),
      now,
      runtime: this.runtime,
      repository,
      readingStore,
      workspaceEngine: () => this.ensureWorkspaceEngine(),
    };
  }

  /**
   * Takes each requested reading exactly once through {@link COLLECTORS} (or the injected table).
   *
   * Each default collector dynamically imports only the module backing its own reading, so unused
   * transcript scanners, workspace inspection, and auth readers stay off the render chunk while
   * keeping `COLLECTORS` the single exhaustive table over `WidgetDataNeed`.
   */
  private async collect(
    context: CollectorContext,
    needs: ReadonlySet<WidgetDataNeed>,
    into: WidgetReadings = {},
  ): Promise<WidgetReadings> {
    for (const need of needs) {
      const collector = this.collectors[need];
      if (!collector.available(context)) {
        continue;
      }
      try {
        (into as Record<string, unknown>)[need] = await collector.collect(context);
      } catch {
        (into as Record<string, unknown>)[need] = collector.onFailure;
      }
    }
    return into;
  }

  private async composeStatusline(
    collectorContext: CollectorContext,
    config: Config,
    catalog: WidgetCatalog,
    lines: Config["lines"],
    width: number,
    readings: WidgetReadings,
    usedFallback: boolean,
  ): Promise<string> {
    let context = createWidgetRenderContext({
      snapshot: collectorContext.snapshot,
      config,
      readings,
      now: collectorContext.now,
      runtime: this.runtime,
      cwd: collectorContext.cwd,
      readingStore: collectorContext.readingStore,
    });

    const separator = config.separator ?? DEFAULT_SEPARATOR;
    let bodyWidth = width;
    let marker: StyledText = [];
    if (usedFallback) {
      // The authored config was rejected and defaults were substituted. Say so on the line itself:
      // reporting this through a widget would be circular, since the layout that would carry it is
      // the very thing that was discarded, and stderr is not a surface either agent shows the user.
      // The marker is drawn on the first row only, so only the first configured line is fitted to
      // the width it leaves; every later line keeps the full drawable width. Breakpoints were
      // already selected against the full terminal width, and no widget reads a width, so the
      // marker cannot change what any widget draws.
      marker = configFallbackMarker(config);
      const reserved = styledWidth(marker) + visibleLen(separator);
      bodyWidth = width - reserved;
      if (bodyWidth <= 0) {
        return serialize(truncateSpans(marker, width), config.color);
      }
      context = {
        ...context,
        config: {
          ...config,
          layout: { ...config.layout, drop_marker_only_rows: "never" },
        },
      };
    }

    const vocabulary = buildHudVocabulary(catalog, this.deferred);
    const planAt = (planned: Config["lines"], frameWidth: number) =>
      planLines(planned, context, frameFor(context.config, frameWidth, { separator }), vocabulary);
    const plans = usedFallback
      ? [planAt(lines.slice(0, 1), bodyWidth), planAt(lines.slice(1), width)]
      : [planAt(lines, width)];
    const needs = new Set(plans.flatMap((plan) => [...plan.needs]));
    if (needs.size > 0) {
      // The deferred readings are taken only now, once conservative planning has said
      // which of them a surviving widget will actually read.
      await this.collect(collectorContext, needs, readings);
      context = { ...context, readings: { ...readings } };
    }
    const [first = "", ...rest] = plans.map((plan) => plan.finish(context));
    if (!usedFallback) {
      return first;
    }

    const rows = first === "" ? [""] : first.split("\n");
    rows[0] = `${serialize(marker, config.color)}${separator}${rows[0]}`;
    for (const body of rest) {
      if (body !== "") {
        rows.push(body);
      }
    }
    return rows.join("\n");
  }
}

/**
 * The render's working directory: the payload's current directory, else its `cwd`, as given.
 *
 * It is what the `cwd` widget shows and where a command widget runs. It is not where the render's
 * repository comes from: that is `chooseRepository`'s, which also tries the project directory.
 */
function workingDirectory(snapshot: HudSnapshot): string {
  return snapshot.workspace?.currentDir || snapshot.cwd || "";
}

/**
 * Compact, always-visible notice that the authored config failed to load. `legend`
 * prints the same marker when the configuration it would draw with was rejected.
 */
export function configFallbackMarker(config: Config): StyledText {
  const label = iconsEnabled(config.theme) ? "⚠ config ignored" : "[config ignored]";
  const warning = config.palette?.warning;
  return [text(label, paints(warning) ? { fg: warning } : undefined)];
}

function parseWireObject(input: string): Readonly<Record<string, unknown>> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return null;
  }
  return isPlainObject(parsed) ? parsed : null;
}

type ProviderSelection =
  | { readonly kind: "selected"; readonly provider: ProviderAdapter }
  | { readonly kind: "no-match" }
  | { readonly kind: "ambiguous" };

function selectProvider(
  payload: Readonly<Record<string, unknown>>,
  forced?: AgentType,
): ProviderSelection {
  if (forced !== undefined) {
    const provider = providersById[forced];
    return provider ? { kind: "selected", provider } : { kind: "no-match" };
  }
  const byType = tally(providers.filter((provider) => provider.metadata.matches(payload)));
  // The presence pass is a fallback, not a supplement. It runs only when the type pass claimed the
  // payload for nobody: an ambiguity found on types is a real ambiguity and must be reported, and a
  // clean single match must not be diluted by a looser second opinion. Skipping it also keeps the
  // common render down to one pass over the registry.
  if (byType.kind !== "no-match") {
    return byType;
  }
  return tally(providers.filter((provider) => provider.metadata.matchesByPresence(payload)));
}

function tally(matches: ReadonlyArray<ProviderAdapter>): ProviderSelection {
  const provider = matches[0];
  if (provider === undefined) {
    return { kind: "no-match" };
  }
  if (matches.length > 1) {
    return { kind: "ambiguous" };
  }
  return { kind: "selected", provider };
}
