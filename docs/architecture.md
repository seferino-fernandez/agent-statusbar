# Architecture & Domain Model

This document defines the domain vocabulary and module boundaries used across `agent-statusbar`'s code, tests, and documentation.

## System Overview

`agent-statusbar` is a standalone compiled Bun/TypeScript CLI with two rendering lifecycles:

1. **SessionStatusLine** (`agent-statusbar statusline [claude|antigravity]`) — normalizes a provider's JSON payload (a provider is the code's name for an agent, Claude Code or Antigravity CLI) into an immutable `HudSnapshot`, resolves configuration through `ConfigEngine` and ConfigCascade, collects only the readings the active layout needs, composes multi-row `StyledText` via `LayoutEngine`, and prints one ANSI frame.
2. **AgentPanel** (`agent-statusbar agent-panel claude`) — receives a batch of live Claude subagent tasks from the `AgentPanelMod` (a **mod** is a Claude Code plugin whose code registers hooks, which Claude Code runs when its events happen; this one registers a `ui.render` hook for the `AgentRow` component in `plugins/claude/hooks/register.ts`, and that hook supplies the body of the agent-panel rows), composes each task row through the same `LayoutEngine` over TaskWidgetVocabulary, and emits one NDJSON object per valid task (`renderAgentPanelRows` in `src/statusline/agentPanel.ts`).

Both lifecycles share one compositor, one text/colour pipeline, and one `PlatformRuntime` abstraction so tests run deterministically in memory.

---

## Runtime & Persistence

### PlatformRuntime

`src/platform/platformRuntime.ts` encapsulates all low-level I/O and ambient process state behind one interface: filesystem operations, subprocess execution, bounded stdin reading (`src/platform/boundedStdin.ts`), wall clock, home directory, hostname, load averages, environment reads, argv, cwd, terminal columns, `platform()`, and `compiledExecutablePath()` (non-null only in a compiled binary). Fail-soft filesystem queries live in `src/platform/fsHelpers.ts` and shared leaf helpers in `src/platform/primitives.ts`.

`RUNTIME_METHODS` enumerates every method with a compile-time exhaustiveness proof. `BunRuntimeAdapter` is the production implementation; `MockPlatformRuntime` (`src/platform/mockPlatformRuntime.ts`) seals filesystem and process context for tests and for the docs generator; `withRuntime(base, overrides)` overlays selected methods at call time.

### ReadingStore

`src/readings/store.ts` owns all persistent cross-process readings: the cache root, on-disk envelope format, freshness and hard-invalidity rules, permissions, and refresh orchestration. Declarations and interfaces live in `src/readings/registry.ts`; cache-root inspection and dormant-entry sweeping live in `src/readings/audit.ts`.

- **Cache root:** `AGENT_STATUSBAR_CACHE_DIR`, else `$XDG_CACHE_HOME/agent-statusbar` (when absolute), else `~/.cache/agent-statusbar`, else inert (`readingStoreRoot` in `src/readings/registry.ts`).
- **Permissions & atomicity:** directories the store creates are `0o700` and files are `0o600`. A fenced result (`publishResult` in `DiskReadingStore`) and a cursor value (`publishCursor` in `DiskCursorReading`), both in `src/readings/store.ts`, are written to an exclusively created temporary file beside the target and renamed into place. A claim's `.owner` and `.claim` files are created in place, exclusively and with no rename, by `acquireClaim` (`src/readings/claims.ts`), and the `.swept` marker is written in place, without the exclusive flag, by `sweepReadingDirectory` (`src/readings/audit.ts`).
- **Per-render lifecycle:** `ProviderRegistry` creates one lazily memoized store per render anchored to the render clock (`memoizeReadingStore`).
- **Retention & sweeping:** `sweep(name, { force? })` removes published containers and cursor entries older than 7 days (`RETENTION_MS`) and unsettled containers or temp files older than 1 hour (`UNSETTLED_MS`), never evicting a live owner claim and never following symlinks (`lstat` first). Sweeps run only in detached refresh children (throttled hourly via `.swept`) or `doctor --fix`. A render that publishes inline starts that child itself when the hourly sweep is due, so a cache whose Git status never needs one is still swept. Cache-root orphan and uninstall removal lives beside the store in `src/readings/cacheRootRemoval.ts`.

