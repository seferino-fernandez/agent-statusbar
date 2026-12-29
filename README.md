# agent-statusbar

agent-statusbar is a fast status-line HUD for two AI coding agents, Antigravity and Claude Code. It is written in Bun/TypeScript and distributed as a standalone compiled binary. It works with no configuration file, and one TOML file changes its layout, widgets, theme, and icon pack. Layout is a declarative widget grid with built-in themes, icon packs, presets, and incremental Claude/Antigravity transcript scanning.

## Preview

![The default HUD previewed for Antigravity and Claude Code at 120 columns](docs/preview.png)

The built-in `default` layout is one responsive grid for both agents. Here is its real preview at 120 columns, in colour above and as text below; `agent-statusbar preview --width=120` prints it. The default icon pack, `unicode`, needs no special font; with a patched Nerd Font, set `icons = "nerdfonts"` under `[theme]` (see [Quick configuration](#quick-configuration)). The other packs are `emoji`, `ascii`, and `none`.

```text
=== agent-statusbar Preview ===

--- Antigravity (120 columns) ---
✦ Neon High · ★ Pro │ 📁 agent-statusbar │ ⚡ [Accept-Edits] │ Working
Context █░░░░░░░░░ 12% (125k/1M) │ 5h ████░░░░░░ 40% (resets 2h) │ wk ████████░░ 84% (resets 2d 4h)
⚙ ◐ run_command: bun run verify │ ✓ read_file ×2 │ ✓ update_steps ×1 │ ✓ call_mcp_tool ×1 │ ✓ edit_file ×1
▲ ◐ Explore: Find every caller of resolveTheme and r…
☑ ▸ Update transcript scanner (1/3)

--- Claude Code (120 columns) ---
✦ Opus 4.6 · high │ 📁 agent-statusbar │ ⚡ [Accept-Edits] │ 8m 30s
Context ████░░░░░░ 42% (418k/1M) │ 5h ████░░░░░░ 38% (resets 2h) │ 7d: 17% (resets 3d)
⚙ ◐ Bash: just verify │ ⚠ Grep ×1 │ ✓ Read ×2 │ ✓ Edit ×2 │ ✓ Skill ×1 │ +1 more
▲ ◐ code-reviewer [Opus 4.6]: Review the overlay (2m 45s)
▲ ✓ Explore [Haiku 4.5]: Trace the collector (44s)
☑ ▸ Serve it through the overlay (2/4)
```

Elapsed time sits on the identity row when the agent supplies it. From 80 columns up, tools, agents, and todos each keep their own row at every width, so content never decides when the layout changes. See [Examples & Showcase](docs/examples.md) for screenshots and copy-pasteable `config.toml` files covering the other built-in presets, themes, icon packs, Powerline cap styles, and custom HUD layouts.

## Quick start

Prebuilt binaries are published for macOS (Apple Silicon and Intel) and Linux glibc (x64 and arm64). Windows is not supported, and WSL is untested. Supports Claude Code 2.1.328 or later and Antigravity CLI 1.5.x or later (verified on 1.6.1).

Install globally with [Bun](https://bun.sh) and run `setup` for the agent(s) you use:

```sh
bun install -g agent-statusbar
agent-statusbar setup claude        # for Claude Code
agent-statusbar setup antigravity   # for Antigravity
```

You can also run `setup` without a global install (or via npm / `npx` with Node.js 18+):

```sh
# One-shot via bunx (setup still stages the standalone binary)
bunx agent-statusbar setup claude

# Or with npm / npx
npm install -g agent-statusbar
npx agent-statusbar setup claude
```

With no agent named, `setup` configures Antigravity.

`setup` stages the compiled binary at `~/.local/share/agent-statusbar/bin/agent-statusbar` atomically and configures each agent to invoke it by absolute path, so neither depends on `PATH` or on your package manager at render time:

- **Claude Code** (`setup claude`): writes the `statusLine` entry in `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`) and stages the agent-panel mod in `~/.claude/skills/agent-statusbar/` (or `$CLAUDE_CONFIG_DIR/skills/agent-statusbar/`; disable with `--no-agent-panel`); a **mod** is a Claude Code plugin whose code registers hooks, which Claude Code runs when its events happen, and this one's hook supplies the body of the agent-panel rows. A new entry also sets `refreshInterval` to 10 seconds and, because the default layout shows the Vim mode itself, `hideVimModeIndicator`. See Claude Code's [status-line contract](https://code.claude.com/docs/en/statusline).
- **Antigravity** (`setup antigravity`): writes the status-line entry in `~/.gemini/antigravity-cli/settings.json` and stages the bundled plugin and skill into `~/.gemini/config/plugins/agent-statusbar/`. See Antigravity's [status-line contract](https://antigravity.google/docs/cli/statusline).
- **Safe by default**: before setup changes a settings file that does not yet hold agent-statusbar's entry, it saves that file as `settings.json.bak`; later changes to its own entry leave that backup alone. It refuses to overwrite another tool's status-line command unless `--replace-existing` is passed.
- **Uninstall**: `agent-statusbar uninstall` (or `~/.local/share/agent-statusbar/bin/agent-statusbar uninstall`) removes agent-statusbar's entries, staged binary, bundled plugin/mod files, and default cache while preserving `.bak` files, other tools' status lines, and your configuration. It leaves a settings file that `setup` created holding `{}`, and the emptied `~/.claude/skills` and `~/.gemini/config/plugins` directories stay.

Start the agent, or restart it if it is already running, to pick up the status line. `agent-statusbar doctor` checks the install.

## Quick configuration

agent-statusbar works out of the box with no configuration file. To customize it, create `~/.config/agent-statusbar/config.toml` (or `$XDG_CONFIG_HOME/agent-statusbar/config.toml`, or `$AGENT_STATUSBAR_CONFIG`):

```sh
agent-statusbar config init
```

Every key is optional, and the next render picks up changes immediately with no restart. Here are the settings most people change first:

```toml
# Icons and colour theme
[theme]
name = "tokyo-night" # auto, agent-statusbar, classic, catppuccin-mocha, tokyo-night,
# dracula, nord, gruvbox, cyberpunk, minimal-mono
icons = "nerdfonts" # unicode (default), nerdfonts, emoji, ascii, none
accent = "#ff9e64" # override any palette token (accent, muted, detail, success,
# warning, danger, info, surface, text)

# Built-in layout preset
[layout]
preset = "default" # default, minimal, powerline (needs Nerd Font), dense, cyberpunk

# Tweak a single widget without rewriting the whole layout
[widgets.context]
style = "compact"
```

Scope any setting to one agent under `[agents.claude]` or `[agents.antigravity]` (for example `[agents.claude.widgets.git]`). Check your config and preview how it renders at 60, 80, and 120 columns with:

```sh
agent-statusbar config validate
agent-statusbar preview
```

See [Configuration & Widgets](docs/configuration.md) for custom grids, breakpoints, Powerline caps, custom themes and presets, and the full widget matrix.

## Upgrading

Update the package and re-run `setup` for each agent you use:

```sh
bun install -g agent-statusbar@latest
agent-statusbar setup claude
agent-statusbar setup antigravity
```

(Or `npm install -g agent-statusbar@latest`, or one-shot `bunx agent-statusbar@latest setup <agent>`.) `setup` replaces the staged binary atomically and does not touch `config.toml`. `agent-statusbar doctor` warns when the staged binary differs from the CLI it runs from.

## Documentation

- [Examples & Showcase](docs/examples.md) — screenshots and `config.toml` recipes for built-in presets, themes, Powerline styles, icon packs, and creative custom layouts.
- [Configuration & Widgets](docs/configuration.md) — full widget matrix, TOML layout/preset/theme grammar, custom commands, transcript scanning, Git caching, and environment variables (see also [`config.example.toml`](config.example.toml) and [`schema.json`](schema.json)).
- [CLI Commands](docs/commands.md) — complete reference for `statusline`, `agent-panel`, `setup`, `uninstall`, `config`, `doctor`, `legend`, `preview`, `version`, and `help`.
- [Architecture & Domain Model](docs/architecture.md) — module boundaries, canonical domain terms, and invariants.
- [Contributing](CONTRIBUTING.md) — development setup, `bun run verify` gate, plugin checks, and local performance benchmarking.

## Development

Building from source requires [Bun](https://bun.sh) 1.5.0 or later (the `engines` field of [`package.json`](package.json)):

```sh
git clone https://github.com/seferino-fernandez/agent-statusbar.git
cd agent-statusbar
bun install
bun run build
./dist/agent-statusbar setup claude        # or antigravity
```

Run the full verification gate with:

```sh
bun run verify
```

It runs file-hygiene hooks, formatting checks, type-aware lint, typechecking, the compiled build, the primary test suite (once more compiled ahead of time), the tooling suite, Claude Code mod validation/tests (`bun run mod` on `plugins/claude/`), and the advisory Antigravity plugin check (`bun run agy-plugin` on `plugins/antigravity/`). GitHub Actions runs the same gate in `.github/workflows/ci.yml`. An optional [`justfile`](justfile) wraps these scripts if you prefer `just`. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup details and local performance benchmarking.

## License

agent-statusbar is available under the [MIT License](LICENSE).
