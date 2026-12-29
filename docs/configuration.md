# Configuration, Widgets, and Themes

## Widgets

`✅` means the agent supplies or collects the data the widget needs. `➖` means the widget is registered but that agent does not provide the required data. `🔷` means the widget is meaningful only for that agent.

| Widget              | Description                                                                                                                                        | Antigravity | Claude Code |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ----------- |
| `model`             | Model and plan/effort display.                                                                                                                     | ✅          | ✅          |
| `cwd`               | Current workspace directory.                                                                                                                       | ✅          | ✅          |
| `git`               | Resolved branch and dirty marker; `stats` folds in the ahead/behind count and the changed-file tally from the same reading.                        | ✅          | ✅          |
| `context`           | Context use bar, percentage, or token detail.                                                                                                      | ✅          | ✅          |
| `usage`             | Normalized plan usage and reset windows; `style` is `bar` or `text`, `width` sets bar columns, and `reset` is `countdown`, `clock`, or `off`.      | ✅          | ✅          |
| `agent_state`       | Current agent lifecycle state.                                                                                                                     | 🔷          | ➖          |
| `execution_mode`    | Execution-mode label: Antigravity's `cycle_mode` from the payload, or Claude's permission mode read from the transcript.                           | ✅          | ✅          |
| `vim`               | Vim editing mode as `VIM: <mode>`; renders nothing when Vim mode is off.                                                                           | ✅          | ✅          |
| `sandbox`           | Sandbox status.                                                                                                                                    | 🔷          | ➖          |
| `tool_confirmation` | Pending tool-confirmation indicator.                                                                                                               | 🔷          | ➖          |
| `counters`          | Workspace counts; also includes Antigravity payload counters when present.                                                                         | ✅          | ✅          |
| `time`              | Local `HH:mm` clock.                                                                                                                               | ✅          | ✅          |
| `tools`             | Running and recent tool activity.                                                                                                                  | ✅          | ✅          |
| `agents`            | Running and recent subagent activity.                                                                                                              | ✅          | ✅          |
| `todos`             | Current todo progress.                                                                                                                             | ✅          | ✅          |
| `skills`            | Invoked skills from the session transcript.                                                                                                        | ✅          | ✅          |
| `mcp`               | MCP servers and errors from the session transcript.                                                                                                | ✅          | ✅          |
| `session_name`      | Status-line session name, or the transcript's `/rename` title; on Antigravity, the conversation title (for example from `/rename`).                | ✅          | ✅          |
| `agent_name`        | The payload's `agent.name`, when the session runs with an agent definition.                                                                        | ✅          | ✅          |
| `cache`             | Request or transcript-session cache read/write tokens and hit rate; `format = "state"` shows Claude's prompt-cache warmth and the last miss cause. | ✅          | ✅          |
| `auth`              | Account plan and identity.                                                                                                                         | ✅          | ✅          |
| `version`           | Version from the agent's payload.                                                                                                                  | ✅          | ✅          |
| `output_style`      | Claude output-style name, except `default`.                                                                                                        | ➖          | 🔷          |
| `added_dirs`        | Claude workspace added-directory names.                                                                                                            | ➖          | 🔷          |
| `pr`                | Claude pull-request number (`#N`), or GitLab merge-request number (`!N`), and review state; optionally links to the PR or MR URL.                  | ➖          | 🔷          |
| `worktree`          | Claude `--worktree` name or branch, or the linked-worktree name from `workspace.git_worktree`, with the original branch in long format.            | ➖          | 🔷          |
| `repo`              | Claude workspace repository owner/name; long format includes the reported host.                                                                    | ➖          | 🔷          |
| `cost`              | Session spend, from Antigravity's `cost.total_usd` or Claude's `cost.total_cost_usd`; the elapsed duration half is Claude-only.                    | ✅          | ✅          |
| `lines_changed`     | Session line counts as `+<added> -<removed>`, from Claude's `cost.total_lines_added`/`cost.total_lines_removed`.                                   | ➖          | 🔷          |
| `flags`             | State flags: FAST and thinking are Claude-only, the 200K+ marker is on both agents, and the widget renders nothing when none are set.              | ✅          | ✅          |
| `token_speed`       | Claude output tokens per second.                                                                                                                   | ➖          | 🔷          |
| `compactions`       | Session transcript compaction count.                                                                                                               | ✅          | ✅          |
| `text`              | Templated text over a closed field vocabulary; no subprocess.                                                                                      | ✅          | ✅          |
| `battery`           | Cached host battery percentage (`+` while any battery charges); empty when unavailable.                                                            | ✅          | ✅          |
| `system_load`       | Host one-minute load average.                                                                                                                      | ✅          | ✅          |
| `host_info`         | Local host name.                                                                                                                                   | ✅          | ✅          |
| `separator`         | Literal widget separator text.                                                                                                                     | ✅          | ✅          |
| `spacer`            | Flexible empty space between grid items.                                                                                                           | ✅          | ✅          |
| `command`           | Output of a subprocess. Its words are single-quoted before `sh -c` runs them, so nothing is expanded.                                              | ✅          | ✅          |
| `script`            | Output of a shell command, so pipes, `$VAR`, and `$(...)` work.                                                                                    | ✅          | ✅          |

Some widgets depend on the agent or the platform:

