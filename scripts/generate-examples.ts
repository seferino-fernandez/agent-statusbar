#!/usr/bin/env bun
/**
 * Generates the example screenshots in `docs/examples/` using VHS and the compiled
 * `dist/agent-statusbar` binary.
 *
 * Run from the repository root after `bun run build`:
 *   bun scripts/generate-examples.ts                # regenerate every screenshot
 *   bun scripts/generate-examples.ts creative-crt   # regenerate matching id(s) only
 *
 * Every example's TOML configuration is validated through `agent-statusbar config validate`
 * before VHS captures it, so a broken or warning-producing example stops generation immediately.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

/** How an example screenshot is rendered. */
type ExampleRenderMode =
  | {
      readonly kind: "preview";
      readonly agent: "both" | "claude" | "antigravity";
      readonly width?: number;
    }
  | {
      readonly kind: "statusline";
      readonly agent: "claude" | "antigravity" | "both";
      readonly width: number;
    }
  | {
      readonly kind: "stack";
      readonly width: number;
      readonly entries: ReadonlyArray<{
        readonly label: string;
        readonly config: string;
      }>;
    };

/** Either a built-in VHS theme name or an inline VHS JSON theme object. */
type VhsTheme =
  | string
  | {
      readonly name: string;
      readonly background: string;
      readonly foreground: string;
      readonly black: string;
      readonly red: string;
      readonly green: string;
      readonly yellow: string;
      readonly blue: string;
      readonly magenta: string;
      readonly cyan: string;
      readonly white: string;
      readonly brightBlack: string;
      readonly brightRed: string;
      readonly brightGreen: string;
      readonly brightYellow: string;
      readonly brightBlue: string;
      readonly brightMagenta: string;
      readonly brightCyan: string;
      readonly brightWhite: string;
    };

/** Declarative specification for one generated example screenshot. */
interface ExampleSpec {
  readonly id: string;
  readonly imagePath: string;
  readonly vhsTheme: VhsTheme;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly mode: ExampleRenderMode;
  /** The primary TOML configuration validated and rendered (empty for multi-entry stacks). */
  readonly config?: string;
  /** Pre-warm cached `command`/`script` readings before VHS captures the frame. */
  readonly warmCache?: boolean;
  /** Optional VHS `Set LineHeight` override (e.g. `1.0` so half-block pixel art stitches cleanly). */
  readonly lineHeight?: number;
}

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const BINARY_PATH = path.join(REPO_ROOT, "dist", "agent-statusbar");
const EXAMPLES_DIR = path.join(REPO_ROOT, "docs", "examples");

const DARK_NEUTRAL_THEME: VhsTheme = {
  name: "AgentStatusbarDark",
  background: "#161922",
  foreground: "#d8dee9",
  black: "#1d202b",
  red: "#e06c75",
  green: "#98c379",
  yellow: "#e5c07b",
  blue: "#61afef",
  magenta: "#c678dd",
  cyan: "#56b6c2",
  white: "#d8dee9",
  brightBlack: "#5c6370",
  brightRed: "#f07178",
  brightGreen: "#a6e3a1",
  brightYellow: "#f9e2af",
  brightBlue: "#7aa2f7",
  brightMagenta: "#cba6f7",
  brightCyan: "#89dceb",
  brightWhite: "#eceff4",
};

const CYBERPUNK_BG_THEME: VhsTheme = {
  ...DARK_NEUTRAL_THEME,
  name: "CyberpunkBackdrop",
  background: "#0d0719",
  foreground: "#f4f0ff",
};

const MONO_BG_THEME: VhsTheme = {
  ...DARK_NEUTRAL_THEME,
  name: "MinimalMonoBackdrop",
  background: "#121214",
  foreground: "#e4e4e7",
};

const COCKPIT_THEME: VhsTheme = {
  ...DARK_NEUTRAL_THEME,
  name: "FlightDeckBackdrop",
  background: "#0b1120",
  foreground: "#e2e8f0",
};

const CRT_AMBER_THEME: VhsTheme = {
  name: "AmberCRT",
  background: "#120c04",
  foreground: "#ffb000",
  black: "#120c04",
  red: "#ff6b35",
  green: "#ffb000",
  yellow: "#ffd166",
  blue: "#cc8800",
  magenta: "#e09f3e",
  cyan: "#ffbe3b",
  white: "#ffe099",
  brightBlack: "#6b4700",
  brightRed: "#ff8552",
  brightGreen: "#ffc947",
  brightYellow: "#ffe28a",
  brightBlue: "#e09f3e",
  brightMagenta: "#f4a261",
  brightCyan: "#ffd166",
  brightWhite: "#fff1cc",
};

const EDITORIAL_LIGHT_THEME: VhsTheme = {
  name: "EditorialPaper",
  background: "#faf6ee",
  foreground: "#2c2823",
  black: "#2c2823",
  red: "#b85234",
  green: "#3a6b52",
  yellow: "#9c6b19",
  blue: "#35588a",
  magenta: "#7e4a7c",
  cyan: "#2c6e75",
  white: "#e9e2d4",
  brightBlack: "#7a7267",
  brightRed: "#cf5c3c",
  brightGreen: "#477f62",
  brightYellow: "#b88224",
  brightBlue: "#456da6",
  brightMagenta: "#945b92",
  brightCyan: "#38858d",
  brightWhite: "#faf6ee",
};

const SWISS_THEME: VhsTheme = {
  ...DARK_NEUTRAL_THEME,
  name: "SwissCharcoal",
  background: "#141414",
  foreground: "#f4f1ea",
};

const OUTRUN_THEME: VhsTheme = {
  ...DARK_NEUTRAL_THEME,
  name: "OutrunMidnight",
  background: "#120824",
  foreground: "#f5e6ff",
};

const OBSIDIAN_THEME: VhsTheme = {
  ...DARK_NEUTRAL_THEME,
  name: "ObsidianSignals",
  background: "#11151c",
  foreground: "#dde5ef",
};

const AVATAR_HUD_THEME: VhsTheme = {
  ...DARK_NEUTRAL_THEME,
  name: "AvatarMidnight",
  background: "#0f111a",
  foreground: "#c0caf5",
};

const MINIMAL_PRESET_CONFIG = `[layout]
preset = "minimal"
`;

const POWERLINE_PRESET_CONFIG = `[layout]
preset = "powerline"
`;

const DENSE_PRESET_CONFIG = `[layout]
preset = "dense"
`;

const CYBERPUNK_PRESET_CONFIG = `[layout]
preset = "cyberpunk"
`;

function themePreviewConfig(name: string): string {
  return `[theme]
name = "${name}"
`;
}