### Reading

A persistent fact declared once in `READINGS` (`src/readings/registry.ts`) with its `name`, kind, and `ownerTtlMs`. Each `ReadingDefinition` attaches a `version`, `key`, `decode`, and optionally `freshness` and `collect`:

- **Cursor reading:** published directly by its scanner via `read` / `publish` (transcript scan state).
- **Fenced reading:** collected by the store and asked for via `current(input)`, which returns a fresh value as it is. When the value is not fresh, a definition with an `inline` form is collected in the render, under a time limit of its own (Git status). Otherwise, or when that attempt fails or runs out of time, `current` returns bounded-stale data immediately and spawns a detached refresh under a generation claim (`command`/`script` widget output, and Git status in a slow repository). The inline attempt is skipped while the current claim is unreleased, because a refresh is running or the last one failed, and when the entry's last collection took longer than the definition's `attemptWithinMs`. It holds no claim while it collects, because a render the host kills could not release one.

On-disk envelopes carry `{ v, at, fp?, ms?, value }`, where `ms` is how long a fenced value took to collect; it is read whatever the entry's age. Entries fail validation on version mismatch, non-integer timestamps, age past `staleMs`, timestamps more than 5 s ahead of the store clock (`MAX_FUTURE_AT_MS` in `src/readings/claims.ts`), or a `null` decode.

### RefreshClaim

`src/readings/claims.ts` implements the best-effort cross-process refresh throttle for fenced readings. A claim pairs `<n>.claim` with an immutable `<n>.<uuid>.owner`, both created exclusively; publication re-checks claim ownership before renaming. Readers take the highest published generation.

Detached refreshes invoke `__refresh <name> --input <json> --generation <n> --owner <uuid>` (`src/commands/refresh.ts`), whose lazy reading table, `RUNNERS`, holds one dynamic import per declared fenced reading and is typed over `FencedReadingName`, so it is total over them. The table itself stays off the `statusline` command's render graph: `createDefaultDispatcher` (`src/commands/index.ts`) reaches `refresh.ts` only through the dynamic import it registers for `__refresh`. A refresh is launched only by a process that is this program, meaning the compiled executable or Bun running `src/main.ts`: `BunRuntimeAdapter.spawnSelfBackground` declines everywhere else, so a script or test that imports the render path never relaunches itself: it serves what the cache holds, plus any Git status it collects inline.

---

## Providers & Rendering

### ProviderRegistry

`src/providers/registry.ts` is the single rendering lifecycle for `statusline`. `render(request)` parses raw JSON once, selects one of the two closed built-in providers, resolves `ConfigEngine` once, captures one render clock, normalizes an immutable `HudSnapshot`, derives collector needs from the resolved layout, and collects each need at most once.

Non-Git-status readings render first; `gitStatus` is collected only if conservative layout planning retains a Git-status need. `render()` never rejects and returns exactly `"agent-statusbar"` (no newline) on invalid input or catastrophic error; CLI commands own the trailing newline.

### ProviderAdapter & HudSnapshot