- `execution_mode`: Antigravity always shows its current mode (`[Auto]`, `[Plan]`, `[Accept-Edits]`) and hides the label only in its Default mode, where the payload omits `cycle_mode`; on Claude Code it is hidden in the `default` permission mode.
- `todos`: On current Claude models the list appears only when Claude's todo tools are on (`CLAUDE_CODE_ENABLE_TODO_TOOLS=1`, or an older model); on Antigravity it reflects the latest `update_steps` checklist in the session transcript.
- `usage`: On Claude, Claude Code sends limits only for Pro, Max and Ultra logins, or behind a Claude apps gateway that sets a spend limit, and only after the session's first response. With any other login, such as Enterprise or an API key, the widget stays hidden.
- `counters`: `memory` names the nearest instruction file the agent loads for the working directory. On Claude it assumes the default "Project instructions" setting, so `AGENTS.md` shows only where no `CLAUDE.md` or `CLAUDE.local.md` applies. Your personal `~/.claude/CLAUDE.md` is not shown.
- `battery`: On Linux, several batteries are weighted together when they report the same units, otherwise the first readable `capacity` is used.
- `auth`: On Claude, the plan/tier and email from Claude's local account configuration, or `API Key`; on Antigravity, the payload's `plan_tier` and `email`.

## Configuration

agent-statusbar reads exactly one configuration document, written in TOML. `AGENT_STATUSBAR_CONFIG` selects it when set. Otherwise the path is `$XDG_CONFIG_HOME/agent-statusbar/config.toml` when `XDG_CONFIG_HOME` is an absolute path, or `~/.config/agent-statusbar/config.toml` when it is unset, empty, or relative. Here, `~` means a non-empty `$HOME`; when `$HOME` is unset or empty, agent-statusbar falls back to the operating system account home. Run `agent-statusbar config init [--preset=<name>]` to create a well-commented starter at that path, with `layout.preset` set to the chosen preset (`default` by default); it refuses to overwrite an existing file unless you pass `--force`, and never writes through a symbolic link. `config.example.toml` in this repository is a full worked configuration, and it is generated from the same tables that validate it.

When the selected document is missing, empty, or whitespace-only, agent-statusbar renders each agent with that agent's built-in defaults. Any other content is authored intent — even a document with nothing but a comment. Where an error sits decides which agents lose the document. Every agent renders with its built-in defaults when the document cannot be read or is not valid TOML, when the error is in the global scope (anything outside the `[agents.<name>]` tables) or in a preset or theme file the global scope names, and when `agents` is not a table or holds a name that is not an agent. An error inside one agent's `[agents.<name>]` table, or in a preset or theme file that table names, makes only that agent render with its built-in defaults, and the other agent still renders the document. `agent-statusbar config validate` checks the whole document. Both routes run one cascade: defaults, then the authored global scope with the preset it selects at its bottom, then the authored agent scope with its own, with one theme resolution at the end. An authored document with no overrides therefore produces the same configuration as the built-in defaults.

There is no `config set`. The document is a plain text file: edit it directly, then run `agent-statusbar config validate` to check it. `agent-statusbar config show --default` prints the effective configuration a machine with no configuration file would get, as TOML.

Each global or agent scope has one `layout` intent: either a live named `preset` or hand-written `lines`, never both. `lines` is a two-dimensional grid; each inner array is one line, and every `spacer` partitions another flex gap. Available horizontal space is divided evenly across those gaps, with remainder columns assigned from left to right. Optional `breakpoints` pair a positive `min_width` with a complete replacement grid; the greatest eligible minimum wins. Breakpoints require base `lines`, and the two are replaced together when an agent layout supersedes the global layout. This fixed-threshold rule keeps a changing reading from making the HUD jump between row counts. Agent hand-written lines inherit global styling, while an agent preset applies everything it sets.

A preset is a fragment of this same document. A custom preset file holds anything a scope here may — `theme`, `separator`, `powerline`, `color`, a `[layout]`, `[widgets.<type>]` tables, and `[agents.<name>]` tables, Claude's `agent_panel` included — written exactly as it is written here and validated by the same rules, so a `[layout]` table copies between the two unchanged. The one exception is `layout.preset`, at any scope: a preset cannot select another preset. A custom preset is named by its file name and looked up, after the built-ins, in `AGENT_STATUSBAR_PRESETS_DIR`, then `$XDG_CONFIG_HOME/agent-statusbar/presets` (only when `XDG_CONFIG_HOME` is an absolute path), then `~/.config/agent-statusbar/presets`. A file named byte for byte as typed in any of those directories wins. Only when none is does a file whose name differs only in being stored precomposed or decomposed apply, so `café` typed with its `é` precomposed selects a file whose name stores it decomposed, as macOS tools often do. Only when none is that does a match that also ignores case, `-` and `_` apply. Between two matches of the same kind the earlier directory wins. For presets and custom themes alike, a file whose stem (its name before `.toml`) is blank, has leading or trailing whitespace, or itself ends in `.toml` in any case is never a name: no name selects it and no listing offers it. For one agent, a selected preset is its root scope followed by its own `[agents.<that agent>]` table, and it applies at the bottom of the scope that names it: everything that scope, or a scope inside it, writes by hand wins over it, and it wins over every outer scope. So `agents.claude.layout.preset` beats a global hand-written `layout.lines`. A named preset that sets no `layout.lines` (only a theme, separator or powerline, say) keeps the grid beneath it — the built-in defaults' grid for a global preset, and the outer scope's for an agent-scoped one — and changes just what it sets, exactly as writing those keys inline would.

