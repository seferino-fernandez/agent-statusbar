# CLI Command Reference

Every value flag of `setup`, `config`, `preview`, and `legend` accepts both `--flag value` and `--flag=value`. An unrecognised argument on `agent-panel`, `setup`, `uninstall`, `config`, `preview`, `legend`, or `doctor` prints an error, exits 1, and does nothing else. `statusline`, `version`, and `help` ignore arguments they do not know. An unknown command prints the top-level usage and exits 2. With no command, `agent-statusbar` runs `statusline`.

Examples call the binary as `agent-statusbar`. `setup` stages it at `~/.local/share/agent-statusbar/bin/agent-statusbar` and never changes `PATH`: add that directory to `PATH`, or call the staged path directly. The agents run it by absolute path either way.

## `statusline`

```sh
agent-statusbar statusline [claude|antigravity]
```

Read a status-line JSON payload from standard input, auto-detect which agent sent it or force one, and print the rendered HUD with one trailing newline.

## `agent-panel`

```sh
agent-statusbar agent-panel [claude]
```

Read a batch of Claude agent-panel rows from standard input and emit one NDJSON `{"id":"…","content":"…"}` object per valid agent, each rendered at its own width. `claude` is the default (and currently only) agent. Invoked automatically by the staged Claude Code agent-panel mod; a **mod** is a Claude Code plugin whose code registers hooks, which Claude Code runs when its events happen, and this one's hook supplies the body of the agent-panel rows.

## `setup`

```sh
agent-statusbar setup [claude|antigravity] \
  [--agent claude|antigravity | -a claude|antigravity] \
  [--refresh-interval N | --no-refresh] \
  [--padding N] \
  [--hide-vim-mode-indicator | --show-vim-mode-indicator] \
  [--agent-panel | --no-agent-panel] \
  [--stack-with-default | --no-stack-with-default] \
  [--replace-existing]
```

Stage the running compiled binary at `~/.local/share/agent-statusbar/bin/agent-statusbar` (atomically via a sibling temporary file and byte verification), then configure the selected agent (defaults to `antigravity` when omitted) to execute it by absolute path so neither depends on `PATH`.

- **Compiled binary required:** running `setup` from source (`bun src/main.ts setup`) refuses and exits 1 without touching any file. Build first (`bun run build`) and run `dist/agent-statusbar setup <agent>`.
- **Agent artifacts:**
  - `setup antigravity` updates `~/.gemini/antigravity-cli/settings.json` with `enabled: true` and stages the embedded `plugin.json` and bundled `agent-statusbar` skill into `~/.gemini/config/plugins/agent-statusbar/` (removing any retired copy in `~/.gemini/antigravity-cli/plugins/agent-statusbar/`).
  - `setup claude` updates `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`) and stages the agent-panel mod into `<claude-config-dir>/skills/agent-statusbar/` (or removes it under `--no-agent-panel`). New entries default to a 10 s refresh interval and hide Claude's native Vim indicator when the resolved layout draws the `vim` widget at every width.
- **Reruns:**
  - An existing agent-statusbar Claude entry keeps its `refreshInterval`, or its lack of one after `--no-refresh`, and its `padding`, unless a flag changes them. Its `hideVimModeIndicator` is rewritten on every run, from `--hide-vim-mode-indicator` or `--show-vim-mode-indicator`, else from the layout.
  - An existing agent-statusbar Antigravity entry keeps its `padding` and `stack_with_default` unless a flag changes them. Setup writes `enabled: true`, so it turns back on an entry switched off with `enabled: false`.
  - Antigravity has no refresh interval: `setup antigravity` adds none, and the refresh flags are Claude-only.
  - When nothing needs to change, setup writes nothing and says so: `Configuration already current in <path>` for the settings file, and `(already current)` after the staged binary and each staged plugin or mod directory.
- **Foreign entries:** setup refuses to overwrite a `statusLine` running another tool's command (exiting 1 with nothing written or staged) unless `--replace-existing` is passed. Before setup changes a settings file that does not yet hold agent-statusbar's own entry, it saves that file as `settings.json.bak`, replacing any earlier backup; a change to a file that already holds agent-statusbar's entry writes no backup, so `settings.json.bak` stays the last version that was not agent-statusbar's.
- **Read-only settings:** setup refuses a settings file it would change that has no owner write bit, or that is a symbolic link that does not resolve, exiting 1 with nothing written or staged. A read-only file that already holds what setup would write is left alone, and setup succeeds.
- **Flag ownership:** `--refresh-interval`, `--no-refresh`, `--hide-vim-mode-indicator`, `--show-vim-mode-indicator`, `--agent-panel`, and `--no-agent-panel` are Claude-only; `--stack-with-default` and `--no-stack-with-default` are Antigravity-only; `--padding` and `--replace-existing` apply to both. Passing another agent's flag exits 1 without modifying any file.
- **Claude Code padding:** Claude Code indents the status line by `--padding` columns on each side and does not report it, so rows are not narrowed to match. With a non-zero value, Claude Code can cut a full-width row with `…`.
- **One agent per run:** name the agent once, as the positional or with `--agent` or `-a`. Naming it again, even the same one, exits 1 with usage and writes nothing. Every other repeated flag is last-wins.

## `uninstall`

```sh
agent-statusbar uninstall
```

Remove agent-statusbar's own status-line entries from both agents' settings (preserving and naming any foreign entries), the staged binary, Antigravity's staged plugin files, Claude's staged agent-panel mod, and the default cache root.