- **ProviderAdapter:** internal descriptor for Antigravity (`src/providers/antigravity.ts`) and Claude Code (`src/providers/claude.ts`) owning detection and `createSnapshot(payload, now)` to convert provider wire objects into a `HudSnapshot`. Relative timestamps (such as Antigravity's `reset_in_seconds`) are anchored to `now`.
- **HudSnapshot** (`src/providers/snapshot.ts`): immutable, provider-neutral camelCase render model. Carries normalized payload facts (`modelQualifier`, `usage`, `account`, etc.) without configuration or collected readings.
- **UsageWindow** (`src/providers/snapshot.ts`): `{ label, usedPercent, resetsAt? }`, framed as percentage _used_ across both providers (`5h`/`7d`/`$` on Claude; `5h`/`wk` on Antigravity).
  - _Avoid_: quota (the Antigravity-only word), rate limit (the Claude-only word).

### SessionStatusLine, AgentPanel & AgentPanelMod

- **SessionStatusLine:** main multi-row HUD (`agent-statusbar statusline [claude|antigravity]`).
- **AgentPanel** (`src/statusline/agentPanel.ts`): Claude-only batch protocol (`agent-statusbar agent-panel claude`) that validates bounded `SubagentTask` inputs, composes each row through `LayoutEngine` over TaskWidgetVocabulary, and prints one NDJSON `{ id, content }` object per task (`renderAgentPanelRows`). Fail-open per task: a malformed task (`parsePayload`) or a row that throws or renders empty (`renderAgentPanelRows`) emits nothing so Claude retains its native row.
- **SubagentTask** (`src/widgets/taskWidgets.ts`): one sanitized task AgentPanel renders a row for: an `id`, and optionally its name, agent type, type, status, description, label, start time, model, effort, context-window size, token count and cwd. Claude's `tokenSamples` is not read.
- **AgentPanelMod** (`plugins/claude/`): Claude Code mod staged by `setup claude` into `<claude-config-dir>/skills/agent-statusbar/` as `agent-statusbar@skills-dir`. Its `AgentRow` hook answers synchronously from a cache (`next(e)` on miss), coalesces prop changes into a single `agent-statusbar agent-panel claude` batch run, polls every 5 s while any agent is running, and backs off on failures.

### LayoutEngine & Vocabularies

- **LayoutEngine** (`src/statusline/layout.ts`): shared compositor for both lifecycles. Handles breakpoint selection, per-line deferral, priority-based degradation (lowest priority dropped first), flex-spacer distribution, Powerline cap joins through the `PowerlineStyler` that `resolvePowerline` (`src/statusline/powerline.ts`) returns, overflow truncation or omission, drop markers, and final ANSI serialization.
- **Widget** (`src/widgets/catalog/`): one HUD component, such as `model`, `cwd`, `git`, `context`, `usage` or `spacer`. A layout names it by its type string (`"model"`) or by a `WidgetDescriptor`.
- **WidgetDescriptor** (`src/config/types.ts`): one placement of a widget in a layout: its `type` and that placement's options and styling (`fg`, `bg`, `bold`, `priority`, …). `normalizeWidget` (`src/config/widgetGrammar.ts`) turns a bare type string into one.
- **LineLayout:** one line, which is what the user writes: an ordered list of widget descriptors, one entry of `layout.lines`, of a breakpoint's `lines`, or the `agent_panel` `line`. A row is what is drawn: one line of terminal output. A line draws no row when nothing on it renders, because the `finish` that `planLines` returns keeps no empty line, or when degradation dropped every widget on it and `drop_marker_only_rows` is not `never` (`finishDegraded`); one row ordinarily (`fitLine`); and one row per entry when its one widget that is not a spacer (`expandable`) returns newline-separated text, as `agents` does unless `style = "inline"` (`fitLine`). Non-deferred lifecycles (such as `AgentPanel`) compose single rows directly through `renderLine`, sharing `expandable`, `buildTextCell`, and `fitLine` with `planLines`. All five functions are in `src/statusline/layout.ts`.
  - _Avoid_: line array.
- **LayoutBreakpoint:** a positive `min_width` paired with a complete replacement for what it overrides: its `lines` replace `layout.lines`, and an `agent_panel` breakpoint's `line` replaces the `agent_panel` `line`. The greatest `min_width` at or below the width wins (`selectLayout` in `src/statusline/layout.ts`). Content length never switches breakpoints.
  - _Avoid_: fit-based reflow, partial line patch.
- **Vocabulary** (`src/statusline/layout.ts`): the narrow interface (`priority`, `render`, optional `defer`) connecting a widget table to `LayoutEngine`. `buildVocabulary` (`src/widgets/vocabulary.ts`) builds both lifecycles' vocabularies from their tables.
- **WidgetEngine & WidgetCatalog** (`src/widgets/`): each HUD widget is a single file under `src/widgets/catalog/` calling `defineWidget` with its `type`, `render`, `needs`, `priority`, `options`, theme `slots`, `icons`, and optional `check`. `assembleCatalog` (`src/widgets/catalog/core.ts`, re-exported from `src/widgets/catalog/index.ts`) validates uniqueness and slot/need invariants at load time. `CORE_WIDGETS` (`src/widgets/catalog/core.ts`) assembles the default-preset widget subset for the hot `statusline` render path; `ProviderRegistry` dynamically imports the full `WIDGETS` catalog (`src/widgets/catalog/index.ts`) only when a layout names a widget outside `CORE_WIDGETS`.
- **TaskWidgetVocabulary** (`src/widgets/taskWidgets.ts`): the closed eleven-widget set (`status`, `identity`, `description`, `model`, `effort`, `context`, `tokens`, `elapsed`, `cwd`, `separator`, `spacer`) allowed on Claude's agent panel, with `Need = never` so subprocess and filesystem collection are compile-time impossible.
- **Collector** (`src/providers/collectors.ts`): total table (`COLLECTORS`) over `WidgetDataNeed`, each declaring `available()`, `deferred`, and an async `collect()` that dynamically imports only its own backing module on demand. Only `gitStatus` defers.
- **CommandWidgetRunner** (`src/widgets/commandRunner.ts`): backs `command` and `script` widgets as fenced readings, sanitizing output and enforcing the shared 4 s inline budget (`RENDER_INLINE_BUDGET_MS`) when `timeout_ms` opts into blocking execution.
- **TextWidget & TemplateField** (`src/widgets/catalog/text.ts`, `src/widgets/templateFields.ts`): templated text over a closed field and formatter vocabulary with zero subprocesses; fields declare their exact data needs and spell values with the functions the widgets use, such as `shortModelName`, `usd` and `formatPlanTier` in `src/text/format.ts`.
  - _Avoid_ (TextWidget): custom_command, template widget, format string.
  - _Avoid_ (TemplateField): snapshot path, wire field.

---

## Configuration & Themes

### ConfigEngine & ConfigCascade

- **ConfigEngine** (`src/config/engine.ts`): discovers and reads the single TOML config file once. Missing, empty, or whitespace-only configs return the configuration the agent's default built-in preset (`PROVIDER_DEFAULT_PRESETS` in `src/providers/defaults.ts`) resolves to, deeply frozen, memoized and not re-validated, from `resolveTrustedProviderDefault` (`src/config/cascade.ts`), without loading the authored validator; any other content lazily loads `src/config/authoredEngine.ts` for strict validation and atomic fallback.
- **ConfigCascade** (`src/config/cascade.ts`): folds an ordered list of `ConfigScope` values over `defaultConfig()` + `NO_COLOR`, merges `[theme]` overrides key by key (`src/config/themeOverrides.ts`), resolves the theme once per resolution using a caller-owned `ThemeResolutionCache`, and freezes the result.
- **ConfigScope** (`src/config/types.ts`): one validated scope (`color`, `separator`, `theme`, `powerline`, `layout` carrying LayoutIntent, `widgets` carrying WidgetDefaults, and `agent_panel`).
  - _Avoid_: ConfigLayer, ResolvedScope, PresetScope.
- **LayoutIntent:** mutually exclusive choice per scope between a live named `Preset` (`layout.preset`) or hand-written `layout.lines` + optional `layout.breakpoints`.
  - _Avoid_: layout provenance, default-lines fingerprint.
- **WidgetDefaults:** per-type defaults under `[widgets.<type>]` that apply above the keys a preset's lines or the default lines set and below hand-written descriptors, without affecting widget presence (`applyWidgetDefaults` in `src/config/cascade.ts`).
  - _Avoid_: widget overrides, hide list, line patch.
- **Preset & PresetEngine** (`src/presets/`): live named configuration fragments (built-in tables or custom `.toml` files) applied at the bottom of the scope that selects them. Custom presets validate through the same document grammar as `config.toml`, disallowing nested `layout.preset`.
  - _Avoid_ (Preset): LineLayout snapshot, template copy, preset bundle.
- **ConfigStore** (`src/config/store.ts`): owns dotted-path reads and `config init` scaffold writes (refusing symlinks and validating through `ConfigEngine` before writing).

### AuthoredPresentation Grammar

Split into cohesive modules under `src/config/`:

- `presentationPrimitives.ts` — diagnostic codes, finding constructors, `KeyTable` (shared with `themeGrammar.ts`), the widget grammar's key-spec types (`KeySpec`, `DescriptorKeySpec`), and safe table copying.
- `themeGrammar.ts` — `[theme]`, `[powerline]`, and standalone theme-file validation (`validateThemeFile`), independent of `cascade.ts` and `themes/index.ts`.
- `widgetOptions.ts` — shared descriptor key tables (`DESCRIPTOR_KEYS`, `TASK_DESCRIPTOR_KEYS`), and per-widget option checks (`validateWidgetOptions`).
- `widgetGrammar.ts` — descriptor, line (`resolveLayoutRows`), breakpoint, and `agent_panel` (`resolveAgentPanel`) validation for the HUD and the agent panel, driven directly from `WIDGETS[type].options`.
- `widgetDefaults.ts` — `[widgets.<type>]` defaults table validation (`resolveWidgetDefaults`) and the verdict on what a table did to each grid descriptor it merged with (`judgeWidgetDefaults`).
- `documentGrammar.ts` — root and agent scope walking (`validateConfigDocument`), shared by `config.toml` and custom presets via `DocumentRules`.

### ThemeEngine, ThemePalette, ThemeSlot & ThemeAuto

`src/themes/` resolves built-in and custom TOML themes, synthesizes widget `ThemeSlot` colors (`src/themes/slots.ts`, `src/themes/synthesis.ts`) from the nine semantic **ThemePalette** tokens (`accent`, `muted`, `detail`, `success`, `warning`, `danger`, `info`, `surface`, `text`), and resolves named icon packs (`src/themes/icons.ts`).

- _Avoid_ (ThemePalette): a separate palette table in the configuration document or a theme file (the tokens sit in `[theme]` or at a theme file's root); `name` as a display label (it selects the theme); `icons` as a glyph table (it names an icon pack; glyphs go under `glyphs`).
- _Avoid_ (ThemeSlot): a slot name at the top of `[theme]` (slot overrides go under `[theme.slots]`; there `muted` and `detail` are palette tokens, and every other slot name is `presentation.theme.key.unknown`).
- **ThemeAuto:** selects `agent-statusbar` when `COLORTERM` is `truecolor` or `24bit`, and `classic` otherwise (`detectThemeSelection`).
- **Lazy loading:** built-in themes and icon packs synthesize lazily on first access (`src/themes/data.ts`), and `themeLoader` (`src/themes/index.ts`) requires `src/themes/loader.ts` only once a name is neither `auto` nor built in, so cold-start `statusline` renders with a built-in theme perform no theme-file I/O.

---

## Transcript, Workspace & Host Collectors

### RepositoryIdentity & GitResolver

- **RepositoryIdentity** (`src/workspace/repository.ts`): bounded upward walk (the starting directory and at most 7 of its ancestors, `MAX_DISCOVERY_DEPTH`) detecting `.git` directories, `.git` worktree pointer files, and `.jj` workspaces. `chooseRepository` selects one repository per render from `workspace.current_dir`, `cwd`, and `workspace.project_dir` in order, memoized per render.
- **GitResolver** (`src/workspace/gitInfo.ts`): resolves the branch from the chosen repository's `HEAD`, falling back to `AGENT_STATUSBAR_GIT_BRANCH`.
- **GitStatus** (`src/workspace/gitStatus.ts`): reads dirty state, ahead/behind counts, and changed-file counts through a worktree-aware fenced reading, collected inline within 100 ms where the last collection took 75 ms or less and by a detached refresh elsewhere (`AGENT_STATUSBAR_GIT_CACHE_TTL_MS=0` for synchronous bypass).
- **WorkspaceContextEngine** (`src/workspace/workspaceContext.ts`): bounded directory inspection producing `WorkspaceInfo` (memory file, rules, hooks in the common Git dir, and Antigravity MCP count).
- **AntigravityMcp** (`src/workspace/antigravityMcp.ts`): the MCP servers Antigravity's two `mcp_config.json` files configure, behind the MCP count and the names the transcript scan matches eager tool calls against.
- **WorkspaceInfo** (`src/workspace/workspaceContext.ts`): what one inspection yields: the name of the nearest memory file the provider loads (Claude: `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md` in the working directory or any parent but the filesystem root and the user's own `~/.claude`, and `AGENTS.md` or `.claude/AGENTS.md` only when none of those exists; Antigravity: `GEMINI.md` or `AGENTS.md`, plain or under `.agents`, up to the repository root), and the rules, hooks and MCP counts, the MCP count on Antigravity only. Rules are the provider's own (Claude: `.claude/rules`, at any depth; Antigravity: `.agents/rules`, or the same under `.agent`, `_agents` or `_agent`), in the working directory and each parent up to the repository root.

### TranscriptCursor, RecordPruner & Transcript Collectors

- **TranscriptCursor** (`src/session/transcriptCursor.ts`): provider-neutral, resumable byte-bounded JSONL reader (`TRANSCRIPT_SCAN_BUDGET_BYTES = 64 KiB` per call) storing offset, mode (`record`, `pruning`, `discard`), and head/tail fingerprints in a cursor `Reading`. Signals `caughtUp` once caught up to EOF in `record` mode.
- **RecordPruner** (`src/session/recordPruner.ts`): streaming byte pruner for JSONL records larger than one scan budget, capping strings to 1,024 bytes and freezing cleanly within budget before handing the pruned JSON record to the interpreter.
- **ClaudeTranscriptCollector** (`src/session/claudeTranscript.ts` + `claudeTranscriptRecords.ts`, `claudeTranscriptFold.ts`, `claudeTranscriptState.ts`): extracts `Activity` (tools, agents, todos) and `SessionInfo` (skills, MCPs, compactions, tokens, throughput, session name, permission mode) with bounded state caps.
- **AntigravityTranscriptCollector** (`src/session/antigravityTranscript.ts`): extracts Antigravity `tools`, `todos` (`update_steps`), `skills` (`SKILL.md` reads), `mcp` (servers and errors, from `call_mcp_tool` and eager `mcp_<server>_<tool>` calls), `compactions` (`CHECKPOINT`), and cumulative token usage from the compact `transcript.jsonl` without importing Claude transcript modules.
- **Activity** (`src/session/types.ts`): what the agent is doing now (tools, agents, todos), provider-neutral, from the `activity` collector (`src/providers/collectors.ts`). Claude's comes from its transcript scan; Antigravity's agents come from the payload's `subagents[]`, and its tools and todos come from its transcript scan.
- **SessionInfo** (`src/session/types.ts`): the rest of each provider's transcript scan (skills, MCP servers and their errors, compactions, and token usage), from the `session` collector (`src/providers/collectors.ts`).
- **SessionMeta** (`src/session/types.ts`): Claude-only transcript metadata (`outputTokensPerSec`, `sessionName`, `permissionMode`), served by the `sessionMeta` collector (`src/providers/collectors.ts`, sharing `claudeTranscriptScan`) so `execution_mode`, `session_name`, and `token_speed` do not trigger transcript scans on Antigravity.
- **AuthReader** (`src/providers/auth.ts`): read-only, fail-silent account reader for Claude local config and Antigravity payload account data.

---

## Text, Colour & Styling

- **Colour & ColorParser** (`src/text/color.ts`): `Color` value (`none`, ANSI-16, ANSI-256, or RGB) plus `parseColor` / `sameColor` (pure leaf; colour token classification and `palette.*`/`theme.*` resolution live in `src/config/colorTokens.ts`).
  - _Avoid_ (Colour): escape, SGR code, colour string (an author writes a spelling; a Colour is what it parses to).
- **ColorTokenResolver** (`src/config/colorTokens.ts`): classifies authored colour spellings (`classifyColor` / `isValidColor`) and resolves `palette.<token>` and `theme.<slot>` references at render time.
  - _Avoid_: bare token (`fg = "accent"` is an unknown colour that renders unstyled; bare `muted` is the built-in grey).
- **TextStyle, StyledText & Span** (`src/text/styled.ts`): structured runs (`text`, `raw`, `join`) with EmphasisTiers separating primary content from secondary detail qualifiers, the detail tier's span built by `detailSpanner` (`src/widgets/emphasis.ts`). Serialized to ANSI once at the layout boundary (`src/text/ansi.ts`).
  - _Avoid_ (StyledText): rendered string, ANSI string, styled string.
  - _Avoid_ (Span): segment (that is one Powerline cell), chunk.
- **Sanitizer** (`src/text/sanitize.ts`): strips control/ANSI/bidi sequences from untrusted text (`sanitizeDisplayText`), filters `raw = true` command output to safe SGR + OSC 8 hyperlinks (`sanitizeRawText`), and formats visible `\uXXXX` escapes for diagnostics and CLI reports (`visibleControlEscapes` in `src/text/escape.ts`, re-exported from `src/text/sanitize.ts`).
- **Format & ClosestName** (`src/text/format.ts`, `src/text/closestName.ts`): shared display formatting for counts, durations, countdowns, model names, plan tiers, subagent statuses, USD figures, diagnostic lists, and Levenshtein near-match suggestions.
  - _Avoid_: widget formatter, theme colour, display helper.
- **RenderWidth** (`src/platform/terminalWidth.ts`): the `terminal` width, which selects a LayoutBreakpoint, and the `drawable` width a row may fill. `resolveRenderWidth` answers in order: an Antigravity payload's `terminal_width` → `AGENT_STATUSBAR_COLUMNS` → `COLUMNS` → stdout TTY columns → 80. The two differ only on a Claude render that read `COLUMNS`, where Claude Code keeps `CLAUDE_COLUMNS_INSET` columns for its own spacing.

---

## Installation, Preview & Performance

### InstallationEngine

Structured under `src/install/`:

- `installer.ts` — assembles the two adapters (`antigravityInstall`, `claudeInstall`, `INSTALL_ADAPTERS`, `installAdapter`) and runs the whole-install `diagnoseInstallation`, `repairInstallation` and `uninstallInstallation`.
- `engine.ts` — `defineInstallAdapter`, the generic adapter lifecycle (`setup`, `diagnose`, `repair`, `uninstall`), and the two sentences the adapters word their findings with: `changeSentence` (a dry run's identity changes, in doctor's details) and `foreignSentence` (a status-line command agent-statusbar's setup does not write, in doctor's details and in setup's refusal).
- `antigravity.ts` — Antigravity's adapter definition (`antigravityDefinition`): its settings path, its `statusLine` plan (`enabled`, `stack_with_default`), and its plugin files.
- `claude.ts` — Claude Code's adapter definition (`claudeDefinition`): its settings path (`$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`), its main `statusLine` plan and native Vim indicator policy, multi-layer settings precedence checks (`disableAllHooks`, shadowed project `statusLine`), and the `AgentPanelMod` it stages and inspects (`AGENT_PANEL_MOD`).
- `settingsIo.ts` — provider-neutral JSON settings reading, entry classification, merge planning, compare-and-swap conflict detection, backups, and atomic writes.
- `staging.ts` — atomic binary and plugin-file staging (`~/.local/share/agent-statusbar/bin/agent-statusbar`), inspection, and link-safe removal.
- `types.ts` — adapter, plan, diagnosis, repair, and uninstall types, and the constants more than one module reads.
- `pluginFiles.ts` — Antigravity's `plugin.json` and bundled skill, compiled into the binary as text and staged with the staged binary's path written into the skill's commands (`pluginFiles`).
- `claudeModFiles.ts` — the `AgentPanelMod`'s files for a staged binary (`claudeModFiles`).
- `claudeModText.js` (with `claudeModText.d.ts`) — inlines, at build time via `with { type: "text" }`, the raw text of each `plugins/claude/` file `claudeModFiles` copies (`pluginJson`, `hooksJson`, `registerTs`).

### PreviewRuntime

`src/commands/preview/` (`index.ts`, `clock.ts`, `antigravityFixture.ts`, `claudeFixture.ts`) wraps `PlatformRuntime` in a deterministic, read-only overlay (`createPreviewRuntime`) that hides the cache root, suppresses writes and subprocesses, serves fixed host/account/transcript fixtures pinned to one shared `PREVIEW_RENDER_TIME`, answers `AGENT_STATUSBAR_COLUMNS` with each render's width, and keeps the user's real `config.toml`, themes, and presets visible.

### Performance Tooling

Local benchmarking lives under `scripts/perf/` (`./scripts/perf/benchmark.sh`, `scripts/perf/perf-breakdown.ts`, `scripts/perf/oversized-transcript.ts`, `./scripts/perf/perf-compare.sh`) as a local review tool rather than a CI gate. See [CONTRIBUTING.md](../CONTRIBUTING.md#performance-benchmarking) for protocol details.