```toml
separator = " │ "

[theme]
name = "tokyo-night"

[agents.claude.layout]
lines = [
  ["model", { type = "cwd", depth = 1 }, "git", { type = "spacer", flex = true }, "flags"],
  [{ type = "context", style = "bar" }, "cost", "usage"],
]

[[agents.claude.layout.breakpoints]]
min_width = 140
lines = [["model", "cwd", "git", "flags"], ["context", "cost", "usage"]]
```

Changing one option on one default widget is one `key = value`, not a copy of the grid. A `[widgets.<type>]` table sets descriptor defaults for every descriptor of that type, and `[agents.<agent>.widgets.<type>]` says the same thing for one agent. It may set any descriptor key except `type`, which its own heading names. It never adds or removes a widget — presence is grid membership — so a table for a type the resolved grid does not contain is valid and does nothing. Precedence runs from the widget's own built-in default, to what a preset's lines or the default grid contributed, to the global preset's `[widgets.<type>]`, to the global table, to the agent preset's table, to the agent table, to a descriptor you placed in a `layout`: a key you wrote by hand is never overwritten by a table, and a key you inherited, from a preset's lines included, is.

```toml
# Every `context` in the grid, without copying the preset that draws it.
[widgets.context]
style = "compact"

[widgets.git]
fg = "palette.accent"

# Claude only, over the global `git` colour above.
[agents.claude.widgets.git]
fg = "palette.warning"
```

A widget renders if and only if it is in the grid: there is no second switch that can veto a line you wrote. Everything a widget can be told is a descriptor option, so the default is a starting point rather than a decision you inherit. The list below is generated from the descriptor grammar and from each widget's own options table. A key every widget accepts is marked `(all)`; under any other key, each widget that accepts it says what the key does there.

<!-- generated:descriptor-options:start -->

- `type` (all): Which widget renders. The one required key.
- `fg` (all): Foreground colour. `#rgb` or `#rrggbb` hex, `rgb(r, g, b)`, `color(n)`, `ansi256:n`, a bare `n`, a built-in name, `theme.<slot>`, or `palette.<token>`. Every `n`, `r`, `g`, and `b` is 0-255; a value outside that range renders unstyled. An authored `fg` replaces every state and level colour the widget would draw, so a status colour, a counter's own colour and a bar's level colour all take it; the detail tier keeps `detail_fg`.
- `bg` (all): Background colour, in every spelling `fg` accepts.
- `detail_fg` (all): Colour of the secondary tier. Defaults to the theme's `detail`.
- `detail` (all): Paint qualifiers — a `×14` tally, a `(resets in 2h)` suffix — in a second colour. `false` collapses the widget to one tier.
- `bold` (all): Render the widget bold.
- `italic` (all): Render the widget italic.
- `flex` (all): Absorb the row's slack. Only a `spacer` flexes, and it always does: `flex = false` is refused on a spacer and `flex = true` on any other widget.
- `priority` (all): Drop order under width pressure: the lowest-priority widget in a row goes first, and a trailing `…` marks the loss.
- `args`:
  - `command`: Arguments after the executable. Each is single-quoted before `sh -c` runs it, so the shell expands nothing.
  - `script`: Arguments appended to the end of the script source, each single-quoted, so they become arguments of its last command.
- `command`:
  - `command`: The executable to run. Without `args` it is split on whitespace. Every word is single-quoted before `sh -c` runs it, so the shell expands nothing.
- `depth`:
  - `cwd`: How many trailing path segments to show. Must be whole, at least 1. Default `1`.
- `dirty`:
  - `git`: Append the dirty marker. The working tree is read either way; this only hides it. Default `true`.
- `format`:
  - `cache`: Which figure the widget leads with. The hit rate (`hit_rate`, `summary`) is cache reads as a share of all input tokens (cache reads, cache writes and uncached input), the definition of Claude's `prompt_cache.hit_ratio`, which `scope = "session"` on Claude shows as sent. `state` is Claude's prompt-cache warmth and the cause of its last miss. Accepts `summary`, `hit_rate`, `read`, `write`, `state`. Default `summary`.
  - `context`: The reading itself: a percentage, a token count, or both. Accepts `percent`, `tokens`, `both`. Default `both`.
  - `cost`: `money` for spend alone, `duration` for elapsed alone, anything else for both.
  - `cwd`: `hyperlink` wraps the name in an OSC 8 file:// link.
  - `model`: `full` shows the raw model id in place of the short name. Accepts `full`.
  - `pr`: `hyperlink` wraps the number in an OSC 8 link to the PR.
  - `repo`: `long` prefixes the forge host.
  - `worktree`: `long` appends the branch the worktree was cut from.
- `hyperlink`:
  - `added_dirs`: Wrap each directory name in an OSC 8 file:// link. Default `false`.
  - `git`: Wrap the branch in an OSC 8 link to its page on the forge, built from Claude's `workspace.repo`. Only github.com, gitlab.com (and `gitlab.*` hosts) and bitbucket.org link. Default `false`.
  - `repo`: Wrap the name in an OSC 8 link to `https://<host>/<owner>/<name>` when the host is known. Default `false`.
