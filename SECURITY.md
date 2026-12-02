# Security policy

## Reporting a vulnerability

Report privately through GitHub's [private vulnerability
reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
on this repository. Please do not open a public issue for a security problem.

Include what you did, what happened, and what you expected. A payload, transcript fragment, or
config that reproduces it is worth more than a description of it.

## Supported versions

There are no tagged releases yet. The supported version is the current `main` branch. Fixes land
there and nowhere else.

## What this project touches

agent-statusbar runs on every status-line render, which makes its input untrusted by default and its
write surface worth stating plainly.

**It reads input it does not control.** Agent payloads arrive on stdin, and Claude Code and
Antigravity transcripts are read from disk as JSONL. Both are parsed defensively: stdin is bounded
by size and time, transcript scanning is byte-bounded and resumes from a persisted offset, and a
malformed record is discarded rather than trusted. When Antigravity's `transcript_path` is not a
file, the fallback path is built from the payload's conversation id only when that id is letters,
digits and hyphens (`appDataTranscriptPath` in `src/session/antigravityTranscript.ts`).
A crash, a hang, or a render that reflects attacker-controlled text
as terminal control sequences would all be security bugs. Authored presentation text, meaning
`separator` and `[theme.glyphs]` inline, in a preset or in a theme file, may not carry control or
bidi code points: `config validate` refuses such a value, and the configuration is ignored.