function powerlineCapConfig(style: "slant" | "round" | "rect", invertBg = false): string {
  return `separator = ""
powerline = { enabled = true, style = "${style}", invert_bg = ${String(invertBg)} }

[theme]
name = "tokyo-night"
icons = "nerdfonts"

[layout]
lines = [[
  { type = "model", fg = "#1a1b26", bg = "#7aa2f7", bold = true, detail = false },
  { type = "cwd", fg = "#1a1b26", bg = "#e0af68" },
  { type = "git", fg = "#1a1b26", bg = "#bb9af7" },
  { type = "spacer", flex = true },
  { type = "context", style = "compact", bg = "#24283b" },
  { type = "cost", fg = "#1a1b26", bg = "#9ece6a", detail = false },
]]
`;
}

function iconPackConfig(pack: "nerdfonts" | "unicode" | "emoji" | "ascii" | "none"): string {
  return `separator = " │ "

[theme]
name = "catppuccin-mocha"
icons = "${pack}"

[layout]
lines = [[
  "model",
  "cwd",
  "git",
  "execution_mode",
  { type = "context", style = "compact" },
  "cost",
]]
`;
}

const CREATIVE_COCKPIT_CONFIG = `# Mission Control Flight Deck — framed with box-drawing separators and telemetry templates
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
`;

const CREATIVE_PILL_ISLANDS_CONFIG = `# Floating Pastel Pill Islands — round Powerline caps with 3-island spacer layout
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
`;

const CREATIVE_RETRO_CRT_CONFIG = `# Amber Phosphor CRT Mainframe — pure ASCII monochrome telemetry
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
`;

const CREATIVE_EDITORIAL_LIGHT_CONFIG = `# Light-Paper Editorial Prose — calm human sentence designed for light terminals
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
`;

const CREATIVE_SWISS_GRID_CONFIG = `# Swiss 3-Column Brutalist Grid — inverted label stamps + dual-spacer alignment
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
`;

const CREATIVE_DUAL_AGENT_CONFIG = `# Dual-Agent Split Personality — completely different HUDs for Claude Code vs Antigravity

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
`;

const CREATIVE_OUTRUN_SLANT_CONFIG = `# Synthwave Outrun Slant Horizon — multi-stop sunset gradient via Powerline slant caps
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
`;

const CREATIVE_SHELL_SIGNALS_CONFIG = `# Live Shell Signals — native widgets paired with \`command\` and ANSI \`script\` (\`raw = true\`)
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
    { type = "script", script = "printf '\\\\033[38;2;158;206;106m▁▂▃\\\\033[38;2;224;175;104m▅▆\\\\033[38;2;247;118;142m▇\\\\033[38;2;125;207;255m▄▂\\\\033[0m'", raw = true, interval = 10 },
    { type = "script", script = "printf '\\\\033[38;2;187;154;247m⚡ bun %s\\\\033[0m' \\"$(bun --version)\\"", raw = true, interval = 60 },
  ],
  [
    { type = "context", style = "bar", width = 12 },
    { type = "usage", style = "text" },
    { type = "spacer", flex = true },
    { type = "cache", format = "hit_rate", scope = "session" },
    "cost",
  ],
]
`;

const CREATIVE_CHAFA_AVATAR_CONFIG = `# Chafa Pixel-Art Avatar HUD — 4-row truecolor sprite via \`chafa --format symbols\` (\`raw = true, trim = false\`)
separator = "  "

[theme]
name = "tokyo-night"
icons = "nerdfonts"

[layout]
lines = [
  [
    { type = "script", script = "~/.config/agent-statusbar/scripts/chafa-row.sh", args = ["1"], raw = true, trim = false, interval = 3600, priority = 100 },
    { type = "separator", text = "│", fg = "#3b4261", priority = 100 },
    { type = "model", fg = "#05d9e8", bold = true },
    { type = "cwd", fg = "#b967ff" },
    { type = "git", stats = "both", fg = "#9ece6a" },
    { type = "spacer", flex = true },
    { type = "vim", fg = "#0f111a", bg = "#05d9e8", bold = true },
  ],
  [
    { type = "script", script = "~/.config/agent-statusbar/scripts/chafa-row.sh", args = ["2"], raw = true, trim = false, interval = 3600, priority = 100 },
    { type = "separator", text = "│", fg = "#3b4261", priority = 100 },
    { type = "context", style = "bar", width = 12 },
    { type = "usage", style = "text", reset = "off" },
    { type = "spacer", flex = true },
    { type = "cost", fg = "#f9c80e" },
    "lines_changed",
  ],
  [
    { type = "script", script = "~/.config/agent-statusbar/scripts/chafa-row.sh", args = ["3"], raw = true, trim = false, interval = 3600, priority = 100 },
    { type = "separator", text = "│", fg = "#3b4261", priority = 100 },
    { type = "tools", limit = 4 },
    { type = "spacer", flex = true },
    { type = "cache", format = "hit_rate", scope = "session" },
    "token_speed",
  ],
  [
    { type = "script", script = "~/.config/agent-statusbar/scripts/chafa-row.sh", args = ["4"], raw = true, trim = false, interval = 3600, priority = 100 },
    { type = "separator", text = "│", fg = "#3b4261", priority = 100 },
    { type = "agents", style = "inline", limit = 1 },
    { type = "spacer", flex = true },
    "pr",
  ],
]
`;

const CREATIVE_MACMON_JQ_CONFIG = `# JSON Pipeline & .sh Telemetry HUD — macOS Apple Silicon (\`macmon pipe | jq\` + \`.sh\` ANSI gauge)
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
`;

const CHAFA_ROW_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail
ROW="\${1:-1}"
IMG="\${2:-$HOME/.config/agent-statusbar/avatar.png}"
CACHE="\${XDG_CACHE_HOME:-$HOME/.cache}/agent-statusbar-avatar.ansi"
if [[ ! -f "$CACHE" || "$IMG" -nt "$CACHE" ]]; then
  mkdir -p "$(dirname "$CACHE")"
  TMP="$CACHE.$$"
  trap 'rm -f "$TMP"' EXIT
  chafa --format symbols --colors full --symbols vhalf --dither none --size 16x4 "$IMG" > "$TMP"
  mv -f "$TMP" "$CACHE"
fi
sed -n "\${ROW}p" "$CACHE"
`;

const MACMON_HUD_SCRIPT = `#!/usr/bin/env bash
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

printf '\\033[1;38;2;15;17;26;48;2;5;217;232m  %s \\033[0m  \\033[%sm CPU %s°C\\033[0m · \\033[38;2;125;207;255mGPU %s°C\\033[0m  \\033[38;2;249;200;14m⚡ %sW SoC (%sW sys)\\033[0m  \\033[38;2;185;103;255mRAM %s/%sG [%s]\\033[0m' \\
  "$CHIP" "$TCOL" "$CPU_T" "$GPU_T" "$PWR" "$SYS" "$RAM_USED" "$RAM_TOT" "$BAR"