- `icon`:
  - `agents`: Draw the status glyphs. Default `true`.
  - `battery`: Draw the battery glyph. Default `true`.
  - `cwd`: Draw the directory glyph. Default `true`.
  - `host_info`: Draw the host glyph. Default `true`.
  - `mcp`: Draw the status glyphs. Default `true`.
  - `skills`: Draw the status glyphs. Default `true`.
  - `todos`: Draw the status glyphs. Default `true`.
  - `tools`: Draw the status glyphs. Default `true`.
- `include`:
  - `counters`: Which counters render, by name. Absent means all of them. Accepts `subagents`, `tasks`, `pending_input`, `artifacts`, `memory`, `rules`, `mcp`, `hooks`.
- `interval`:
  - `command`: Seconds between background refreshes. Must be at least 0.
  - `script`: Seconds between background refreshes. Must be at least 0.
- `limit`:
  - `agents`: Agent entries shown. Running agents fill it first, then the most recent finished ones; a `+n more` entry counts the ones the limit cuts. Must be whole, at least 0. Default `3`.
  - `tools`: Tool summaries shown before `+n more`. Must be whole, at least 0.
- `marker`:
  - `agents`: Whether finished entries carry a done-marker. `auto` shows one only when an entry the widget shows is still running, so the marker distinguishes rather than repeats. Accepts `auto`, `always`, `never`.
  - `tools`: Whether finished entries carry a done-marker. `auto` shows one only when an entry the widget shows is still running, so the marker distinguishes rather than repeats. Accepts `auto`, `always`, `never`.
- `raw`:
  - `command`: Keep the output's colour (SGR) and hyperlink (OSC 8) escape sequences; other control characters and sequences are removed. Default `false`.
  - `script`: Keep the output's colour (SGR) and hyperlink (OSC 8) escape sequences; other control characters and sequences are removed. Default `false`.
- `reset`:
  - `usage`: Reset suffix as a countdown, a local wall clock, or hidden. Accepts `countdown`, `clock`, `off`. Default `countdown`.
- `scope`:
  - `cache`: Whether the reading covers this request or the whole transcript. Accepts `request`, `session`. Default `request`.
- `script`:
  - `script`: Shell source to run, so pipes, `$VAR`, and `$(...)` work.
- `stats`:
  - `git`: Append the ahead/behind count, the changed-file tally, or both, from the same `git status` reading `dirty` reads. `off` (the default) leaves the widget to just the branch and its marker. Accepts `off`, `ahead_behind`, `stats`, `both`. Default `off`.
- `style`:
  - `agents`: `inline` joins the entries onto one row instead of stacking.
  - `context`: `bar` (default), `compact`/`percent` for the number alone, or `tokens`.
  - `cwd`: `fish` abbreviates every segment but the last.
  - `usage`: `text` suppresses every progress bar. Accepts `bar`, `text`. Default `bar`.
- `template`:
  - `text`: Literal text with `{field}` holes, each optionally followed by a formatter after a pipe.
- `text`:
  - `separator`: The glyph run to draw. Defaults to the layout's separator.
- `timeout_ms`:
  - `command`: Budget for a blocking inline run (bypasses the cache; ignores `interval`), cut at the render's shared 4 s inline budget. Must be at least 0.
  - `script`: Budget for a blocking inline run (bypasses the cache; ignores `interval`), cut at the render's shared 4 s inline budget. Must be at least 0.
- `trim`:
  - `command`: Trim leading and trailing whitespace from the output. Set to `false` to strip only a trailing newline and preserve padding for aligned output or Unicode art. Default `true`.
  - `script`: Trim leading and trailing whitespace from the output. Set to `false` to strip only a trailing newline and preserve padding for aligned output or Unicode art. Default `true`.
- `width`:
  - `command`: Truncate the output to this many columns. `0` leaves it whole. Must be whole, at least 0.
  - `context`: Bar width in columns. Must be whole, at least 0. Default `10`.
  - `script`: Truncate the output to this many columns. `0` leaves it whole. Must be whole, at least 0.
  - `usage`: Bar width in columns. Must be whole, at least 0. Default `10`.

<!-- generated:descriptor-options:end -->

### The `text` widget's template

`text` renders a `template`: literal text with `{field}` or `{field|formatter}` holes, where `{{` and `}}` are literal braces. Whitespace inside a hole is not allowed. A field the current snapshot has no value for renders empty, and a template that renders to nothing but whitespace renders nothing at all — the row closes the gap. There are no conditional sections, loops, or arithmetic, and nothing here runs a subprocess: a fact outside this vocabulary is a fact for `command` or `script`.

The vocabulary is closed, and a template pays only for the readings its own fields name — `{git.ahead}` costs one `git status`, `{model.short}` costs nothing. An unknown field or formatter is an `agent-statusbar config validate` finding, not a blank cell.

```toml
[layout]
lines = [["model", { type = "text", template = "{git.branch}{git.dirty} · {context.percent}%" }]]
```

<!-- generated:template-reference:start -->

