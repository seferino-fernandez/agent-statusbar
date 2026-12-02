# Makes docs/preview.png, the README screenshot. Run from the repository root
# after `bun run build`: vhs docs/preview.tape
#
# HOME and XDG_CONFIG_HOME point at a directory that does not exist, and
# AGENT_STATUSBAR_CONFIG is emptied (an empty value is treated as unset, see
# defaultConfigPath in src/config/engine.ts), so the preview reads no user
# configuration and shows the shipped default HUD. NO_COLOR is emptied so the
# screenshot is always in colour (an empty value does not disable colour).

Output "/tmp/agent-statusbar-preview.gif"

Set Shell "bash"
Set FontSize 16
Set Width 1500
Set Height 440
Set Theme "Dracula"

Env COLORTERM "truecolor"
Env PS1 ""
Env HOME "/nonexistent/agent-statusbar-preview"
Env XDG_CONFIG_HOME "/nonexistent/agent-statusbar-preview/.config"
Env AGENT_STATUSBAR_CONFIG ""
Env NO_COLOR ""

Hide
Type "clear; tput civis; ./dist/agent-statusbar preview --width=120"
Enter
Sleep 1s
Show
Sleep 500ms
Screenshot docs/preview.png
# Without this wait VHS can exit before the screenshot is written.
Sleep 500ms