`;

/** Helper scripts installed under `~/.config/agent-statusbar/scripts` and documented in `docs/examples.md`. */
export const HELPER_SCRIPTS = {
  "chafa-row.sh": CHAFA_ROW_SCRIPT,
  "macmon-hud.sh": MACMON_HUD_SCRIPT,
} as const satisfies Readonly<Record<string, string>>;

/** Deterministic Apple Silicon sample used as a fallback when `macmon` is not installed. */
const MACMON_STUB_JSON = JSON.stringify({
  soc: { chip_name: "Apple M4 Max" },
  temp: { cpu_temp_avg: 48.2, gpu_temp_avg: 43.7 },
  all_power: 8.4,
  sys_power: 14.2,
  memory: { ram_usage: 28_776_280_883, ram_total: 68_719_476_736 },
  pcpu_active_ratio: 0.24,
  ecpu_active_ratio: 0.36,
  gpu_active_ratio: 0.18,
  battery_percent: 92,
});

const CREATIVE_RESPONSIVE_MORPH_CONFIG = `# Responsive Breakpoint Morph — 1-line survival strip -> 2-line studio -> 4-line command center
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
  ["model", { type = "cwd", depth = 1 }, "execution_mode", { type = "spacer", flex = true }, "cost"],
  [{ type = "context", style = "bar", width = 10 }, { type = "usage", style = "text" }],
]