| Field                       | Needs       | What it is                                                                           |
| --------------------------- | ----------- | ------------------------------------------------------------------------------------ |
| `model.name`                | —           | The model's full display name, as the agent labels it.                               |
| `model.short`               | —           | The model's short name, as the `model` widget's badge spells it.                     |
| `model.id`                  | —           | The model identifier the agent reported, unabbreviated.                              |
| `context.percent`           | —           | The `context` widget's whole percentage, of the provider's effective context window. |
| `context.tokens`            | —           | Input tokens in the context window, compacted as `812k`.                             |
| `context.size`              | —           | The context window's total size, compacted as `1M`.                                  |
| `context.remaining_percent` | —           | What is left of the window `context.percent` counts, as a whole percentage.          |
| `cost.usd`                  | —           | Session spend so far, as `$1.23`.                                                    |
| `cost.duration`             | —           | Elapsed session time, in the two most significant non-zero units.                    |
| `cost.lines_added`          | —           | Lines added across the session.                                                      |
| `cost.lines_removed`        | —           | Lines removed across the session.                                                    |
| `cwd`                       | —           | The working directory as the `cwd` widget draws it by default, without its glyph.    |
| `cwd.name`                  | —           | The working directory's basename.                                                    |
| `project.dir`               | —           | The project root the agent reported for this session.                                |
| `git.branch`                | `gitBranch` | The resolved branch name.                                                            |
| `git.dirty`                 | `gitStatus` | `*` when the working tree has changes, empty when it is clean.                       |
| `git.ahead`                 | `gitStatus` | Commits ahead of the upstream branch.                                                |
| `git.behind`                | `gitStatus` | Commits behind the upstream branch.                                                  |
| `usage.1.label`             | —           | Label of plan-budget window 1, as the agent names it.                                |
| `usage.1.percent`           | —           | Whole percentage used of plan-budget window 1.                                       |
| `usage.1.resets`            | —           | Countdown to the reset of plan-budget window 1, empty once it has passed.            |
| `usage.2.label`             | —           | Label of plan-budget window 2, as the agent names it.                                |
| `usage.2.percent`           | —           | Whole percentage used of plan-budget window 2.                                       |
| `usage.2.resets`            | —           | Countdown to the reset of plan-budget window 2, empty once it has passed.            |
| `usage.3.label`             | —           | Label of plan-budget window 3, as the agent names it.                                |
| `usage.3.percent`           | —           | Whole percentage used of plan-budget window 3.                                       |
| `usage.3.resets`            | —           | Countdown to the reset of plan-budget window 3, empty once it has passed.            |
| `agent.name`                | —           | The agent definition this session runs under, when it runs under one.                |
| `agent.state`               | —           | The agent's lifecycle state label, where the agent reports one.                      |
| `agent.version`             | —           | The agent version from the payload.                                                  |
| `agent.plan`                | —           | The account plan tier, as the `model` widget's badge spells it.                      |
| `session.name`              | —           | The session name carried by the payload.                                             |
| `effort`                    | —           | The reasoning-effort level the payload reported.                                     |
| `output_style`              | —           | The output style's name, including `default`.                                        |
| `activity.tools`            | `activity`  | How many tool calls are running right now.                                           |
| `activity.agents`           | `activity`  | How many subagents are running or waiting right now.                                 |
| `activity.todos`            | `activity`  | How many todos are in progress right now.                                            |

| Formatter | What it does                                                                      |
| --------- | --------------------------------------------------------------------------------- |
| `upper`   | Upper-cases the value.                                                            |
| `lower`   | Lower-cases the value.                                                            |
| `trunc:N` | Truncates the value to N columns with an ellipsis, where N is a positive integer. |

<!-- generated:template-reference:end -->

### Claude agent-panel rows

agent-statusbar replaces each subagent's row in Claude Code's agent panel with its own. Claude Code 2.1.328 or later loads this row via a **mod** (a Claude Code plugin whose code registers hooks, which Claude Code runs when its events happen; this one's hook supplies the body of the agent-panel rows) staged by `setup claude` into `~/.claude/skills/agent-statusbar/` (or `$CLAUDE_CONFIG_DIR/skills/agent-statusbar/`) as `agent-statusbar@skills-dir`, drawing its rows in the terminal and in VS Code's Focus view. Setup writes no `subagentStatusLine` entry and leaves any existing entry alone.

The mod draws nothing itself. Its `AgentRow` hook answers only from what it has cached for each agent, and an agent it has nothing for keeps Claude Code's own row. When a row changes, the mod lists the agents once, runs `agent-statusbar agent-panel claude` once for all of them, each at its own width, and redraws; while any agent is running it does so again every 5 s, so token counts and elapsed time move. Where mods do not load (`claude --safe-mode`, `--bare`, `disableAllHooks`, or an organisation's `allowManagedModsOnly`), Claude Code draws its own rows. `agent-statusbar doctor` checks the staged mod, and `claude plugin list` shows `agent-statusbar@skills-dir` once a session has loaded it.

This lifecycle is separate from the main HUD's `agents` widget: the panel row receives Claude's live data for each agent, while `agents` summarizes running and recently completed transcript activity.

Write the panel's `line` only under `agents.claude.agent_panel`. Its safe, declarative widgets are `status`, `identity`, `description`, `model`, `effort`, `context`, `tokens`, `elapsed`, `cwd`, `separator`, and `spacer`; command and script widgets are rejected. Each breakpoint replaces the complete line at its minimum width:

