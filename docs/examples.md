# Examples & Showcase

Visual gallery of built-in presets, built-in themes, Powerline caps, icon packs, and custom layouts for `agent-statusbar`. Copy any snippet into `~/.config/agent-statusbar/config.toml` (or `$AGENT_STATUSBAR_CONFIG`), then validate and preview it with:

```sh
agent-statusbar config validate
agent-statusbar preview --width=120
```

> **Note on screenshots:** Built-in presets, built-in themes, and the responsive breakpoint example are captured directly from `agent-statusbar preview` (rendered in `JetBrainsMono Nerd Font`). The style comparisons and custom status bars that showcase live Git status, pull requests, worktrees, Vim mode, or shell commands are rendered through `agent-statusbar statusline` against a sample repository and synthetic session payload. See [`scripts/generate-examples.ts`](../scripts/generate-examples.ts) to regenerate any screenshot locally.

## Contents

- [Built-in Presets](#built-in-presets) — `default`, `minimal`, `powerline`, `dense`, `cyberpunk`
- [Built-in Themes](#built-in-themes) — `tokyo-night`, `catppuccin-mocha`, `gruvbox`, `nord`, `dracula`, `minimal-mono`
- [Powerline Caps & Icon Packs](#powerline-caps--icon-packs) — `slant`, `round`, `rect`, `invert_bg`, and all five icon packs
- [Creative Custom Status Bars](#creative-custom-status-bars) — eleven custom HUD builds pushing the declarative grammar to its limits

---

## Built-in Presets

Select any built-in preset with `layout.preset`. The shipped `default` preset is previewed in the [README](../README.md#preview) ([`docs/preview.png`](preview.png)); the remaining four built-in presets are shown below for both Antigravity and Claude Code at 120 columns.

### `minimal`

One compact row with model, directory, Git branch, context percentage, usage, and agent state separated by a flexible `spacer`.

![The minimal preset rendered for Antigravity and Claude Code at 120 columns](examples/preset-minimal.png)

```toml
[layout]
preset = "minimal"
```

### `powerline`

Two-row Powerline grid with slanted caps and the `nerdfonts` icon pack. Requires a patched Nerd Font.

![The powerline preset rendered for Antigravity and Claude Code at 120 columns](examples/preset-powerline.png)

```toml
[layout]
preset = "powerline"
```

### `dense`

Three-row dashboard packing deeper paths (`depth = 2`), execution mode, bars, local clock, workspace counters, and sandbox status.

![The dense preset rendered for Antigravity and Claude Code at 120 columns](examples/preset-dense.png)

```toml
[layout]
preset = "dense"
```

### `cyberpunk`

Two-row neon layout paired with the built-in `cyberpunk` theme and deep-violet segment backgrounds.

![The cyberpunk preset rendered for Antigravity and Claude Code at 120 columns](examples/preset-cyberpunk.png)

```toml
[layout]
preset = "cyberpunk"
```

---

## Built-in Themes

Every built-in theme can be paired with any preset or custom grid. Below, six contrasting palettes are shown on the default Claude Code layout over matching terminal backgrounds. The remaining built-in names are `agent-statusbar` (the default on truecolor terminals), `classic` (ANSI-16 fallback), and `cyberpunk` (shown above).

### `tokyo-night`

![The tokyo-night theme on the default Claude Code layout](examples/theme-tokyo-night.png)

```toml
[theme]
name = "tokyo-night"
```

### `catppuccin-mocha`

![The catppuccin-mocha theme on the default Claude Code layout](examples/theme-catppuccin-mocha.png)

```toml
[theme]
name = "catppuccin-mocha"
```

### `gruvbox`

![The gruvbox theme on the default Claude Code layout](examples/theme-gruvbox.png)

```toml
[theme]
name = "gruvbox"
```

### `nord`

![The nord theme on the default Claude Code layout](examples/theme-nord.png)

```toml
[theme]
name = "nord"
```

### `dracula`

![The dracula theme on the default Claude Code layout](examples/theme-dracula.png)

```toml
[theme]
name = "dracula"
```

### `minimal-mono`

ANSI-16 monochrome palette that keeps semantic status colors (progress bars, errors, running indicators) without relying on truecolor backgrounds.

![The minimal-mono theme on the default Claude Code layout](examples/theme-minimal-mono.png)

```toml
[theme]
name = "minimal-mono"
```

---

## Powerline Caps & Icon Packs

### Powerline Cap Styles & `invert_bg`

Powerline supports three cap shapes (`slant`, `round`, `rect`) plus `invert_bg = true`, which swaps each segment's foreground and background so colored text sits on a dark strip with thin inner strokes.

![Comparison of slant, round, rect, and invert_bg Powerline cap styles](examples/styles-powerline-caps.png)

```toml
separator = ""
powerline = { enabled = true, style = "slant", invert_bg = false } # try "round", "rect", or invert_bg = true

[theme]
name = "tokyo-night"
icons = "nerdfonts"

[layout]
lines = [
  [
    { type = "model", fg = "#1a1b26", bg = "#7aa2f7", bold = true, detail = false },
    { type = "cwd", fg = "#1a1b26", bg = "#e0af68" },
    { type = "git", fg = "#1a1b26", bg = "#bb9af7" },
    { type = "spacer", flex = true },
    { type = "context", style = "compact", bg = "#24283b" },
    { type = "cost", fg = "#1a1b26", bg = "#9ece6a", detail = false },
  ],
]
```

### Icon Packs

All five built-in icon packs (`nerdfonts`, `unicode`, `emoji`, `ascii`, `none`) on the exact same row. Individual glyphs can also be overridden on top of any pack under `[theme.glyphs]`.

![Comparison of all five built-in icon packs: nerdfonts, unicode, emoji, ascii, and none](examples/styles-icon-packs.png)

```toml
separator = " │ "

[theme]
name = "catppuccin-mocha"
icons = "nerdfonts" # nerdfonts, unicode (default), emoji, ascii, none

[layout]
lines = [["model", "cwd", "git", "execution_mode", { type = "context", style = "compact" }, "cost"]]
```

---

## Creative Custom Status Bars

Because `agent-statusbar` exposes literal `separator` segments, templated `text` fields with formatters, multi-spacer alignment, per-widget colors, custom `[theme.glyphs]`, Powerline cap geometries, per-agent scopes, responsive breakpoints, and `raw = true` shell commands, a single `config.toml` can look nothing like a conventional status line.

### 1. Mission Control Flight Deck

Frames a three-row aerospace instrument panel using Unicode box-drawing `separator` corners (`╭─`, `│`, `╰─`, `──╮`, `──╯`), uppercase `text` telemetry (`{model.short|upper}`, `HEADROOM {context.remaining_percent}%`), clock-formatted usage resets, and custom `[theme.glyphs]`.

![Mission Control Flight Deck custom HUD framed with box-drawing characters](examples/creative-cockpit.png)

<details>
<summary>config.toml</summary>

```toml
# Mission Control Flight Deck — framed with box-drawing separators and telemetry templates
separator = "  "

[theme]
accent = "#f5c542"
info = "#38bdf8"
success = "#34d399"
warning = "#fb923c"
danger = "#f43f5e"
muted = "#475569"
detail = "#94a3b8"
surface = "#111b33"
text = "#e2e8f0"
icons = "unicode"

[theme.glyphs]
model = "◈ "
cwd = "⌖ "
git = "⎇ "
execution_mode = "⚡ "
subagents = "△ "
tasks = "⚙ "
todos = "▣ "

[layout]
lines = [
  [
    { type = "separator", text = "╭─", fg = "#475569" },
    { type = "separator", text = "FLIGHT DECK", fg = "#f5c542", bold = true },
    { type = "text", template = " {model.short|upper} ", fg = "#0b1120", bg = "#f5c542", bold = true },
    { type = "text", template = "REPO {cwd.name} · {git.branch}{git.dirty}", fg = "#38bdf8" },
    { type = "spacer", flex = true },
    { type = "text", template = "HEADROOM {context.remaining_percent}%", fg = "#34d399", bold = true },
    { type = "separator", text = "──╮", fg = "#475569" },
  ],
  [
    { type = "separator", text = "│", fg = "#475569" },
    { type = "context", style = "bar", width = 14 },
    { type = "usage", style = "bar", width = 8, reset = "clock" },
    { type = "spacer", flex = true },
    { type = "cache", format = "hit_rate", scope = "session" },
    { type = "token_speed" },
    { type = "separator", text = "│", fg = "#475569" },
  ],
  [
    { type = "separator", text = "╰─", fg = "#475569" },
    { type = "tools", limit = 3 },
    { type = "spacer", flex = true },
    { type = "text", template = "SPEND {cost.usd} · ELAPSED {cost.duration}", fg = "#94a3b8" },
    { type = "separator", text = "──╯", fg = "#475569" },
  ],
]
```

</details>

### 2. Floating Pastel Pill Islands

Combines `powerline = { enabled = true, style = "round" }` with two `spacer`s on Row 1 to create three floating Waybar-style pill islands (left, centered bridge, right) plus alternating dark surface pills on Row 2 for prompt-cache warmth (`HOT`), diff stats, and throughput.

![Floating Pastel Pill Islands custom HUD using round Powerline caps](examples/creative-pill-islands.png)

<details>
<summary>config.toml</summary>

```toml
# Floating Pastel Pill Islands — round Powerline caps with 3-island spacer layout
separator = ""
powerline = { enabled = true, style = "round" }

[theme]
name = "catppuccin-mocha"
icons = "nerdfonts"

[layout]
lines = [
  [
    { type = "model", fg = "#1e1e2e", bg = "#cba6f7", bold = true, detail = false },
    { type = "execution_mode", fg = "#1e1e2e", bg = "#89dceb" },
    { type = "spacer", flex = true },
    { type = "cwd", fg = "#1e1e2e", bg = "#f9e2af" },
    { type = "git", stats = "both", fg = "#1e1e2e", bg = "#a6e3a1" },
    { type = "pr", fg = "#1e1e2e", bg = "#94e2d5" },
    { type = "spacer", flex = true },
    { type = "cost", fg = "#1e1e2e", bg = "#fab387", detail = false },
  ],
  [
    { type = "context", style = "bar", width = 12, bg = "#313244" },
    { type = "cache", format = "state", bg = "#45475a" },
    { type = "spacer", flex = true },
    { type = "lines_changed", bg = "#45475a" },
    { type = "token_speed", bg = "#313244" },
    { type = "usage", style = "text", bg = "#45475a" },
  ],
]
```

</details>

### 3. Amber Phosphor CRT Mainframe

A pure-ASCII monochrome amber palette overriding all nine palette tokens plus `[theme.slots]`, using `::` delimiters, uppercase `text` telemetry fields, `vim`, `time`, and host `system_load`. Works cleanly in any terminal with zero special fonts.

![Amber Phosphor CRT Mainframe custom HUD in pure ASCII monochrome](examples/creative-retro-crt.png)

<details>
<summary>config.toml</summary>

```toml
# Amber Phosphor CRT Mainframe — pure ASCII monochrome telemetry
separator = " :: "

[theme]
accent = "#ffd166"
info = "#ffb000"
success = "#ffb000"
warning = "#ff9e00"
danger = "#ff6b35"
muted = "#7a5200"
detail = "#cc8800"
surface = "#261906"
text = "#ffb000"
icons = "ascii"

[theme.slots]
model_badge = "#ffd166"
git_branch = "#ffbe3b"
cwd = "#ffb000"

[layout]
lines = [
  [
    { type = "text", template = " SYS:{model.short|upper} ", fg = "#120c04", bg = "#ffb000", bold = true },
    { type = "text", template = "DIR:/{cwd.name}", fg = "#ffd166" },
    { type = "text", template = "BR:{git.branch|upper}{git.dirty}", fg = "#ffbe3b" },
    { type = "spacer", flex = true },
    { type = "vim", fg = "#ffd166", bold = true },
    { type = "time", fg = "#cc8800" },
  ],
  [
    { type = "text", template = "MEM {context.percent}% ({context.tokens}/{context.size})", fg = "#ffb000" },
    { type = "usage", style = "text", reset = "countdown" },
    { type = "spacer", flex = true },
    { type = "text", template = "UP {cost.duration} // {cost.usd}", fg = "#cc8800" },
    { type = "system_load", fg = "#cc8800" },
  ],
]
```

</details>

### 4. Light-Paper Editorial Prose

Built specifically for light-background terminals: drops every glyph (`icons = "none"`, `icon = false`), swaps meters for a calm italic sentence powered by `text` templates, and pairs warm charcoal, sage, and ochre ink tones over parchment.

![Light-Paper Editorial Prose custom HUD rendered on a warm cream light terminal](examples/creative-editorial-light.png)

<details>
<summary>config.toml</summary>

```toml
# Light-Paper Editorial Prose — calm human sentence designed for light terminals
separator = "   ·   "

[theme]
accent = "#35588a"
info = "#2c6e75"
success = "#3a6b52"
warning = "#9c6b19"
danger = "#b85234"
muted = "#8a8175"
detail = "#6f675d"
surface = "#ede6d8"
text = "#2c2823"
icons = "none"

[layout]
lines = [
  [
    { type = "text", template = "Working with {model.short} on {git.branch}{git.dirty}", fg = "#2c2823", bold = true },
    { type = "text", template = "{context.percent}% context used ({context.remaining_percent}% headroom)", fg = "#6f675d", italic = true },
    { type = "spacer", flex = true },
    { type = "text", template = "{cost.usd} over {cost.duration}", fg = "#9c6b19", italic = true },
  ],
  [
    { type = "todos", icon = false, fg = "#3a6b52" },
    { type = "tools", icon = false, limit = 3 },
    { type = "spacer", flex = true },
    { type = "lines_changed", fg = "#6f675d" },
  ],
]
```

</details>

### 5. Swiss 3-Column Brutalist Grid

International Typographic Style: bold primary-color label stamps (`MODEL`, `WORKSPACE`, `MODE`, `CTX`, `QUOTA`, `COST`) authored via painted `separator` blocks, `detail = false` to flatten widgets into stark monochrome ink, and two `spacer`s per row locking everything into three crisp columns.

![Swiss 3-Column Brutalist Grid custom HUD with primary-color label stamps](examples/creative-swiss-grid.png)

<details>
<summary>config.toml</summary>

```toml
# Swiss 3-Column Brutalist Grid — inverted label stamps + dual-spacer alignment
separator = " "

[theme]
accent = "#e63946"
info = "#2b59c3"
success = "#2a9d8f"
warning = "#e9b44c"
danger = "#e63946"
muted = "#6c6c6c"
detail = "#a8a29e"
surface = "#262626"
text = "#f4f1ea"
icons = "none"

[layout]
lines = [
  [
    { type = "separator", text = " MODEL ", fg = "#f4f1ea", bg = "#e63946", bold = true },
    { type = "model", fg = "#f4f1ea", bold = true, detail = false },
    { type = "spacer", flex = true },
    { type = "separator", text = " WORKSPACE ", fg = "#f4f1ea", bg = "#2b59c3", bold = true },
    { type = "cwd", icon = false, fg = "#f4f1ea" },
    { type = "git", fg = "#e9b44c", bold = true },
    { type = "spacer", flex = true },
    { type = "separator", text = " MODE ", fg = "#141414", bg = "#f4f1ea", bold = true },
    { type = "vim", fg = "#f4f1ea" },
    { type = "flags", fg = "#e9b44c", bold = true },
  ],
  [
    { type = "separator", text = " CTX ", fg = "#141414", bg = "#e9b44c", bold = true },
    { type = "context", style = "bar", width = 14, detail = false },
    { type = "spacer", flex = true },
    { type = "separator", text = " QUOTA ", fg = "#f4f1ea", bg = "#262626", bold = true },
    { type = "usage", style = "text", detail = false },
    { type = "spacer", flex = true },
    { type = "separator", text = " COST ", fg = "#141414", bg = "#2a9d8f", bold = true },
    { type = "cost", fg = "#f4f1ea", detail = false },
  ],
]
```

</details>

### 6. Dual-Agent Split Personality

One `config.toml` that gives each agent its own visual identity: `[agents.antigravity]` renders a serene Sakura-and-Indigo Unicode layout with custom geometric glyphs (`◈`, `⌬`, `〰`), while `[agents.claude]` switches to an angled Tokyo Night Powerline Ops dashboard with `worktree`, `pr`, `cache`, `token_speed`, `lines_changed`, and `tools`.

![Dual-Agent Split Personality showing Antigravity in Sakura Zen and Claude Code in Tokyo Night Powerline](examples/creative-dual-agent.png)

<details>
<summary>config.toml</summary>

```toml
# Dual-Agent Split Personality — completely different HUDs for Claude Code vs Antigravity

[agents.claude]
separator = ""
powerline = { enabled = true, style = "slant" }

[agents.claude.theme]
name = "tokyo-night"
icons = "nerdfonts"

[agents.claude.layout]
lines = [
  [
    { type = "model", fg = "#1a1b26", bg = "#7aa2f7", bold = true, detail = false },
    { type = "worktree", fg = "#1a1b26", bg = "#bb9af7" },
    { type = "pr", fg = "#1a1b26", bg = "#9ece6a" },
    { type = "spacer", flex = true },
    { type = "cache", format = "hit_rate", scope = "session", bg = "#24283b" },
    { type = "token_speed", bg = "#292e42" },
    { type = "cost", fg = "#1a1b26", bg = "#e0af68", detail = false },
  ],
  [
    { type = "context", style = "bar", width = 12, bg = "#24283b" },
    { type = "lines_changed", bg = "#292e42" },
    { type = "spacer", flex = true },
    { type = "tools", limit = 3, bg = "#24283b" },
  ],
]

[agents.antigravity]
separator = "  ·  "
powerline = { enabled = false }

[agents.antigravity.theme]
accent = "#f4b8e4"
info = "#8caaee"
success = "#a6d189"
warning = "#e5c890"
danger = "#e78284"
muted = "#737994"
detail = "#a5adce"
surface = "#292c3c"
text = "#c6d0f5"
icons = "unicode"

[agents.antigravity.theme.glyphs]
model = "◈ "
cwd = "⌬ "
git = "〰 "
execution_mode = "✧ "
sandbox = "⛨ "
subagents = "△ "

[agents.antigravity.layout]
lines = [
  [
    { type = "model", bold = true },
    "cwd",
    "git",
    { type = "spacer", flex = true },
    "sandbox",
    "agent_state",
  ],
  [
    { type = "context", style = "bar", width = 10 },
    { type = "usage", style = "text", reset = "off" },
    { type = "spacer", flex = true },
    { type = "agents", style = "inline", limit = 1 },
  ],
]
```

</details>

### 7. Synthwave Outrun Slant Horizon

Steps four adjacent `slant` Powerline segments across a custom sunset gradient (deep berry `#9d174d` → hot pink `#db2777` → sunset orange `#f97316` → electric gold `#facc15`) over midnight-violet meter bars and a neon cyan `flags` badge.

![Synthwave Outrun Slant Horizon custom HUD with a sunset Powerline gradient](examples/creative-outrun-slant.png)

<details>
<summary>config.toml</summary>

```toml
# Synthwave Outrun Slant Horizon — multi-stop sunset gradient via Powerline slant caps
separator = ""
powerline = { enabled = true, style = "slant" }

[theme]
name = "cyberpunk"
icons = "nerdfonts"

[layout]
lines = [
  [
    { type = "model", fg = "#ffffff", bg = "#9d174d", bold = true, detail = false },
    { type = "cwd", fg = "#ffffff", bg = "#db2777", bold = true },
    { type = "git", fg = "#120824", bg = "#f97316", bold = true },
    { type = "pr", fg = "#120824", bg = "#facc15", bold = true },
    { type = "spacer", flex = true },
    { type = "flags", fg = "#120824", bg = "#22d3ee", bold = true },
  ],
  [
    { type = "context", style = "bar", width = 12, bg = "#24144a" },
    { type = "usage", style = "bar", width = 8, bg = "#3b1d6e" },
    { type = "spacer", flex = true },
    { type = "lines_changed", bg = "#24144a" },
    { type = "cost", fg = "#120824", bg = "#f472b6", bold = true, detail = false },
  ],
]
```

</details>

### 8. Live Shell Signals (`command` & ANSI `script`)

Extends the HUD beyond built-in widgets using `command` (showing the latest commit hash and subject, truncated cleanly with `width = 36`) and two `script` widgets with `raw = true` to preserve custom truecolor SGR escape codes — painting a multi-color micro-sparkline and live Bun runtime badge. Each widget sets `interval` so refreshes run in the background without blocking the status line (a cold start renders empty until the first refresh lands). If you prefer blocking inline execution on every render instead of the cache, replace `interval` with `timeout_ms` — `config validate` warns if both are set on the same widget.

![Live Shell Signals custom HUD with git commit summary, truecolor ANSI sparkline, and Bun version badge](examples/creative-shell-signals.png)

<details>
<summary>config.toml</summary>

```toml
# Live Shell Signals — native widgets paired with `command` and ANSI `script` (`raw = true`)
separator = " │ "

[theme]
name = "tokyo-night"
icons = "nerdfonts"

[layout]
lines = [
  [
    { type = "model", bold = true },
    { type = "git", stats = "ahead_behind" },
    { type = "command", command = "git", args = [
      "log",
      "-1",
      "--format=%h %s",
    ], width = 36, interval = 5, fg = "palette.detail" },
    { type = "spacer", flex = true },
    { type = "script", script = "printf '\\033[38;2;158;206;106m▁▂▃\\033[38;2;224;175;104m▅▆\\033[38;2;247;118;142m▇\\033[38;2;125;207;255m▄▂\\033[0m'", raw = true, interval = 10 },
    { type = "script", script = "printf '\\033[38;2;187;154;247m⚡ bun %s\\033[0m' \"$(bun --version)\"", raw = true, interval = 60 },
  ],
  [
    { type = "context", style = "bar", width = 12 },
    { type = "usage", style = "text" },
    { type = "spacer", flex = true },
    { type = "cache", format = "hit_rate", scope = "session" },
    "cost",
  ],
]
```

</details>

### 9. Responsive Breakpoint Morph (60 / 80 / 120 Columns)

One layout that adapts smoothly across terminal widths using two `[[layout.breakpoints]]` and `priority` drop-order weights: a single-row survival strip below 80 columns, a balanced two-row studio HUD at 80–119 columns, and a full four-row command center at 120 columns and up. Captured directly with `agent-statusbar preview --agent=claude`.

![Responsive Breakpoint Morph showing one config adapting across 60, 80, and 120 columns](examples/creative-responsive-morph.png)

<details>
<summary>config.toml</summary>

```toml
# Responsive Breakpoint Morph — 1-line survival strip -> 2-line studio -> 4-line command center
separator = " │ "

[theme]
name = "tokyo-night"
icons = "nerdfonts"

[layout]
lines = [
  [
    { type = "model", priority = 10 },
    { type = "cwd", depth = 1, priority = 8 },
    { type = "spacer", flex = true },
    { type = "context", style = "compact", priority = 9 },
    { type = "cost", format = "money", priority = 5 },
  ],
]

[[layout.breakpoints]]
min_width = 80
lines = [
  [
    "model",
    { type = "cwd", depth = 1 },
    "execution_mode",
    { type = "spacer", flex = true },
    "cost",
  ],
  [{ type = "context", style = "bar", width = 10 }, { type = "usage", style = "text" }],
]

[[layout.breakpoints]]
min_width = 120
lines = [
  [
    "model",
    { type = "cwd", depth = 1 },
    "session_name",
    "execution_mode",
    { type = "spacer", flex = true },
    "flags",
    "cost",
  ],
  [
    { type = "context", style = "bar", width = 10 },
    { type = "usage", style = "text" },
    { type = "spacer", flex = true },
    { type = "cache", format = "hit_rate", scope = "session" },
    "token_speed",
    "lines_changed",
  ],
  [{ type = "tools", limit = 4 }],
  [{ type = "agents", style = "inline", limit = 1 }, { type = "spacer", flex = true }, "todos"],
]
```

</details>

### 10. Chafa Pixel-Art Avatar HUD (`chafa --format symbols`, `raw = true`, `trim = false`)

Pins a 4-row truecolor pixel-art mascot rendered by [`chafa`](https://hpjansson.org/chafa/) on the left of a four-row Claude Code HUD. Because each `command`/`script` widget collapses its output onto one row, a tiny cached `.sh` helper slices the `16×4` `chafa` output into rows `1`–`4`. Setting `raw = true` preserves truecolor SGR escapes, and `trim = false` keeps transparent leading and trailing spaces intact so every row stays locked to 16 columns.

> **Why `--format symbols`?** `agent-statusbar` measures every cell in terminal columns and intentionally strips graphics-protocol control strings — Kitty (`ESC _`), Sixel (`ESC P`), and iTerm2 (`ESC ] 1337`) — so they cannot corrupt row widths. `--format symbols --colors full --symbols vhalf` renders using standard Unicode half-blocks (`▀`/`▄`) and 24-bit SGR escapes, which work cleanly in every truecolor terminal.

![Chafa Pixel-Art Avatar HUD showing a 4-row truecolor half-block robot mascot beside native Claude Code widgets](examples/creative-chafa-avatar.png)

<details>
<summary>config.toml</summary>

```toml
# Chafa Pixel-Art Avatar HUD — 4-row truecolor sprite via `chafa --format symbols` (`raw = true, trim = false`)
separator = "  "

[theme]
name = "tokyo-night"
icons = "nerdfonts"

[layout]
lines = [
  [
    { type = "script", script = "~/.config/agent-statusbar/scripts/chafa-row.sh", args = [
      "1",
    ], raw = true, trim = false, interval = 3600, priority = 100 },
    { type = "separator", text = "│", fg = "#3b4261", priority = 100 },
    { type = "model", fg = "#05d9e8", bold = true },
    { type = "cwd", fg = "#b967ff" },
    { type = "git", stats = "both", fg = "#9ece6a" },
    { type = "spacer", flex = true },
    { type = "vim", fg = "#0f111a", bg = "#05d9e8", bold = true },
  ],
  [
    { type = "script", script = "~/.config/agent-statusbar/scripts/chafa-row.sh", args = [
      "2",
    ], raw = true, trim = false, interval = 3600, priority = 100 },
    { type = "separator", text = "│", fg = "#3b4261", priority = 100 },
    { type = "context", style = "bar", width = 12 },
    { type = "usage", style = "text", reset = "off" },
    { type = "spacer", flex = true },
    { type = "cost", fg = "#f9c80e" },
    "lines_changed",
  ],
  [
    { type = "script", script = "~/.config/agent-statusbar/scripts/chafa-row.sh", args = [
      "3",
    ], raw = true, trim = false, interval = 3600, priority = 100 },
    { type = "separator", text = "│", fg = "#3b4261", priority = 100 },
    { type = "tools", limit = 4 },
    { type = "spacer", flex = true },
    { type = "cache", format = "hit_rate", scope = "session" },
    "token_speed",
  ],
  [
    { type = "script", script = "~/.config/agent-statusbar/scripts/chafa-row.sh", args = [
      "4",
    ], raw = true, trim = false, interval = 3600, priority = 100 },
    { type = "separator", text = "│", fg = "#3b4261", priority = 100 },
    { type = "agents", style = "inline", limit = 1 },
    { type = "spacer", flex = true },
    "pr",
  ],
]
```

</details>

<details>
<summary>Helper script: ~/.config/agent-statusbar/scripts/chafa-row.sh</summary>

Save this executable script (`chmod +x`) and drop any PNG/WebP/JPEG at `~/.config/agent-statusbar/avatar.png` (requires `chafa`):

```sh
#!/usr/bin/env bash
set -euo pipefail
ROW="${1:-1}"
IMG="${2:-$HOME/.config/agent-statusbar/avatar.png}"
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/agent-statusbar-avatar.ansi"
if [[ ! -f "$CACHE" || "$IMG" -nt "$CACHE" ]]; then
  mkdir -p "$(dirname "$CACHE")"
  TMP="$CACHE.$$"
  trap 'rm -f "$TMP"' EXIT
  chafa --format symbols --colors full --symbols vhalf --dither none --size 16x4 "$IMG" > "$TMP"
  mv -f "$TMP" "$CACHE"
fi
sed -n "${ROW}p" "$CACHE"
```

</details>

### 11. JSON Pipeline & `.sh` Telemetry HUD (`macmon pipe | jq` + ANSI `.sh` Gauge)

Combines two shell-integration patterns in one non-blocking HUD: Row 1 invokes an executable `.sh` script (`raw = true`) that parses live JSON with `jq`, picks dynamic thermal colors, and renders a 10-cell RAM gauge bar; Row 2 pipes one-shot JSON directly into `jq` inside an inline `script` widget.

> **Platform note (macOS / Apple Silicon):** This example uses [`macmon`](https://github.com/vladkens/macmon) (`brew install macmon jq`) in one-shot `pipe -s 1` mode — full-screen interactive TUIs cannot run inside a status line because `command`/`script` captures stdout once and strips cursor-control escapes. The exact same `script` (`<cli> | jq -r '...'`) and `.sh` helper pattern works on any OS with any JSON CLI (`gh pr view --json ... | jq`, `kubectl get ... -o json | jq`, `sensors -j | jq`, or `curl -s ... | jq`).

![JSON Pipeline and shell telemetry HUD displaying Apple Silicon temperatures, wattage, RAM gauge, core utilization, and Claude Code widgets](examples/creative-macmon-jq.png)

<details>
<summary>config.toml</summary>

```toml
# JSON Pipeline & .sh Telemetry HUD — macOS Apple Silicon (`macmon pipe | jq` + `.sh` ANSI gauge)
separator = "  "

[theme]
name = "tokyo-night"
icons = "nerdfonts"

[layout]
lines = [
  [
    { type = "script", script = "~/.config/agent-statusbar/scripts/macmon-hud.sh", raw = true, interval = 5 },
  ],
  [
    { type = "script", script = '''macmon pipe -s 1 -i 100 2>/dev/null | jq -r '"P-cores " + ((.pcpu_active_ratio * 100 | round) | tostring) + "%  E-cores " + ((.ecpu_active_ratio * 100 | round) | tostring) + "%  GPU " + ((.gpu_active_ratio * 100 | round) | tostring) + "%  Bat " + (.battery_percent | tostring) + "%"' ''', fg = "#7dcfff", interval = 5 },
    { type = "spacer", flex = true },
    { type = "time", fg = "#7aa2f7" },
  ],
  [
    { type = "model", fg = "#bb9af7", bold = true },
    { type = "cwd", fg = "#7aa2f7" },
    { type = "git", stats = "ahead_behind", fg = "#9ece6a" },
    { type = "spacer", flex = true },
    { type = "context", style = "bar", width = 10 },
    { type = "cost", format = "money", fg = "#e0af68" },
    "lines_changed",
  ],
]
```

</details>

<details>
<summary>Helper script: ~/.config/agent-statusbar/scripts/macmon-hud.sh</summary>

Save this executable script (`chmod +x`; requires `macmon` and `jq` on macOS Apple Silicon):

```sh
#!/usr/bin/env bash
set -euo pipefail
JSON="$(macmon pipe -s 1 -i 100 --soc-info 2>/dev/null)"
CHIP="$(printf '%s' "$JSON" | jq -r '.soc.chip_name')"
CPU_T="$(printf '%s' "$JSON" | jq -r '.temp.cpu_temp_avg | round')"
GPU_T="$(printf '%s' "$JSON" | jq -r '.temp.gpu_temp_avg | round')"
PWR="$(printf '%s' "$JSON" | jq -r '(.all_power * 10 | round) / 10')"
SYS="$(printf '%s' "$JSON" | jq -r '(.sys_power * 10 | round) / 10')"
RAM_USED="$(printf '%s' "$JSON" | jq -r '(.memory.ram_usage / 1073741824 * 10 | round) / 10')"
RAM_TOT="$(printf '%s' "$JSON" | jq -r '(.memory.ram_total / 1073741824 | round)')"
RAM_PCT="$(printf '%s' "$JSON" | jq -r '(.memory.ram_usage / .memory.ram_total * 100 | round)')"

FILLED=$(( (RAM_PCT + 5) / 10 ))
EMPTY=$(( 10 - FILLED ))
BAR=""
for ((i=0; i<FILLED; i++)); do BAR+="█"; done
for ((i=0; i<EMPTY; i++)); do BAR+="░"; done

if (( CPU_T >= 75 )); then TCOL="38;2;247;118;142"
elif (( CPU_T >= 55 )); then TCOL="38;2;224;175;104"
else TCOL="38;2;158;206;106"; fi

printf '\033[1;38;2;15;17;26;48;2;5;217;232m  %s \033[0m  \033[%sm CPU %s°C\033[0m · \033[38;2;125;207;255mGPU %s°C\033[0m  \033[38;2;249;200;14m⚡ %sW SoC (%sW sys)\033[0m  \033[38;2;185;103;255mRAM %s/%sG [%s]\033[0m' \
  "$CHIP" "$TCOL" "$CPU_T" "$GPU_T" "$PWR" "$SYS" "$RAM_USED" "$RAM_TOT" "$BAR"
```

</details>