**It writes to agent configuration, its own configuration file and staged plugin directories.** `agent-statusbar setup` stages the running compiled binary at `~/.local/share/agent-statusbar/bin/agent-statusbar` (`0755`, atomically via `stageRunningBinary` and `stageBytes` in `src/install/staging.ts`). It then edits `$CLAUDE_CONFIG_DIR/settings.json` when set, else `~/.claude/settings.json`, or `~/.gemini/antigravity-cli/settings.json`, saves the file it replaces at `<file>.bak` when that file does not yet hold agent-statusbar's own entry, and writes both at `0600`. Settings files are replaced atomically through a sibling temporary file renamed into place, and `agent-statusbar uninstall` rewrites them the same way; a settings file without its owner write bit is refused, not replaced: `setup` checks before it stages anything (`configureWith` in `src/install/engine.ts`), and every write checks again (`writeSettings` and `writeSettingsFile` in `src/install/settingsIo.ts`). A concurrent edit detected on re-read makes `setup` and `uninstall` leave the settings file as they found it (`assertSettingsUnchanged` in `src/install/settingsIo.ts`); by then `setup` has staged the binary and has staged that agent's mod or plugin files (a **mod** is a Claude Code plugin whose code registers hooks, which Claude Code runs when its events happen; this one's hook supplies the body of the agent-panel rows), or removed the Claude mod when asked to leave it out, and none of that is undone. Alongside settings, `setup claude` stages the embedded hook-based agent-panel mod into `<claude-config-dir>/skills/agent-statusbar/` (`claudeModFiles` in `src/install/claudeModFiles.ts` and `stagePluginFiles` in `src/install/staging.ts`, opted out with `--no-agent-panel`), which invokes the staged binary to render Claude Code's agent-panel rows, and `setup antigravity` stages the embedded `plugin.json` and the bundled skill, with the staged binary's path written into the skill's commands, into `~/.gemini/antigravity-cli/plugins/agent-statusbar/` (`pluginFiles` in `src/install/pluginFiles.ts` and `stagePluginFiles` in `src/install/staging.ts`). `agent-statusbar doctor --fix` makes the writes `setup` makes for each agent it repairs: it stages the binary when nothing is at the staged path, rewrites that agent's settings file, and stages the Claude mod or the Antigravity plugin files (`repairInstallation` in `src/install/installer.ts`). `agent-statusbar config init` writes the configuration document to `$AGENT_STATUSBAR_CONFIG` when set, else `$XDG_CONFIG_HOME/agent-statusbar/config.toml` when that variable is an absolute path, else `~/.config/agent-statusbar/config.toml`, at `0600`, and when the directory that holds it is absent creates it and any missing parent, such as `~/.config`, at `0700` (`defaultConfigPath` in `src/config/engine.ts` and `ConfigStore.initialize` in `src/config/store.ts`). That is the whole of its configuration and installation write surface: it registers no trust grant and installs no other hooks. Anything that causes it to write a command other than its own staged binary, or to widen its write surface past those files, is a security bug.

**It can execute a shell command, but only when you ask it to.** A `script` widget runs its command
through `sh -c` in one of two places: inline, under a bounded timeout, when it sets a positive `timeout_ms`, or
otherwise in a detached refresh of its cached value (`renderCommandWidget`'s inline run and
`commandReading`'s refresh in `src/widgets/commandRunner.ts`). This is a deliberate user capability,
configured by the person running it, and not a path from untrusted input to execution. The working
directory is the user's project, so the compiled binary is built with Bun's `.env` and `bunfig.toml`
autoloads off (`package.json`): with them on, a repository's `bunfig.toml` preload would run
inside every render and its `.env` would reach the HUD's environment. A `command` widget reaches the same
two lines, with every argv element single-quoted first so its text cannot be reinterpreted as syntax
(`resolveInvocation` in `src/widgets/commandRunner.ts`). A `script` widget's `args` are appended to its
command the same way, each single-quoted. When a user places the built-in `battery` widget in a layout,
it runs a fixed platform battery probe (`pmset` on macOS or `/sys/class/power_supply/BAT*` on Linux;
`batteryProbe` in `src/widgets/catalog/battery.ts`) through the same detached `cachedCommandValue`
runner, taking no payload or transcript input. That runner is the only thing in agent-statusbar that spawns a
shell at all. Terminal width comes only from the payload, the environment, or an attached stdout,
and nothing opens `/dev/tty` (`resolveTerminalWidth` in `src/platform/terminalWidth.ts`). A way to
reach the runner from payload or transcript content instead of from configuration would be a
security bug.

**It stores its readings privately.** There is one cache root: `$AGENT_STATUSBAR_CACHE_DIR` when set,
else `$XDG_CACHE_HOME/agent-statusbar` when that variable is an absolute path, else
`~/.cache/agent-statusbar`, where `~` is `$HOME` when set (`readingStoreRoot` and `ROOT_OVERRIDE_ENV` in
`src/readings/registry.ts`, `BunRuntimeAdapter.homedir` in `src/platform/platformRuntime.ts`).
Every file in it is written `0600`, and every directory agent-statusbar creates for it, the root and any
missing parent included, is created `0700`. A cache root that already exists keeps its mode. The
repair on each write sets back to `0700`, whatever its mode was, the directory of the reading
being written, `<root>/<reading>`, and, when a result is published, that key's directory inside it,
when it is a real directory (`ensureReadingDirectory`, `publishResult`, `publishCursor`, `DIRECTORY_MODE`
and `FILE_MODE` in `src/readings/store.ts`). A symbolic link at a reading directory or at a key's
directory is the exception: a write refuses it, so nothing is created or repaired through it, nothing
new is stored there, and the link is left where it is (`refuseLinkedStoreDirectory` in
`src/readings/claims.ts`). Reads are not checked, so a value already reachable through the link is
still read. The cache root is never checked: a linked root is the user's choice of where the cache
lives. It never changes the root's mode, and anything already in the cache that a write does not
create, rewrite or repair, such as another key's directory and the files in it,
keeps the mode it had. Anything that leaves a file or directory in the cache, or a missing parent
agent-statusbar created for it, readable by anyone but its owner after a write has created, rewritten or
repaired it, or that changes the mode of the cache root, or of any directory outside it that
already existed, is a security bug.

## What is not a vulnerability

- A missing or stale status-line segment. Rendering is deliberately fail-soft: when a reading is
  unavailable the segment is dropped rather than the render failing.
- Behaviour of Antigravity CLI or Claude Code themselves. Report those upstream.
- A `script` widget doing what its author configured it to do.
- A store directory swapped for a symbolic link between the link check and the write that follows it,
  or during a refresh that is already running, being followed. That needs write access to the cache
  directory, which already means acting as the user.