```toml
[agents.claude.agent_panel]
line = ["status", "identity", "description", "spacer", "context"]

[[agents.claude.agent_panel.breakpoints]]
min_width = 120
line = ["status", "identity", "description", "model", "effort", "spacer", "context", "elapsed"]
```

The command reads a batch of agents and writes one `{"id":"…","content":"…"}` JSON object per valid agent, each drawn at its own `columns` when it has one and at the batch's otherwise. Malformed input and rows with no content produce no object, so Claude Code keeps its own row. Test it without opening Claude Code:

```sh
echo '{"columns":100,"tasks":[{"id":"worker-1","name":"reviewer","status":"running","tokenCount":24000,"contextWindowSize":200000},{"id":"worker-2","name":"nested","status":"running","columns":60}]}' \
  | agent-statusbar agent-panel claude
```

### Running your own commands

`command` and `script` put arbitrary output in the HUD. They differ only in whether a shell interprets what you wrote:

```toml
[layout]
lines = [
  [
    { type = "command", command = "git", args = ["rev-parse", "--short", "HEAD"] },
    { type = "command", command = "kubectl config current-context" },
    { type = "script", script = "gh pr status | head -1" },
  ],
]
```

`command` runs an executable with arguments. A bare string with no `args` is split on whitespace, and one containing shell syntax is refused with a message pointing at `script` — otherwise `command: "gh pr status | head -1"` would quietly pass `|` and `head` to `gh` as arguments. An empty `args = []` turns the splitting off, so the whole string runs as one executable name, which is how you run a program whose path contains a space with no arguments; `config validate` warns when that name contains whitespace. `script` is the type that wants a shell, so pipes, `$VAR`, and `$(...)` all work there.

`args` on a `script` are appended to the end of its source, each single-quoted, so in a pipeline they reach the last command: `{ type = "script", script = "gh pr list | head", args = ["-n", "3"] }` runs `gh pr list | head '-n' '3'`. A trailing `;`, `&`, or `# comment` in the source changes what they attach to.

**By default, neither one blocks the status line.** The render prints the cached value and, once it is older than `interval`, starts a refresh in the background that lands on the next render — so a slow command costs you a slightly stale reading rather than a slow HUD. The first render after a cold start shows nothing. Set `timeout_ms` to a non-zero value if you would rather block for a guaranteed-fresh value; a positive `timeout_ms` runs inline on every render and bypasses the cache, so `interval` is ignored (`config validate` warns if both are set). Antigravity documents a 300 ms cadence and a 5 s kill, and Claude Code enforces a ~5 s timeout; blocking runs in one render therefore share a 4 s budget, with each run cut at whatever remains and any widget reached after the budget is spent rendering empty without running. A short Claude `refreshInterval` can cut a render off earlier than that.

Output is stripped of escape sequences (including CSI, OSC, and ST-terminated DCS/SOS/PM/APC control strings), and of everything after one that never completes, collapsed to one line, and trimmed. Add `raw = true` for a command whose colour or hyperlinks you control: it keeps their SGR and OSC 8 sequences and removes every other one. Set `trim = false` to strip only a trailing newline and preserve leading or trailing spaces (useful for fixed-width columns or aligned Unicode art). Run `agent-statusbar config validate` to catch a widget whose command cannot be built — it renders as an empty segment, which otherwise looks exactly like a command that printed nothing.

A completed `command` or `script` renders its complete stdout on either path, regardless of its exit code. If the child times out or is terminated by a signal, any partial stdout is discarded and renders as an empty segment.

### Presets and Powerline

See [Examples & Showcase](examples.md) for visual previews and complete `config.toml` snippets for every preset, theme, Powerline cap style, and icon pack, plus custom layout recipes.

Built-in presets are selected by setting `layout.preset = "<name>"` in your `config.toml`. Unknown names are validation errors and never substitute another preset:

- `default` — the built-in defaults for both agents: identity, meters, and activity rows; five rows at 80 columns and wider.
- `minimal` — one compact row with model, workspace, Git, context, usage, and state.
- `powerline` — a two-row grid with colored Powerline segments, drawn with the `nerdfonts` pack; it needs a patched Nerd Font.
- `dense` — three rows with time and workspace counters.
- `cyberpunk` — a compact two-row grid using the Cyberpunk theme.

Powerline is configured under `powerline`, and applies to every row:

```toml
powerline = { enabled = true, style = "rect", invert_bg = false, fallback = "auto" }
```

`style` selects the cap shape — `rect`, `round`, or `slant`. Segments with different `bg` values are divided by a filled cap; segments sharing one get a thin cap, since a filled glyph painted on its own background is invisible. `invert_bg` swaps each segment's own foreground and background. `fallback` decides when to give up on the glyphs and use the plain separator instead: `auto` falls back when icons are off or the active icon set is pure ASCII, `never` trusts the font, `always` forces the plain separator. The cap glyphs need a patched (Nerd) font.

### Themes and icons

A theme is authored as a palette, in one `[theme]` table:

```toml
[theme]
name = "nord" # a built-in or custom theme; leave it out for `auto`
accent = "#ff9e64" # any of the nine palette tokens, beside the name
icons = "nerdfonts" # an icon pack

[theme.slots]
git_branch = "#b48ead" # one slot alone

[theme.glyphs]
git = "⑂ " # one glyph alone, over the pack
```

