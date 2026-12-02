---
name: agent-statusbar
description: Inspect, customize, diagnose, or preview the agent-statusbar status-line HUD for Antigravity or Claude Code.
disable-model-invocation: true
---

# agent-statusbar

Use these commands to work with the agent-statusbar status-line HUD.

## Read-only commands

These commands do not write to disk and may be run freely.

- `agent-statusbar doctor` — diagnose the configuration, each agent's status-line setup and the reading-store cache; exits 1 when a check fails.
- `agent-statusbar config show` — show the resolved configuration.
- `agent-statusbar config get <key>` — show a value the configuration file sets; a key it does not set is an error, so use `agent-statusbar config show` for resolved values.
- `agent-statusbar config validate` — validate the configuration; exits non-zero when it is invalid.
- `agent-statusbar config presets` — list the available presets.
- `agent-statusbar preview [--agent=claude|antigravity|both] [--width=<columns>]` — render a sample HUD; without a width, it renders 60, 80, and 120 columns.
- `agent-statusbar legend` — show the glyph and colour legend.
- `agent-statusbar version` — show the version.

## Commands that require confirmation

Each command below writes to disk. Confirm with the human before running any of them.

- `agent-statusbar doctor --fix [claude|antigravity]` — repair the settings of each agent agent-statusbar is set up for, or set up the one named, and sweep the cache.
- `agent-statusbar setup [claude|antigravity]` — stage this binary, write that agent's status-line settings, and stage its mod or plugin files (a **mod** is a Claude Code plugin whose code registers hooks, which Claude Code runs when its events happen; this one's hook supplies the body of the agent-panel rows).
- `agent-statusbar uninstall` — remove agent-statusbar's status-line entries from both agents' settings, the staged binary, the plugin files, the agent-panel mod and the cache.
- `agent-statusbar config init [--preset=<name>]` — write a starter configuration; it refuses to overwrite an existing one unless `--force` is also confirmed. Run `agent-statusbar config presets` for the names.

## Customizing the HUD

The HUD is drawn from one TOML document in which every key is optional. Customize it by editing that file: show the human the edit and confirm before saving. The next render reads the file, so nothing needs restarting.

1. Find the document: `agent-statusbar config validate` names its path. When it reports none, confirm, then run `agent-statusbar config init`, which writes a starter and prints where.
2. Make the smallest edit that gives the change asked for:
   - **One option of a widget already drawn**: a `[widgets.<type>]` table.
   - **Colours or icons**: the `[theme]` table. `name` picks a theme, a palette token beside it recolours everything drawn from that token, and `icons` picks an icon pack.
   - **A built-in arrangement**: `preset` under `[layout]`, from the names `agent-statusbar config presets` lists.
   - **Which widgets appear, and where**: `lines` under `[layout]`, in place of `preset`. Each inner array is one line, left to right; a widget is a bare name or a table of options, and each `spacer` takes a share of the row's spare width. `lines` replaces the whole grid, breakpoints included, so start from the `[layout]` that `agent-statusbar config show --agent=<agent>` prints.
   - **One agent only**: the same tables under `[agents.claude]` or `[agents.antigravity]`.
3. Run `agent-statusbar config validate`, then `agent-statusbar preview`. The edit is done when validate lists no finding and the preview draws the change. Validate accepts some option values it does not know, and the HUD then draws the default, so the preview is the proof. A widget is absent from the preview at a width whose grid leaves it out, in a row too narrow for it, and when the sample session has no data for it.

```toml
[theme]
name = "tokyo-night"
accent = "#ff9e64"
icons = "nerdfonts"

[widgets.context]
style = "compact"

[agents.claude.widgets.git]
fg = "palette.warning"

[agents.antigravity.layout]
lines = [
  ["model", { type = "cwd", depth = 2 }, "git", "spacer", "time"],
  ["context", "usage", "tools"],
]
```

Names no command lists:

- **Widgets on both agents**: `model`, `cwd`, `git`, `context`, `usage`, `execution_mode`, `vim`, `counters`, `time`, `tools`, `agents`, `session_name`, `agent_name`, `cache`, `auth`, `version`, `cost`, `flags`, `text`, `battery`, `system_load`, `host_info`, `separator`, `spacer`, `command`, `script`.
- **Widgets with data on Claude Code only**: `todos`, `skills`, `mcp`, `output_style`, `added_dirs`, `pr`, `worktree`, `repo`, `lines_changed`, `token_speed`, `compactions`.
- **Widgets with data on Antigravity only**: `agent_state`, `sandbox`, `tool_confirmation`.
- **Options every widget takes**: `fg`, `bg`, `bold`, `italic`, and `priority` (the lowest in a row is dropped first when the row is too narrow).
- **Colours**: `#rrggbb`, `palette.<token>`, or `theme.<slot>`.
- **Palette tokens**: `accent`, `muted`, `detail`, `success`, `warning`, `danger`, `info`, `surface`, `text`.
- **Themes**: `auto`, `agent-statusbar`, `classic`, `catppuccin-mocha`, `tokyo-night`, `dracula`, `nord`, `gruvbox`, `cyberpunk`, `minimal-mono`.
- **Icon packs**: `nerdfonts`, `unicode`, `emoji`, `ascii`, `none`.

Each widget's own options, the `text` widget's template fields, `command` and `script` widgets, Powerline caps, custom theme and preset files, and Claude Code's agent-panel rows are in <https://github.com/seferino-fernandez/agent-statusbar/blob/main/docs/configuration.md>.