[[layout.breakpoints]]
min_width = 120
lines = [
  ["model", { type = "cwd", depth = 1 }, "session_name", "execution_mode", { type = "spacer", flex = true }, "flags", "cost"],
  [{ type = "context", style = "bar", width = 10 }, { type = "usage", style = "text" }, { type = "spacer", flex = true }, { type = "cache", format = "hit_rate", scope = "session" }, "token_speed", "lines_changed"],
  [{ type = "tools", limit = 4 }],
  [{ type = "agents", style = "inline", limit = 1 }, { type = "spacer", flex = true }, "todos"],
]
`;

/** Complete manifest of every screenshot generated for `docs/examples.md`. */
export const EXAMPLE_SPECS: ReadonlyArray<ExampleSpec> = [
  // Section 1: Built-in Presets (both Antigravity & Claude Code via `preview --width=120`)
  {
    id: "preset-minimal",
    imagePath: "docs/examples/preset-minimal.png",
    vhsTheme: DARK_NEUTRAL_THEME,
    widthPx: 1380,
    heightPx: 270,
    mode: { kind: "preview", agent: "both", width: 120 },
    config: MINIMAL_PRESET_CONFIG,
  },
  {
    id: "preset-powerline",
    imagePath: "docs/examples/preset-powerline.png",
    vhsTheme: DARK_NEUTRAL_THEME,
    widthPx: 1380,
    heightPx: 320,
    mode: { kind: "preview", agent: "both", width: 120 },
    config: POWERLINE_PRESET_CONFIG,
  },
  {
    id: "preset-dense",
    imagePath: "docs/examples/preset-dense.png",
    vhsTheme: DARK_NEUTRAL_THEME,
    widthPx: 1380,
    heightPx: 370,
    mode: { kind: "preview", agent: "both", width: 120 },
    config: DENSE_PRESET_CONFIG,
  },
  {
    id: "preset-cyberpunk",
    imagePath: "docs/examples/preset-cyberpunk.png",
    vhsTheme: CYBERPUNK_BG_THEME,
    widthPx: 1380,
    heightPx: 320,
    mode: { kind: "preview", agent: "both", width: 120 },
    config: CYBERPUNK_PRESET_CONFIG,
  },

  // Section 2: Built-in Themes (tight Claude Code view on matching terminal backdrops)
  {
    id: "theme-tokyo-night",
    imagePath: "docs/examples/theme-tokyo-night.png",
    vhsTheme: "TokyoNight",
    widthPx: 1380,
    heightPx: 300,
    mode: { kind: "preview", agent: "claude", width: 120 },
    config: themePreviewConfig("tokyo-night"),
  },
  {
    id: "theme-catppuccin-mocha",
    imagePath: "docs/examples/theme-catppuccin-mocha.png",
    vhsTheme: "Catppuccin Mocha",
    widthPx: 1380,
    heightPx: 300,
    mode: { kind: "preview", agent: "claude", width: 120 },
    config: themePreviewConfig("catppuccin-mocha"),
  },
  {
    id: "theme-gruvbox",
    imagePath: "docs/examples/theme-gruvbox.png",
    vhsTheme: "GruvboxDark",
    widthPx: 1380,
    heightPx: 300,
    mode: { kind: "preview", agent: "claude", width: 120 },
    config: themePreviewConfig("gruvbox"),
  },
  {
    id: "theme-nord",
    imagePath: "docs/examples/theme-nord.png",
    vhsTheme: "nord",
    widthPx: 1380,
    heightPx: 300,
    mode: { kind: "preview", agent: "claude", width: 120 },
    config: themePreviewConfig("nord"),
  },
  {
    id: "theme-dracula",
    imagePath: "docs/examples/theme-dracula.png",
    vhsTheme: "Dracula",
    widthPx: 1380,
    heightPx: 300,
    mode: { kind: "preview", agent: "claude", width: 120 },
    config: themePreviewConfig("dracula"),
  },
  {
    id: "theme-minimal-mono",
    imagePath: "docs/examples/theme-minimal-mono.png",
    vhsTheme: MONO_BG_THEME,
    widthPx: 1380,
    heightPx: 300,
    mode: { kind: "preview", agent: "claude", width: 120 },
    config: themePreviewConfig("minimal-mono"),
  },

  // Section 3: Powerline Caps & Icon Packs (side-by-side comparison stacks)
  {
    id: "styles-powerline-caps",
    imagePath: "docs/examples/styles-powerline-caps.png",
    vhsTheme: "TokyoNight",
    widthPx: 1380,
    heightPx: 340,
    mode: {
      kind: "stack",
      width: 120,
      entries: [
        { label: 'style = "slant"', config: powerlineCapConfig("slant") },
        { label: 'style = "round"', config: powerlineCapConfig("round") },
        { label: 'style = "rect"', config: powerlineCapConfig("rect") },
        { label: 'style = "slant", invert_bg = true', config: powerlineCapConfig("slant", true) },
      ],
    },
  },
  {
    id: "styles-icon-packs",
    imagePath: "docs/examples/styles-icon-packs.png",
    vhsTheme: "Catppuccin Mocha",
    widthPx: 1380,
    heightPx: 410,
    mode: {
      kind: "stack",
      width: 120,
      entries: [
        { label: 'icons = "nerdfonts"', config: iconPackConfig("nerdfonts") },
        { label: 'icons = "unicode" (default)', config: iconPackConfig("unicode") },
        { label: 'icons = "emoji"', config: iconPackConfig("emoji") },
        { label: 'icons = "ascii"', config: iconPackConfig("ascii") },
        { label: 'icons = "none"', config: iconPackConfig("none") },
      ],
    },
  },

  // Section 4: Creative / Outside-the-Box Custom Status Bars
  {
    id: "creative-cockpit",
    imagePath: "docs/examples/creative-cockpit.png",
    vhsTheme: COCKPIT_THEME,
    widthPx: 1380,
    heightPx: 165,
    mode: { kind: "statusline", agent: "claude", width: 120 },
    config: CREATIVE_COCKPIT_CONFIG,
  },
  {
    id: "creative-pill-islands",
    imagePath: "docs/examples/creative-pill-islands.png",
    vhsTheme: "Catppuccin Mocha",
    widthPx: 1380,
    heightPx: 140,
    mode: { kind: "statusline", agent: "claude", width: 120 },
    config: CREATIVE_PILL_ISLANDS_CONFIG,
  },
  {
    id: "creative-retro-crt",
    imagePath: "docs/examples/creative-retro-crt.png",
    vhsTheme: CRT_AMBER_THEME,
    widthPx: 1380,
    heightPx: 140,
    mode: { kind: "statusline", agent: "claude", width: 120 },
    config: CREATIVE_RETRO_CRT_CONFIG,
  },
  {
    id: "creative-editorial-light",
    imagePath: "docs/examples/creative-editorial-light.png",
    vhsTheme: EDITORIAL_LIGHT_THEME,
    widthPx: 1380,
    heightPx: 140,
    mode: { kind: "statusline", agent: "claude", width: 120 },
    config: CREATIVE_EDITORIAL_LIGHT_CONFIG,
  },
  {
    id: "creative-swiss-grid",
    imagePath: "docs/examples/creative-swiss-grid.png",
    vhsTheme: SWISS_THEME,
    widthPx: 1380,
    heightPx: 140,
    mode: { kind: "statusline", agent: "claude", width: 120 },
    config: CREATIVE_SWISS_GRID_CONFIG,
  },
  {
    id: "creative-dual-agent",
    imagePath: "docs/examples/creative-dual-agent.png",
    vhsTheme: DARK_NEUTRAL_THEME,
    widthPx: 1380,
    heightPx: 270,
    mode: { kind: "statusline", agent: "both", width: 120 },
    config: CREATIVE_DUAL_AGENT_CONFIG,
  },
  {
    id: "creative-outrun-slant",
    imagePath: "docs/examples/creative-outrun-slant.png",
    vhsTheme: OUTRUN_THEME,
    widthPx: 1380,
    heightPx: 140,
    mode: { kind: "statusline", agent: "claude", width: 120 },
    config: CREATIVE_OUTRUN_SLANT_CONFIG,
  },
  {
    id: "creative-shell-signals",
    imagePath: "docs/examples/creative-shell-signals.png",
    vhsTheme: OBSIDIAN_THEME,
    widthPx: 1380,
    heightPx: 140,
    mode: { kind: "statusline", agent: "claude", width: 120 },
    config: CREATIVE_SHELL_SIGNALS_CONFIG,
    warmCache: true,
  },
  {
    id: "creative-responsive-morph",
    imagePath: "docs/examples/creative-responsive-morph.png",
    vhsTheme: "TokyoNight",
    widthPx: 1380,
    heightPx: 460,
    mode: { kind: "preview", agent: "claude" },
    config: CREATIVE_RESPONSIVE_MORPH_CONFIG,
  },
  {
    id: "creative-chafa-avatar",
    imagePath: "docs/examples/creative-chafa-avatar.png",
    vhsTheme: AVATAR_HUD_THEME,
    widthPx: 1380,
    heightPx: 195,
    mode: { kind: "statusline", agent: "claude", width: 120 },
    config: CREATIVE_CHAFA_AVATAR_CONFIG,
    warmCache: true,
    lineHeight: 1.0,
  },
  {
    id: "creative-macmon-jq",
    imagePath: "docs/examples/creative-macmon-jq.png",
    vhsTheme: "TokyoNight",
    widthPx: 1380,
    heightPx: 175,
    mode: { kind: "statusline", agent: "claude", width: 120 },
    config: CREATIVE_MACMON_JQ_CONFIG,
    warmCache: true,
  },
];

/** Extracts every fenced `toml` code block from a Markdown document. */
export function extractTomlBlocks(markdown: string): Array<string> {
  const blocks: Array<string> = [];
  const pattern = /^```toml\n([\s\S]*?)^```$/gmu;
  for (const match of markdown.matchAll(pattern)) {
    const body = match[1];
    if (body !== undefined) {
      blocks.push(body);
    }
  }
  return blocks;
}

/** Extracts fenced `sh` blocks under `<summary>Helper script: .../<name></summary>` headings. */
export function extractHelperScripts(markdown: string): Map<string, string> {
  const scripts = new Map<string, string>();
  const pattern =
    /<summary>Helper script:\s*[^<]*\/([^/<\s]+)<\/summary>[\s\S]*?^```sh\n([\s\S]*?)^```$/gmu;
  for (const match of markdown.matchAll(pattern)) {
    const name = match[1];
    const body = match[2];
    if (name !== undefined && body !== undefined) {
      scripts.set(name, body);
    }
  }
  return scripts;
}

/** Runs a child process synchronously and throws on non-zero exit. */
function runSync(
  cmd: ReadonlyArray<string>,
  options: { cwd?: string; env?: Record<string, string | undefined>; stdinText?: string } = {},
): string {
  const result = Bun.spawnSync([...cmd], {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdin:
      options.stdinText !== undefined ? new TextEncoder().encode(options.stdinText) : undefined,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    const stderr = new TextDecoder().decode(result.stderr);
    const stdout = new TextDecoder().decode(result.stdout);
    throw new Error(
      `Command failed (${result.exitCode}): ${cmd.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    );
  }
  return new TextDecoder().decode(result.stdout);
}