`name` selects a theme. The nine palette tokens — `accent`, `muted`, `detail`, `success`, `warning`, `danger`, `info`, `surface`, `text` — sit at the top of the table and override that token of the selected theme's palette, and every slot drawn from the token follows it. A single slot is overridden only under `[theme.slots]`; a slot name at the top of `[theme]` is an error. `icons` names an icon pack and nothing else; a single glyph is overridden only under `[theme.glyphs]`, over the pack, and an `icons` table is an error. An unknown key, slot or glyph name is an error, and so is a value of the wrong type; a colour or pack that will not resolve is a warning. Token and slot values are literal colours (hex, `rgb()`, ANSI 256, or a built-in name); a `palette.<token>` or `theme.<slot>` reference does not resolve inside a theme and draws a warning. The table is the only spelling: `theme = "nord"` is an error. Each key merges on its own across layers — a preset's `[theme]`, then the global one, then `[agents.<agent>.theme]` — and the last layer to set a key wins that key alone. In a widget's `fg` or `bg`, a token is written `palette.<token>` and a slot `theme.<slot>`. `agent-statusbar config show` prints the theme as you authored it.

Built-in theme names are `agent-statusbar`, `classic`, `catppuccin-mocha`, `tokyo-night`, `dracula`, `nord`, `gruvbox`, `cyberpunk`, and `minimal-mono`. The default selection is `auto`: it chooses `agent-statusbar` when `COLORTERM` advertises `truecolor` or `24bit`, and `classic` otherwise. `auto` is a selection, not a theme name. The default pack is `unicode`, which needs no special font; `nerdfonts` needs a patched Nerd Font. Select an icon pack with `theme = { icons = "ascii" }`; available packs are `nerdfonts`, `unicode`, `emoji`, `ascii`, and `none`.

Custom theme TOML files are searched in `AGENT_STATUSBAR_THEMES_DIR`, `$XDG_CONFIG_HOME/agent-statusbar/themes` (when `XDG_CONFIG_HOME` is absolute), and `~/.config/agent-statusbar/themes`. A bare theme name may include the `.toml` suffix and is matched without it. Exact filename matches win first, then Unicode normalization matches, then case/`-`/`_`-insensitive matches, with earlier directories winning ties. Only files ending in lower-case `.toml` are theme files. A file whose stem names `auto` or a built-in theme in any case is never selected. A theme value with a directory component is read as a direct path only when it ends in `.toml`.

A custom theme file is a `[theme]` table without `name`, written at the file's root:

```toml
# ~/.config/agent-statusbar/themes/mine.toml
accent = "#ff9e64"
surface = "#1a1b26"
icons = "nerdfonts"

[slots]
git_branch = "#b48ead"

[glyphs]
git = "⑂ "
```

It is validated by the same rules as an inline `[theme]`, with the theme file named as the finding's source. Its display name is its file stem, so `name`, `[palette]`, `icons_pack`, and `[icons]` are rejected as unknown keys. A file theme starts from Classic's palette: unset tokens come from Classic, slots are synthesized from its tokens, and its own `[slots]` and `[glyphs]` apply on top. A `[theme]` in a preset, global scope, or agent scope overrides it key by key; only a layer's own `[theme.slots]` survives a token override.

There is no separate icons on/off switch: `theme = { icons = "none" }` empties every slot so widgets fall back to their text forms (`[SB]`, `Subs:3`, `[CONFIRM]`), and emptying one glyph under `[theme.glyphs]` does the same for that widget.

### Transcript reading

Both providers' transcript-derived widgets read the session transcript incrementally, at most 64 KiB per render, and keep their place between renders. Until that reading has reached the end of the transcript they render nothing, and `{activity.tools}`, `{activity.agents}`, and `{activity.todos}` show `0` (on Antigravity, `agents` come from the payload on every render). On Claude Code this covers `tools`, `agents`, `todos`, `skills`, `mcp`, `compactions`, `token_speed`, `cache` with `scope = "session"`, and `execution_mode` and `session_name` when the payload does not carry them (with `cache` `format = "hit_rate"` at session scope rendering `prompt_cache.hit_ratio` immediately when present). On Antigravity this covers `tools`, `todos`, `skills`, `mcp`, `compactions`, and `cache` with `scope = "session"`.

### Git status caching

Working-tree status, ahead/behind counts, and file counts use a private persistent cache so repeated status-line processes do not run `git status` every time. A valid entry is reused for 1000 ms by default; repository metadata changes can invalidate it sooner. After that, the render runs `git status` itself and draws the result, stopping Git after 100 ms.

In a repository where the last `git status` took more than 75 ms, where Git runs out of that time, or where the last background run failed, the render does not wait: it draws the previous status, up to 30 seconds old, or none on a cold cache, and refreshes it in the background for the next render. Each background run is timed too, so a repository that was slow only once goes back to the first behaviour by itself. If a small repository stays slow, its index may be out of date: agent-statusbar never writes to the index, so run `git status` there once.

Set `AGENT_STATUSBAR_GIT_CACHE_TTL_MS` to a non-negative millisecond value. `0` disables cache reads and writes and collects `git status` synchronously during every render (with its own 5 s timeout, outside the 4 s blocking widget budget); `0` is meant for debugging, not daily use. Set `AGENT_STATUSBAR_CACHE_DIR` to relocate the cache; otherwise agent-statusbar uses `$XDG_CACHE_HOME/agent-statusbar` (when absolute) or `~/.cache/agent-statusbar`. Failed Git probes are not cached.