Keeps every `.bak` file, any `AGENT_STATUSBAR_CACHE_DIR` override, and your `config.toml`. Takes no agent argument and works from source too. Leaves invalid or concurrently modified settings files untouched and exits 1.

## `config`

A bare `agent-statusbar config` runs `config show`.

### `config show`

```sh
agent-statusbar config show [--agent=<name>] [--default] [--raw]
```

Print the resolved configuration as round-trippable TOML — what the agent actually renders from. `--agent=` selects the scope (default `claude`), `--default` resolves against an empty document to show that agent's built-in defaults, and `--raw` prints the authored document as JSON, as it parses: comments and formatting are not kept.

### `config validate`

```sh
agent-statusbar config validate
```

Validate the configuration document, every agent scope, referenced presets, and custom theme files.

### `config presets`

```sh
agent-statusbar config presets
```

List built-in and custom preset names. A custom preset with no `layout.lines` lists the top-level keys it sets (or `no layout` when it sets none); an unreadable file is marked `unreadable`.

### `config init`

```sh
agent-statusbar config init [--preset=<name>] [--force]
```

Write a commented starter `config.toml` with `layout.preset` set to `<name>` (default `default`). Refuses an existing file (including a symlink) unless `--force` is passed, and never writes through a symlink.

### `config get`

```sh
agent-statusbar config get <key>
```

Read one authored dotted path from `config.toml` and print its value. A key the file does not set exits 1, even when the key has a default. When its first segment is a top-level configuration key, the error says the key is not set in the configuration file and names `config show`, which prints the resolved values. Otherwise (a first segment that is no top-level key, or an empty or reserved segment such as `a..b`) the error is `unknown config key`. Only the first segment is checked, so `layout.bogus` reads as not set.

## `doctor`

```sh
agent-statusbar doctor [--fix [claude|antigravity]]
```

Diagnose the authored configuration, both agents' settings, the staged binary, each agent's plugin or mod files, and the reading-store cache.

- **Settings checks:** dry-run each agent's repair plan without writing. Only a missing entry, or a change the repair would make to the entry's `command` (such as migrating Antigravity's legacy `statusline` form to `statusline antigravity`), `type`, or, on Antigravity, its `enabled`, counts as drift; a difference in any other key, such as `refreshInterval`, `padding` or `hideVimModeIndicator`, does not, and an entry that runs another command is a foreign entry. On Antigravity, an owned entry switched off with `enabled: false` is respected and reported `ok`. Foreign entries warn with the `--replace-existing` takeover remedy and are never overwritten by `--fix`.
- **Claude project precedence checks:** when user settings hold agent-statusbar's own `statusLine`, warns if a project `.claude/settings.json` or project-local `.claude/settings.local.json` shadows `statusLine` with another command, or if `disableAllHooks` turns the status line off: a value in `settings.local.json` decides, and without one a `true` in either user or project settings does.
- **Staged binary & artifacts:** when either agent (or a staged mod) runs agent-statusbar, checks the staged binary (missing or non-executable fails; differing bytes warn when running compiled; from source only existence and execute bit are checked), Antigravity's staged plugin files under `~/.gemini/config/plugins/agent-statusbar/` (and any leftover legacy files or non-removable obstacles under `~/.gemini/antigravity-cli/plugins/agent-statusbar/`), and Claude's staged agent-panel mod.
- **Repair (`--fix`):**
  - Without an agent name, repairs each agent that agent-statusbar is already set up for (its settings hold agent-statusbar's entry, or its staged mod or plugin files are present) whose settings check is fixable, stages a missing binary (never overwrites a stale one), restages fixable Antigravity plugin files, and sweeps dormant/orphaned entries from the default cache root. It never sets up an agent: with none set up it says so and names `setup`.
  - With an agent name (`claude` or `antigravity`), attempts that agent directly, setting it up when it is not.
  - Running `--fix` from source when the staged binary is missing sweeps the cache, refuses without modifying settings, and exits 1 with a build-first message.
- **Exit status:**
  - Without `--fix`, exits 1 on any `fail` and 0 when all checks pass or only warn.
  - With `--fix`, the status is the repair's, not the checks': exits 1 when it refuses from source, when an orphaned cache entry it tried to remove is still there, when the binary cannot be staged, when a repair keeps another tool's status line, when an agent's repair fails (its settings, or restaging Claude's agent-panel mod), or when restaging Antigravity's plugin files fails; otherwise 0, even when a check `--fix` cannot clear still fails.

## `legend`

```sh
agent-statusbar legend [--agent=claude|antigravity|both]
```

Print the status-line indicator legend in the theme, icon pack, and colour setting your configuration resolves to for Claude Code, Antigravity, or both (the default). Agents that resolve alike share one legend; agents that differ each get their own labelled section.

## `preview`

```sh
agent-statusbar preview [--agent=claude|antigravity|both] [--width=<columns>]
```

Render the HUD your configuration resolves to (the same `config.toml`, themes and presets `statusline` reads) at 60, 80, and 120 columns (or a single positive integer `--width`) for Claude Code, Antigravity, or both (the default), from deterministic synthetic fixtures. A preview writes no file, runs no command, starts no background refresh, and reads nothing from agent-statusbar's cache. With no configuration file it renders the shipped default HUD.

## `version`

```sh
agent-statusbar version
agent-statusbar -v
agent-statusbar --version
```

Print the CLI version.

## `help`

```sh
agent-statusbar help
agent-statusbar -h
agent-statusbar --help
agent-statusbar <command> --help
```

Print top-level or per-command usage on standard output and exit 0.
