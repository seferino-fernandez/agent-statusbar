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
import type { ChosenRepository } from "../workspace/repository";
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
import { resolveTerminalWidth } from "../platform/terminalWidth";
import { createWidgetRenderContext } from "../widgets/context";
import { WIDGETS, hudWidgets, layoutDataNeeds } from "../widgets/catalog";
import type { WidgetCatalog, WidgetDataNeed, WidgetReadings } from "../widgets/define";
import { WorkspaceContextEngine } from "../workspace/workspaceContext";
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
 * builds the workspace engine it will reuse. That engine is held per instance, so reusing one
 * registry across renders keeps whatever it has cached; a fresh instance starts cold.
 *
 * Rendering is fail-soft by design. An unparseable payload, or one no provider claims, returns the
 * plain fallback string rather than raising, because the caller is a status line that must print
 * something.
 */
export class ProviderRegistry {
  private readonly runtime: PlatformRuntime;
  private readonly workspaceEngine: WorkspaceContextEngine;
  private readonly catalog: WidgetCatalog;
  private readonly collectors: CollectorTable;
  private readonly deferred: ReadonlySet<WidgetDataNeed>;

  constructor(dependencies: ProviderRegistryDependencies = {}) {
    this.runtime = dependencies.runtime ?? getDefaultPlatformRuntime();
    this.workspaceEngine = new WorkspaceContextEngine(this.runtime);
    this.catalog = dependencies.catalog ?? WIDGETS;
    this.collectors = dependencies.collectors ?? COLLECTORS;
    this.deferred = deferredNeeds(this.collectors);
  }

  async render(request: ProviderRenderRequest): Promise<string> {
    try {
      const payload = parseWireObject(request.input);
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

      const width = resolveTerminalWidth(snapshot.terminalWidth, this.runtime);
      const lines = selectLayout(
        config.lines ?? [],
        config.layout?.breakpoints,
        width,
        (breakpoint) => breakpoint.lines,
      );
      const initialNeeds = layoutDataNeeds(lines, snapshot, this.catalog);
      for (const need of this.deferred) {
        initialNeeds.delete(need);
      }
      // One repository per render, chosen on first need from the payload's candidates and shared
      // by both collector passes, so the branch, the status and the hooks read the same one.
      const repository = memoizeChosenRepository(snapshot, this.runtime);
      // One store per render, on the render clock, built only if some reading asks for it. The
      // same accessor goes into both collector contexts and the widget context.
      const readingStore = memoizeReadingStore(this.runtime, now);
      const readings = this.collect(
        this.collectorContext(provider, snapshot, now, repository, readingStore),
        initialNeeds,
      );
      return this.composeStatusline(
        provider,
        snapshot,
        config,
        lines,
        width,
        now,
        readings,
        resolution.usedFallback,
        repository,
        readingStore,
      );
    } catch {
      return FALLBACK;
    }
  }

  private collectorContext(
    provider: ProviderAdapter,
    snapshot: HudSnapshot,
    now: Date,
    repository: () => ChosenRepository | null,
    readingStore: () => ReadingStore,
  ): CollectorContext {
    return {
      provider: provider.metadata.id,
      snapshot,
      cwd: workingDirectory(snapshot),
      now,
      runtime: this.runtime,
      repository,
      readingStore,
      workspaceEngine: this.workspaceEngine,
    };
  }

  /**
   * Takes each requested reading exactly once.
   *
   * The registry does not know what any of them are. It asks the table whether a collector can
   * run here, runs it fail-soft, and writes the answer under the need's own name, so a reading
   * added to `COLLECTORS` needs no edit in this file, and no reading can be taken twice because
   * the set it iterates has each name once.
   * Within one `collect` call, execution follows the order in which needs first appear across layout
   * rows; `render` takes the deferred needs out before the first `collect` call, and any retained by
   * planning run in the second call after every eager collector, regardless of where their widgets
   * sit in the layout. The order in `COLLECTORS` and `WIDGET_DATA_NEEDS` carries no execution
   * guarantee, so each collector must be independent of every other collector and must never read a
   * reading another produced.
   */
  private collect(
    context: CollectorContext,
    needs: ReadonlySet<WidgetDataNeed>,
    into: WidgetReadings = {},
  ): WidgetReadings {
    for (const need of needs) {
      const collector = this.collectors[need];
      if (!collector.available(context)) {
        continue;
      }
      // Fail-soft: a reading that throws becomes the collector's stated fallback, and
      // the line still prints.
      try {
        Object.assign(into, { [need]: collector.collect(context) });
      } catch {
        Object.assign(into, { [need]: collector.onFailure });
      }
    }
    return into;
  }

  private composeStatusline(
    provider: ProviderAdapter,
    snapshot: HudSnapshot,
    config: Config,
    lines: Config["lines"],
    width: number,
    now: Date,
    readings: WidgetReadings,
    usedFallback = false,
    repository: () => ChosenRepository | null,
    readingStore: () => ReadingStore,
  ): string {
    const cwd = workingDirectory(snapshot);

    let context = createWidgetRenderContext({
      snapshot,
      config,
      readings,
      now,
      runtime: this.runtime,
      cwd,
      readingStore,
    });

    const separator = config.separator ?? DEFAULT_SEPARATOR;
    let bodyWidth = width;
    let marker: StyledText = [];
    if (usedFallback) {
      // The authored config was rejected and defaults were substituted. Say so on the line itself:
      // reporting this through a widget would be circular, since the layout that would carry it is
      // the very thing that was discarded, and stderr is not a surface either agent shows the user.
      // The marker is drawn on the first row only, so only the first configured line is fitted to
      // the width it leaves; every later line keeps the full terminal width. Breakpoints were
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

    const vocabulary = hudWidgets(this.catalog, this.deferred);
    const planAt = (planned: Config["lines"], frameWidth: number) =>
      planLines(planned, context, frameFor(context.config, frameWidth, { separator }), vocabulary);
    const plans = usedFallback
      ? [planAt(lines.slice(0, 1), bodyWidth), planAt(lines.slice(1), width)]
      : [planAt(lines, width)];
    const needs = new Set(plans.flatMap((plan) => [...plan.needs]));
    if (needs.size > 0) {
      // The deferred readings are taken only now, once conservative planning has said
      // which of them a surviving widget will actually read.
      this.collect(
        this.collectorContext(provider, snapshot, now, repository, readingStore),
        needs,
        readings,
      );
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