### Environment reference

Every variable agent-statusbar reads. Each is optional. `XDG_DATA_HOME` is not among them: the staged binary stays at `~/.local/share/agent-statusbar/bin/agent-statusbar`, the one path each agent's settings name.

| Variable                           | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AGENT_STATUSBAR_CONFIG`           | Selects the configuration document: its value, trimmed, is the path. A blank value is ignored.                                                                                                                                                                                                                                                                                                                                             |
| `AGENT_STATUSBAR_PRESETS_DIR`      | Extra directory searched for custom preset files, after the built-ins: a file named like a built-in, ignoring case, `-` and `_`, is never selected or listed.                                                                                                                                                                                                                                                                              |
| `AGENT_STATUSBAR_THEMES_DIR`       | Extra directory searched for custom theme TOML files.                                                                                                                                                                                                                                                                                                                                                                                      |
| `AGENT_STATUSBAR_COLUMNS`          | Forces the render width. Takes precedence over `COLUMNS` and the real terminal width, but not over an Antigravity payload's own `terminal_width`.                                                                                                                                                                                                                                                                                          |
| `AGENT_STATUSBAR_GIT_BRANCH`       | Branch name the `git` widget shows when none of the payload's directories yields one.                                                                                                                                                                                                                                                                                                                                                      |
| `AGENT_STATUSBAR_GIT_CACHE_TTL_MS` | Git status cache lifetime in milliseconds. `0` disables both reads and writes and runs `git status` synchronously in every render, outside the shared 4 s blocking budget.                                                                                                                                                                                                                                                                 |
| `AGENT_STATUSBAR_CACHE_DIR`        | Relocates the whole cache: Git status, `command` and `script` widget output, and transcript scan state. Taken verbatim.                                                                                                                                                                                                                                                                                                                    |
| `XDG_CONFIG_HOME`                  | When an absolute path, the configuration document is `$XDG_CONFIG_HOME/agent-statusbar/config.toml` instead of `~/.config/agent-statusbar/config.toml` (`AGENT_STATUSBAR_CONFIG` still wins), and custom presets and themes are also searched in `$XDG_CONFIG_HOME/agent-statusbar/presets` and `$XDG_CONFIG_HOME/agent-statusbar/themes`, before `~/.config/agent-statusbar/`. Any other value is ignored.                                |
| `XDG_CACHE_HOME`                   | When an absolute path and `AGENT_STATUSBAR_CACHE_DIR` is unset, the cache is `$XDG_CACHE_HOME/agent-statusbar` instead of `~/.cache/agent-statusbar`. Any other value is ignored.                                                                                                                                                                                                                                                          |
| `HOME`                             | The home directory every `~` in this document means. When it is unset or empty, agent-statusbar uses the operating system account's home directory.                                                                                                                                                                                                                                                                                        |
| `PATH`                             | After a successful `setup`, the command looks in each `PATH` directory for an `agent-statusbar` that resolves to the staged binary, and prints a `Not on PATH` line when there is none.                                                                                                                                                                                                                                                    |
| `TZ`                               | The time zone of the clock times that the `time` widget and `usage` with `reset = "clock"` show. When it is unset, they use the system's zone. `preview` always renders in UTC.                                                                                                                                                                                                                                                            |
| `CLAUDE_CONFIG_DIR`                | Claude Code's configuration directory, read as Claude Code reads it: trimmed, resolved against the working directory, `~` not expanded, and ignored when blank. `setup claude`, `doctor` and `uninstall` then use `$CLAUDE_CONFIG_DIR/settings.json` and `$CLAUDE_CONFIG_DIR/skills/agent-statusbar/` instead of `~/.claude/`, and the `auth` widget reads the account from `$CLAUDE_CONFIG_DIR/.claude.json` instead of `~/.claude.json`. |
| `ANTHROPIC_API_KEY`                | When set to a non-blank value, the `auth` widget on Claude Code shows `API Key` instead of the account in Claude Code's configuration. Antigravity renders do not read it.                                                                                                                                                                                                                                                                 |
| `COLUMNS`                          | Render width when neither an Antigravity payload's `terminal_width` nor `AGENT_STATUSBAR_COLUMNS` gives one. Claude Code has set it since 2.1.153, when its own stdout is a terminal. It selects the breakpoint; on Claude Code, rows are then drawn four columns narrower, because Claude Code keeps those for its own spacing and cuts a longer row with `…`.                                                                            |
| `COLORTERM`                        | Selects the `agent-statusbar` palette when its trimmed, case-insensitive value is `truecolor` or `24bit`; otherwise `auto` selects Classic.                                                                                                                                                                                                                                                                                                |
| `NO_COLOR`                         | Turns colour off by default when set to any non-empty value, `0` included. An explicit authored `color = true` still wins.                                                                                                                                                                                                                                                                                                                 |
| `FORCE_HYPERLINK`                  | Disables the opt-in OSC 8 links (`hyperlink` options and formats) when its trimmed value is a number equal to `0`, or `false`, `no` or `off` in any letter case. Claude Code has read `false`, `no` and `off` this way since 2.1.314. Any other value leaves links as configured.                                                                                                                                                          |