/** Validates a TOML config string through the compiled binary and rejects errors or warnings. */
function validateConfig(configText: string, label: string, scratchDir: string): void {
  const cfgPath = path.join(scratchDir, `${label.replaceAll(/[^a-zA-Z0-9_-]/g, "_")}.toml`);
  fs.writeFileSync(cfgPath, configText, "utf8");
  const stdout = runSync([BINARY_PATH, "config", "validate"], {
    env: {
      AGENT_STATUSBAR_CONFIG: cfgPath,
      HOME: path.join(scratchDir, "empty-home"),
      XDG_CONFIG_HOME: path.join(scratchDir, "empty-xdg"),
      NO_COLOR: "1",
    },
  });
  if (/\bwarning\b/iu.test(stdout) || /\berror\b/iu.test(stdout)) {
    throw new Error(`Validation diagnostic for ${label}:\n${stdout}`);
  }
}

interface SyntheticFixture {
  readonly repoDir: string;
  readonly claudePayloadPath: string;
  readonly antigravityPayloadPath: string;
  readonly cacheDir: string;
  readonly homeDir: string;
  readonly xdgConfigDir: string;
  readonly extraPath?: string;
}

/** Minimal pure-TypeScript RGBA PNG encoder so avatar generation needs no ImageMagick binary. */
function encodeRgbaPng(width: number, height: number, pixels: Uint8Array): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xed_b8_83_20 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Uint8Array): number => {
    let c = 0xff_ff_ff_ff;
    for (const byte of buf) {
      c = (crcTable[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
    }
    return (c ^ 0xff_ff_ff_ff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const typeBytes = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([typeBytes, data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: None
    raw.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = zlib.deflateSync(raw);

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

/** Writes the 16x8 transparent-background cyber-bot mascot PNG used by Example #10. */
function writeAvatarSpritePng(destPath: string): void {
  const palette = {
    ".": [0, 0, 0, 0], // transparent (proves `trim = false` preserves edge padding!)
    a: [255, 42, 109, 255], // neon pink antenna / heart
    c: [5, 217, 232, 255], // electric cyan visor / eyes
    w: [240, 250, 255, 255], // bright eye sparkle
    b: [56, 72, 118, 255], // chassis mid
    d: [33, 43, 74, 255], // chassis dark shadow
    l: [108, 134, 198, 255], // chassis highlight
    g: [249, 200, 14, 255], // gold trim / mouth
    m: [185, 103, 255, 255], // violet ear pods
  } as const satisfies Readonly<Record<string, readonly [number, number, number, number]>>;
  const grid = [
    ".......aa.......",
    "....llbbbbll....",
    "..mlddddddddlm..",
    "..mldcwddcwdlm..",
    "..mldccddccdlm..",
    "..mlddggggddlm..",
    "....bbbbbbbb....",
    "...dd..aa..dd...",
  ];
  const width = 16;
  const height = grid.length;
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const row = grid[y] ?? "";
    for (let x = 0; x < width; x += 1) {
      const ch = row[x] ?? ".";
      const [r, g, b, a] = ch in palette ? palette[ch as keyof typeof palette] : palette["."];
      const offset = (y * width + x) * 4;
      pixels[offset] = r;
      pixels[offset + 1] = g;
      pixels[offset + 2] = b;
      pixels[offset + 3] = a;
    }
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, encodeRgbaPng(width, height, pixels));
}

/** Creates a deterministic temporary Git repository, transcript, and payloads for `statusline` shots. */
function createSyntheticFixture(scratchDir: string): SyntheticFixture {
  const repoDir = path.join(scratchDir, "agent-statusbar");
  const remoteDir = path.join(scratchDir, "origin.git");
  const cacheDir = path.join(scratchDir, "cache");
  const homeDir = path.join(scratchDir, "empty-home");
  const xdgConfigDir = path.join(scratchDir, "empty-xdg");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(xdgConfigDir, { recursive: true });

  // Install the showcase helper scripts and mascot PNG under the isolated `$HOME`.
  const configDir = path.join(homeDir, ".config", "agent-statusbar");
  const scriptsDir = path.join(configDir, "scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });
  writeAvatarSpritePng(path.join(configDir, "avatar.png"));
  for (const [name, content] of Object.entries(HELPER_SCRIPTS)) {
    fs.writeFileSync(path.join(scriptsDir, name), content, { mode: 0o755 });
  }

  // Fall back to a deterministic `macmon` JSON stub when running outside macOS Apple Silicon.
  let extraPath: string | undefined;
  if (Bun.which("macmon") === null) {
    const stubBinDir = path.join(scratchDir, "stub-bin");
    fs.mkdirSync(stubBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(stubBinDir, "macmon"),
      `#!/usr/bin/env bash\nprintf '%s\\n' ${JSON.stringify(MACMON_STUB_JSON)}\n`,
      { mode: 0o755 },
    );
    extraPath = stubBinDir;
  }

  const gitEnv = {
    GIT_AUTHOR_NAME: "Gallery",
    GIT_AUTHOR_EMAIL: "gallery@example.invalid",
    GIT_COMMITTER_NAME: "Gallery",
    GIT_COMMITTER_EMAIL: "gallery@example.invalid",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };

  runSync(["git", "init", "--bare", remoteDir], { env: gitEnv });
  runSync(["git", "init", "-b", "feat/hud-gallery", repoDir], { env: gitEnv });
  runSync(["git", "remote", "add", "origin", remoteDir], { cwd: repoDir, env: gitEnv });

  fs.writeFileSync(path.join(repoDir, "README.md"), "# agent-statusbar\n", "utf8");
  runSync(["git", "add", "README.md"], { cwd: repoDir, env: gitEnv });
  runSync(["git", "commit", "-m", "chore: initial baseline"], { cwd: repoDir, env: gitEnv });
  runSync(["git", "push", "-u", "origin", "feat/hud-gallery"], { cwd: repoDir, env: gitEnv });

  fs.writeFileSync(path.join(repoDir, "gallery.ts"), "export const ready = true;\n", "utf8");
  runSync(["git", "add", "gallery.ts"], { cwd: repoDir, env: gitEnv });
  runSync(["git", "commit", "-m", "feat: add declarative layout gallery"], {
    cwd: repoDir,
    env: gitEnv,
  });

  // Leave one modified tracked file and one untracked file so `dirty` and `stats` light up.
  fs.writeFileSync(path.join(repoDir, "README.md"), "# agent-statusbar\n\nGallery.\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "scratch.md"), "draft\n", "utf8");

  // Build a realistic Claude transcript anchored to `Date.now()` so elapsed times stay realistic.
  const nowMs = Date.now();
  const ts = (offsetSeconds: number): string =>
    new Date(nowMs - offsetSeconds * 1000).toISOString();
  const transcriptPath = path.join(scratchDir, "claude-session.jsonl");
  const transcriptLines = [
    JSON.stringify({ type: "summary", slug: "hud-gallery-session", timestamp: ts(510) }),
    JSON.stringify({ type: "custom-title", customTitle: "HUD Gallery", timestamp: ts(508) }),
    JSON.stringify({ type: "permission-mode", permissionMode: "acceptEdits", timestamp: ts(506) }),
    JSON.stringify({
      type: "assistant",
      timestamp: ts(420),
      message: {
        id: "m01",
        usage: {
          input_tokens: 1840,
          output_tokens: 460,
          cache_creation_input_tokens: 8200,
          cache_read_input_tokens: 48_200,
        },
        content: [
          { type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/presets/data.ts" } },
          {
            type: "tool_use",
            id: "t2",
            name: "Edit",
            input: { file_path: "docs/examples.md" },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: ts(412),
      message: {
        content: [
          { type: "tool_result", tool_use_id: "t1" },
          { type: "tool_result", tool_use_id: "t2" },
        ],
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: ts(320),
      message: {
        id: "m02",
        usage: {
          input_tokens: 920,
          output_tokens: 680,
          cache_creation_input_tokens: 2048,
          cache_read_input_tokens: 64_100,
        },
        content: [
          {
            type: "tool_use",
            id: "t3",
            name: "TaskCreate",
            input: { subject: "Design creative configs", description: "Design creative configs" },
          },
          {
            type: "tool_use",
            id: "t4",
            name: "TaskCreate",
            input: { subject: "Capture VHS screenshots", description: "Capture VHS screenshots" },
          },
          {
            type: "tool_use",
            id: "t5",
            name: "TaskCreate",
            input: { subject: "Verify every TOML block", description: "Verify every TOML block" },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: ts(319),
      toolUseResult: { task: { id: "1", subject: "Design creative configs" } },
      message: {
        content: [{ type: "tool_result", tool_use_id: "t3", content: "Task #1 created" }],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: ts(319),
      toolUseResult: { task: { id: "2", subject: "Capture VHS screenshots" } },
      message: {
        content: [{ type: "tool_result", tool_use_id: "t4", content: "Task #2 created" }],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: ts(319),
      toolUseResult: { task: { id: "3", subject: "Verify every TOML block" } },
      message: {
        content: [{ type: "tool_result", tool_use_id: "t5", content: "Task #3 created" }],
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: ts(315),
      message: {
        content: [
          {
            type: "tool_use",
            id: "u1",
            name: "TaskUpdate",
            input: { taskId: "1", status: "completed" },
          },
          {
            type: "tool_use",
            id: "u2",
            name: "TaskUpdate",
            input: { taskId: "2", status: "in_progress" },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: ts(314),
      message: {
        content: [
          { type: "tool_result", tool_use_id: "u1" },
          { type: "tool_result", tool_use_id: "u2" },
        ],
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: ts(180),
      message: {
        id: "m03",
        usage: {
          input_tokens: 460,
          output_tokens: 720,
          cache_creation_input_tokens: 1024,
          cache_read_input_tokens: 74_800,
        },
        content: [
          {
            type: "tool_use",
            id: "a1",
            name: "Agent",
            input: {
              subagent_type: "code-reviewer",
              description: "Audit color contrast",
              model: "claude-opus-4-6",
            },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: ts(14),
      message: {
        id: "m04",
        usage: {
          input_tokens: 360,
          output_tokens: 890,
          cache_creation_input_tokens: 1024,
          cache_read_input_tokens: 82_400,
        },
        content: [
          { type: "tool_use", id: "t6", name: "Bash", input: { command: "bun run verify" } },
        ],
      },
    }),
  ];
  fs.writeFileSync(transcriptPath, `${transcriptLines.join("\n")}\n`, "utf8");

  const nowSeconds = Math.floor(nowMs / 1000);
  const claudePayload = {
    session_id: "gallery-claude-001",
    transcript_path: transcriptPath,
    cwd: repoDir,
    workspace: {
      current_dir: repoDir,
      project_dir: repoDir,
      repo: { host: "github.com", owner: "seferino-fernandez", name: "agent-statusbar" },
    },
    model: { id: "claude-opus-4-6", display_name: "Claude Opus 4.6" },
    version: "2.1.328",
    output_style: { name: "default" },
    session_name: "HUD Gallery",
    vim: { mode: "NORMAL" },
    cost: {
      total_cost_usd: 1.8472,
      total_duration_ms: 510_000,
      total_api_duration_ms: 189_400,
      total_lines_added: 286,
      total_lines_removed: 74,
    },
    context_window: {
      total_input_tokens: 417_820,
      total_output_tokens: 18_246,
      context_window_size: 1_000_000,
      used_percentage: 42,
      remaining_percentage: 58,
      current_usage: {
        input_tokens: 82_310,
        output_tokens: 2154,
        cache_creation_input_tokens: 4096,
        cache_read_input_tokens: 331_410,
      },
    },
    rate_limits: {
      five_hour: { used_percentage: 38.4, resets_at: nowSeconds + 2 * 3600 },
      seven_day: { used_percentage: 17.2, resets_at: nowSeconds + 3 * 86_400 },
    },
    prompt_cache: {
      warm: true,
      ttl: "5m",
      expires_at: nowSeconds + 240,
      hit_ratio: 0.91,
    },
    pr: {
      number: 142,
      url: "https://github.com/seferino-fernandez/agent-statusbar/pull/142",
      review_state: "APPROVED",
      kind: "pr",
    },
    worktree: {
      name: "hud-gallery",
      branch: "feat/hud-gallery",
      original_branch: "main",
    },
    effort: { level: "high" },
    fast_mode: false,
    thinking: { enabled: true },
    exceeds_200k_tokens: true,
  };

  const antigravityPayload = {
    product: "antigravity",
    cwd: repoDir,
    session_id: "gallery-agy-001",
    model: { id: "gemini-3.5-flash-medium", display_name: "Gemini 3.5 Flash (Med)" },
    workspace: {
      current_dir: repoDir,
      project_dir: repoDir,
    },
    context_window: {
      total_input_tokens: 125_000,
      total_output_tokens: 5000,
      context_window_size: 1_048_576,
      used_percentage: 12.39,
      remaining_percentage: 87.61,
    },
    quota: {
      "gemini-5h": {
        remaining_fraction: 0.6,
        reset_time: new Date(nowMs + 2 * 3_600_000).toISOString(),
      },
      "gemini-weekly": {
        remaining_fraction: 0.16,
        reset_time: new Date(nowMs + (2 * 86_400 + 4 * 3600) * 1000).toISOString(),
      },
    },
    agent_state: "working",
    cycle_mode: "accept-edits",
    vcs: { type: "git" },
    sandbox: { enabled: true },
    plan_tier: "Google AI Pro",
    subagents: [
      {
        name: "Explore",
        role: "Find every caller of resolveTheme and report file:line",
        status: "running",
      },
    ],
    terminal_width: 120,
  };

  const claudePayloadPath = path.join(scratchDir, "claude-payload.json");
  const antigravityPayloadPath = path.join(scratchDir, "antigravity-payload.json");
  fs.writeFileSync(claudePayloadPath, JSON.stringify(claudePayload), "utf8");
  fs.writeFileSync(antigravityPayloadPath, JSON.stringify(antigravityPayload), "utf8");

  return {
    repoDir,
    claudePayloadPath,
    antigravityPayloadPath,
    cacheDir,
    homeDir,
    xdgConfigDir,
    extraPath,
  };
}

function formatVhsThemeDirective(theme: VhsTheme): string {
  if (typeof theme === "string") {
    return `Set Theme ${JSON.stringify(theme)}`;
  }
  return `Set Theme ${JSON.stringify(theme)}`;
}

interface RenderEnv {
  readonly COLORTERM: string;
  readonly NO_COLOR: string;
  readonly TZ: string;
  readonly HOME: string;
  readonly XDG_CONFIG_HOME: string;
  readonly XDG_CACHE_HOME: string;
  readonly AGENT_STATUSBAR_CACHE_DIR: string;
  readonly AGENT_STATUSBAR_GIT_CACHE_TTL_MS: string;
}

/** Builds the isolated render environment shared by cache warming and VHS runner scripts. */
function buildRenderEnv(fixture: SyntheticFixture, specCacheDir: string): RenderEnv {
  return {
    COLORTERM: "truecolor",
    NO_COLOR: "",
    TZ: "UTC",
    HOME: fixture.homeDir,
    XDG_CONFIG_HOME: fixture.xdgConfigDir,
    XDG_CACHE_HOME: specCacheDir,
    AGENT_STATUSBAR_CACHE_DIR: specCacheDir,
    AGENT_STATUSBAR_GIT_CACHE_TTL_MS: "0",
  };
}

/** Counts distinct non-blocking `command`/`script` invocations declared in a spec's TOML config. */
function countExpectedCachedCommands(configText: string): number {
  const parsed: unknown = Bun.TOML.parse(configText);
  if (typeof parsed !== "object" || parsed === null) {
    return 0;
  }
  const layout = (parsed as Record<string, unknown>).layout;
  if (typeof layout !== "object" || layout === null) {
    return 0;
  }
  const lines = (layout as Record<string, unknown>).lines;
  if (!Array.isArray(lines)) {
    return 0;
  }
  const distinct = new Set<string>();
  for (const line of lines) {
    if (!Array.isArray(line)) {
      continue;
    }
    for (const widget of line) {
      if (typeof widget !== "object" || widget === null) {
        continue;
      }
      const descriptor = widget as Record<string, unknown>;
      if (descriptor.type !== "command" && descriptor.type !== "script") {
        continue;
      }
      if (typeof descriptor.timeout_ms === "number" && descriptor.timeout_ms > 0) {
        continue;
      }
      distinct.add(
        JSON.stringify([
          descriptor.type,
          descriptor.command ?? null,
          descriptor.args ?? null,
          descriptor.script ?? null,
        ]),
      );
    }
  }
  return distinct.size;
}

/** Counts cached `command` reading containers under `specCacheDir` that hold a published result. */
function countPublishedCommandReadings(specCacheDir: string): number {
  const commandDir = path.join(specCacheDir, "command");
  if (!fs.existsSync(commandDir)) {
    return 0;
  }
  let published = 0;
  for (const entry of fs.readdirSync(commandDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const files = fs.readdirSync(path.join(commandDir, entry.name));
    if (files.some((file) => file.endsWith(".result.json"))) {
      published += 1;
    }
  }
  return published;
}

/** Pre-warms detached `command`/`script` cache readings so non-blocking examples render full rows. */
async function warmSpecCache(
  spec: ExampleSpec,
  fixture: SyntheticFixture,
  cfgPath: string,
  specCacheDir: string,
): Promise<void> {
  if (spec.mode.kind !== "statusline") {
    return;
  }
  const expectedEntries = countExpectedCachedCommands(spec.config ?? "");
  if (expectedEntries === 0) {
    throw new Error(
      `Spec '${spec.id}' sets warmCache = true but defines no cached command/script widgets.`,
    );
  }
  const payloadPath =
    spec.mode.agent === "antigravity" ? fixture.antigravityPayloadPath : fixture.claudePayloadPath;
  const agentArg = spec.mode.agent === "antigravity" ? "antigravity" : "claude";
  const stdinText = fs.readFileSync(payloadPath, "utf8");
  const env = {
    ...buildRenderEnv(fixture, specCacheDir),
    AGENT_STATUSBAR_CONFIG: cfgPath,
    AGENT_STATUSBAR_COLUMNS: String(spec.mode.width),
    PATH: fixture.extraPath
      ? `${fixture.extraPath}:${process.env.PATH ?? ""}`
      : (process.env.PATH ?? ""),
  };

  // First render triggers detached `__refresh` children for every cached command/script widget.
  let previous = runSync([BINARY_PATH, "statusline", agentArg], {
    cwd: fixture.repoDir,
    env,
    stdinText,
  });

  // Poll until every expected cached reading has published and rendered output stabilizes.
  const deadline = Date.now() + 8000;
  let stableAfterPublished = 0;
  while (Date.now() < deadline) {
    await Bun.sleep(150);
    const published = countPublishedCommandReadings(specCacheDir);
    if (published < expectedEntries) {
      stableAfterPublished = 0;
      continue;
    }
    const current = runSync([BINARY_PATH, "statusline", agentArg], {
      cwd: fixture.repoDir,
      env,
      stdinText,
    });
    if (current === previous) {
      stableAfterPublished += 1;
      if (stableAfterPublished >= 2) {
        return;
      }
    } else {
      previous = current;
      stableAfterPublished = 0;
    }
  }
  const published = countPublishedCommandReadings(specCacheDir);
  throw new Error(
    `Timed out warming cache for '${spec.id}': ${published}/${expectedEntries} cached command readings published.`,
  );
}

interface RenderRunner {
  readonly runnerPath: string;
  readonly cfgPath?: string;
}

/** Builds a small shell script that VHS executes to render the exact ANSI frame. */
function writeRenderRunner(
  spec: ExampleSpec,
  fixture: SyntheticFixture,
  scratchDir: string,
  specCacheDir: string,
): RenderRunner {
  const runnerPath = path.join(scratchDir, `run-${spec.id}.sh`);
  const baseEnv = buildRenderEnv(fixture, specCacheDir);
  const lines: Array<string> = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    ...Object.entries(baseEnv).map(([key, value]) => `export ${key}=${JSON.stringify(value)}`),
  ];
  if (fixture.extraPath) {
    lines.push(`export PATH=${JSON.stringify(fixture.extraPath)}:"$PATH"`);
  }

  let cfgPath: string | undefined;
  if (spec.mode.kind === "preview") {
    cfgPath = path.join(scratchDir, `${spec.id}.toml`);
    fs.writeFileSync(cfgPath, spec.config ?? "", "utf8");
    const widthFlag = spec.mode.width !== undefined ? ` --width=${spec.mode.width}` : "";
    lines.push(
      `AGENT_STATUSBAR_CONFIG=${JSON.stringify(cfgPath)} ${JSON.stringify(BINARY_PATH)} preview --agent=${spec.mode.agent}${widthFlag}`,
    );
  } else if (spec.mode.kind === "statusline") {
    cfgPath = path.join(scratchDir, `${spec.id}.toml`);
    fs.writeFileSync(cfgPath, spec.config ?? "", "utf8");
    lines.push(
      `cd ${JSON.stringify(fixture.repoDir)}`,
      `export AGENT_STATUSBAR_CONFIG=${JSON.stringify(cfgPath)}`,
      `export AGENT_STATUSBAR_COLUMNS=${JSON.stringify(String(spec.mode.width))}`,
    );
    if (spec.mode.agent === "both") {
      lines.push(
        `printf '\\033[2m--- Antigravity (%s columns) ---\\033[0m\\n' ${spec.mode.width}`,
        `${JSON.stringify(BINARY_PATH)} statusline antigravity < ${JSON.stringify(fixture.antigravityPayloadPath)}`,
        `printf '\\n\\033[2m--- Claude Code (%s columns) ---\\033[0m\\n' ${spec.mode.width}`,
        `${JSON.stringify(BINARY_PATH)} statusline claude < ${JSON.stringify(fixture.claudePayloadPath)}`,
      );
    } else if (spec.mode.agent === "claude") {
      lines.push(
        `${JSON.stringify(BINARY_PATH)} statusline claude < ${JSON.stringify(fixture.claudePayloadPath)}`,
      );
    } else {
      lines.push(
        `${JSON.stringify(BINARY_PATH)} statusline antigravity < ${JSON.stringify(fixture.antigravityPayloadPath)}`,
      );
    }
  } else {
    lines.push(
      `cd ${JSON.stringify(fixture.repoDir)}`,
      `export AGENT_STATUSBAR_COLUMNS=${JSON.stringify(String(spec.mode.width))}`,
    );
    for (const [index, entry] of spec.mode.entries.entries()) {
      const entryCfgPath = path.join(scratchDir, `${spec.id}-${index}.toml`);
      fs.writeFileSync(entryCfgPath, entry.config, "utf8");
      if (index > 0) {
        lines.push(`printf '\\n'`);
      }
      lines.push(
        `printf '\\033[2m%s\\033[0m\\n' ${JSON.stringify(entry.label)}`,
        `AGENT_STATUSBAR_CONFIG=${JSON.stringify(entryCfgPath)} ${JSON.stringify(BINARY_PATH)} statusline claude < ${JSON.stringify(fixture.claudePayloadPath)}`,
      );
    }
  }

  // Pause briefly so the shell does not print an extra prompt line that scrolls line 1 off-screen.
  lines.push("sleep 3");
  fs.writeFileSync(runnerPath, `${lines.join("\n")}\n`, { mode: 0o755 });
  return { runnerPath, cfgPath };
}

/** Captures one screenshot via VHS asynchronously so several shots can render in parallel. */
async function captureSpec(
  spec: ExampleSpec,
  fixture: SyntheticFixture,
  scratchDir: string,
): Promise<void> {
  if (spec.mode.kind === "stack") {
    for (const [index, entry] of spec.mode.entries.entries()) {
      validateConfig(entry.config, `${spec.id}-${index}`, scratchDir);
    }
  } else if (spec.config !== undefined) {
    validateConfig(spec.config, spec.id, scratchDir);
  }

  const specCacheDir = path.join(fixture.cacheDir, spec.id);
  fs.mkdirSync(specCacheDir, { recursive: true });
  const { runnerPath, cfgPath } = writeRenderRunner(spec, fixture, scratchDir, specCacheDir);
  if (spec.warmCache && cfgPath !== undefined) {
    await warmSpecCache(spec, fixture, cfgPath, specCacheDir);
  }
  const tapePath = path.join(scratchDir, `${spec.id}.tape`);
  const dummyGifPath = path.join(scratchDir, `${spec.id}.gif`);
  const outPngPath = path.join(REPO_ROOT, spec.imagePath);

  const tape = [
    `Output ${JSON.stringify(dummyGifPath)}`,
    `Set Shell "bash"`,
    `Set FontFamily "JetBrainsMono Nerd Font"`,
    `Set FontSize 16`,
    ...(spec.lineHeight !== undefined ? [`Set LineHeight ${spec.lineHeight}`] : []),
    `Set Padding 28`,
    `Set Width ${spec.widthPx}`,
    `Set Height ${spec.heightPx}`,
    formatVhsThemeDirective(spec.vhsTheme),
    `Env PS1 ""`,
    `Env COLORTERM "truecolor"`,
    `Hide`,
    `Type ${JSON.stringify(`clear; tput civis; bash ${runnerPath}`)}`,
    `Enter`,
    `Sleep 1200ms`,
    `Show`,
    `Sleep 300ms`,
    `Screenshot ${JSON.stringify(outPngPath)}`,
    `Sleep 300ms`,
  ].join("\n");

  fs.writeFileSync(tapePath, `${tape}\n`, "utf8");
  const child = Bun.spawn(["vhs", tapePath], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(`VHS failed for ${spec.id} (${exitCode}):\n${stdout}\n${stderr}`);
  }
}

async function main(): Promise<void> {
  if (!fs.existsSync(BINARY_PATH)) {
    throw new Error(`Compiled binary not found at ${BINARY_PATH}. Run \`bun run build\` first.`);
  }
  fs.mkdirSync(EXAMPLES_DIR, { recursive: true });

  const filters = process.argv.slice(2);
  const targets =
    filters.length === 0
      ? EXAMPLE_SPECS
      : EXAMPLE_SPECS.filter((spec) => filters.some((filter) => spec.id.includes(filter)));

  if (targets.length === 0) {
    throw new Error(`No example specs matched filters: ${filters.join(", ")}`);
  }

  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-examples-"));
  try {
    const fixture = createSyntheticFixture(scratchDir);
    const concurrency = 4;
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < targets.length) {
        const spec = targets[cursor];
        cursor += 1;
        if (spec === undefined) {
          return;
        }
        console.log(`Generating ${spec.id} -> ${spec.imagePath}`);
        await captureSpec(spec, fixture, scratchDir);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()),
    );
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main();
}
