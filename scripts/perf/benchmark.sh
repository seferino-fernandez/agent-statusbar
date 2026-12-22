#!/bin/bash
set -euo pipefail

echo "==> Running one-tree diagnostic benchmarks (not comparable history)..."
echo "==> Ensuring output directories exist..."
mkdir -p .perf

echo "==> Building agent-statusbar..."
bun run build

# Environment isolation. One cache root holds every reading, so isolating the benchmark is
# isolating that root rather than naming each cache file by hand.
AGENT_STATUSBAR_CACHE_DIR=$(mktemp -d "${TMPDIR:-/tmp}/agent-statusbar-benchmark-cache.XXXXXX")
export AGENT_STATUSBAR_CACHE_DIR
export AGENT_STATUSBAR_CONFIG="/dev/null"
# An inherited override would outrank the COLUMNS=120 the Claude scenarios pin below.
unset AGENT_STATUSBAR_COLUMNS
repo_root=$(git rev-parse --show-toplevel)
payload_tmpdir=$(mktemp -d "${TMPDIR:-/tmp}/agent-statusbar-benchmark-payload.XXXXXX")

claude_transcript="$payload_tmpdir/claude-transcript.jsonl"
bun scripts/perf/bench-transcript.ts "$claude_transcript"

claude_payload="$payload_tmpdir/claude-payload.json"
bun scripts/perf/fill-placeholders.ts "testdata/bench/claude-payload.json" \
  --repo="$repo_root" \
  --transcript="$claude_transcript" > "$claude_payload"

antigravity_transcript="$payload_tmpdir/antigravity-transcript.jsonl"
bun scripts/perf/bench-transcript.ts --antigravity "$antigravity_transcript"

antigravity_payload="$payload_tmpdir/antigravity-payload.json"
bun scripts/perf/fill-placeholders.ts "testdata/bench/antigravity-payload.json" \
  --cwd="$repo_root" \
  --transcript="$antigravity_transcript" > "$antigravity_payload"

# Robust cleanup trap
cleanup() {
  echo "==> Cleaning up temporary benchmark cache files..."
  rm -rf "$AGENT_STATUSBAR_CACHE_DIR" "$payload_tmpdir"
}
trap cleanup EXIT

# The runtime floor: an empty program compiled the way the render is, timed in Scenarios E and F.
# perf-compare's engine prints package.json's `build` script with the entry point and the binary
# swapped for the floor's, so the floor gets the render's flags and codesign step without this script
# restating either, and a flag change reaches both.
echo "==> Building the runtime floor..."
floor_source="$payload_tmpdir/empty.ts"
floor_binary="$payload_tmpdir/runtime-floor"
printf '0;\n' > "$floor_source"
floor_build_command=$(bun scripts/perf/performance-comparison.ts build-command package.json \
  "$(command -v bun)" "$floor_source" "$floor_binary")
sh -c "$floor_build_command"

# Warm Cache scenario setup: populate the reading store the way a real render does.
# Every reading in the store is
# written by rendering, so one render is both the honest seed and the only one that cannot drift
# out of step with what the readings actually are.
echo "==> Setting up warm cache..."
seed_warm_cache() {
  ./dist/agent-statusbar statusline < "$antigravity_payload" > /dev/null
}
seed_warm_cache

# Descriptor discipline, shared by every scenario below.
#
# `--output=pipe` rather than hyperfine's default `/dev/null`, because a statusline is handed a pipe
# and `/dev/null` is a character device. The difference is not cosmetic: `/dev/null` passes the
# terminal guard in `src/platform/systemInfo.ts`, so a render that skips building the stdout stream shim when
# stdout cannot be a terminal measures as free here while being worth 2.2 ms in production.
# `--input` supplies descriptor 0 the way a shell redirect would, minus the shell.
#
# `-N` then removes the shell itself. Every scenario below is a plain program with arguments, with
# no redirect and no `cd`, so nothing needs one, and a shell inside the timed
# region is a second process in every sample that is not the thing being measured.
render_flags=(--warmup 5 --output=pipe -N)

echo "==> Running Scenario A (Antigravity Warm Cache)..."
# The Antigravity fixture pins terminal_width at 84, so Scenarios A and B intentionally benchmark 84 columns.
hyperfine "${render_flags[@]}" \
  --input "$antigravity_payload" \
  --export-markdown .perf/warm_cache_results.md \
  --export-json .perf/warm_cache_results.json \
  -n bun_ts "bun src/main.ts statusline" \
  -n binary "./dist/agent-statusbar statusline"

echo "==> Running Scenario B (Antigravity Cold Cache)..."
# A cold render starts a detached `__refresh` child, for the cache's first sweep if not for Git status,
# and the child outlives it and keeps writing into the cache. A bare `rm -rf` racing that child fails outright ("Directory not empty") on some
# iterations, and on the rest lets the child publish into the next render, which is then not cold.
# Poll for live `.owner` claim files inside this benchmark's own `AGENT_STATUSBAR_CACHE_DIR` (at most 2 s)
# instead of scanning host-wide processes, so unrelated agent-statusbar sessions never stall the run.
wait_for_refresh="$payload_tmpdir/wait-for-refresh.sh"
cat > "$wait_for_refresh" <<'EOF'
#!/bin/sh
i=0
while [ -d "$AGENT_STATUSBAR_CACHE_DIR" ] && [ -n "$(find "$AGENT_STATUSBAR_CACHE_DIR" -type f -name '*.owner' 2>/dev/null)" ] && [ "$i" -lt 200 ]; do
  sleep 0.01
  i=$((i + 1))
done
EOF
chmod +x "$wait_for_refresh"
reset_cold_cache="$payload_tmpdir/reset-cold-cache.sh"
cat > "$reset_cold_cache" <<EOF
#!/bin/sh
"$wait_for_refresh"
exec rm -rf "$AGENT_STATUSBAR_CACHE_DIR"
EOF
chmod +x "$reset_cold_cache"
hyperfine "${render_flags[@]}" \
  --input "$antigravity_payload" \
  --export-markdown .perf/cold_cache_results.md \
  --export-json .perf/cold_cache_results.json \
  --prepare "$reset_cold_cache" \
  -n bun_ts "bun src/main.ts statusline" \
  -n binary "./dist/agent-statusbar statusline"

echo "==> Running Scenario C (Claude Code Statusline)..."
# Claude's statusline payload never carries terminal_width; Claude Code passes the width as
# COLUMNS instead, so this scenario hands the render COLUMNS=120 the way Claude does, at the same
# width `perf-compare` pins for Claude. Without it the render would measure the 80-column fallback,
# a width and a layout no Claude render with a terminal gets.
COLUMNS=120 hyperfine "${render_flags[@]}" \
  --input "$claude_payload" \
  --export-markdown .perf/claude_results.md \
  --export-json .perf/claude_results.json \
  -n bun_ts "bun src/main.ts statusline" \
  -n binary "./dist/agent-statusbar statusline"

echo "==> Running Scenario D (Claude Code Minimal)..."
# The smallest render this tool performs: the minimal payload, run outside a repository so
# process.cwd() cannot trigger Git discovery. hyperfine is invoked from inside that directory rather
# than asked to `cd` within the timed command, because the `cd` is not part of a render.
#
# This scenario is not the true render floor, and Scenario E is why.
# It is a Claude render, so it gets Scenario C's COLUMNS=120, as does Scenario E's render arm.
(
  cd "$payload_tmpdir"
  COLUMNS=120 hyperfine "${render_flags[@]}" \
    --input "$repo_root/testdata/bench/claude-minimal-payload.json" \
    --export-markdown "$repo_root/.perf/claude_minimal_results.md" \
    --export-json "$repo_root/.perf/claude_minimal_results.json" \
    -n bun_ts "bun '$repo_root/src/main.ts' statusline" \
    -n binary "'$repo_root/dist/agent-statusbar' statusline"
)

echo "==> Running Scenario E (Startup Floor)..."
# How much of a render is agent-statusbar at all. Every arm is a compiled binary handed Scenario D's
# payload in Scenario D's directory, so the arms differ only in how much of agent-statusbar runs:
#   - runtime_floor: the empty program built above, Bun starting a compiled binary and exiting. No
#     change to this repository can make a render cheaper than this.
#   - cli_entry: `--version`, the CLI entry, the dispatcher and the version command. Commands are
#     registered lazily, so this evaluates no render module; it is not the floor.
#   - minimal_render: Scenario D's binary render.
# agent-statusbar's own work on a render is minimal_render minus runtime_floor, and cli_entry minus
# runtime_floor is the CLI entry's share of it. Judge those differences in instructions, which
# repeat between runs where wall time drifts with the machine; scripts/perf/benchmark-summary.ts lists both.
(
  cd "$payload_tmpdir"
  COLUMNS=120 hyperfine "${render_flags[@]}" \
    --input "$repo_root/testdata/bench/claude-minimal-payload.json" \
    --export-markdown "$repo_root/.perf/startup_floor_results.md" \
    --export-json "$repo_root/.perf/startup_floor_results.json" \
    -n runtime_floor "'$floor_binary'" \
    -n cli_entry "'$repo_root/dist/agent-statusbar' --version" \
    -n minimal_render "'$repo_root/dist/agent-statusbar' statusline"
)

echo "==> Running Scenario F (Claude Code Real Cadence)..."
# Every scenario above runs its samples back to back, and a status line never runs that way: Claude
# Code renders after its 300 ms debounce or on its refreshInterval tick. A render that follows an
# idle gap can take longer at the same instruction count, so back-to-back wall times
# understate what a user waits for. Each sample here first waits out refresh children, with Scenario B's waiter, and
# then Claude's 0.3 s debounce. Its wall time is the user-facing figure, and its instructions should
# match Scenario C's binary arm. The runtime_floor arm takes the same gap, which shows how much of
# what the gap costs is not agent-statusbar's work.
#
# Hyperfine counts the prepare step against its time budget, so the gap alone would hold it to its
# minimum run count; the runs are pinned instead.
cadence_gap="$payload_tmpdir/cadence-gap.sh"
cat > "$cadence_gap" <<EOF
#!/bin/sh
"$wait_for_refresh"
exec sleep 0.3
EOF
chmod +x "$cadence_gap"
COLUMNS=120 hyperfine "${render_flags[@]}" --runs 30 \
  --input "$claude_payload" \
  --export-markdown .perf/cadence_results.md \
  --export-json .perf/cadence_results.json \
  --prepare "$cadence_gap" \
  -n binary "./dist/agent-statusbar statusline" \
  -n runtime_floor "'$floor_binary'"

echo "==> Running Scenario G (Claude Code Authored Config)..."
# Every other scenario reads no config file, the trusted-defaults path, so the path every
# user with a config file renders through goes untimed there. These two arms differ only in the
# config they read: `bare` reads none, and `authored` reads the small committed document that
# perf-compare's `--config=authored` reads, the counterpart with comparable history. Both start
# through `env`, so both pay the same extra exec. One authored render seeds the cache first.
authored_config="$repo_root/testdata/bench/authored-config.toml"
AGENT_STATUSBAR_CONFIG="$authored_config" COLUMNS=120 \
  ./dist/agent-statusbar statusline < "$claude_payload" > /dev/null
COLUMNS=120 hyperfine "${render_flags[@]}" \
  --input "$claude_payload" \
  --export-markdown .perf/authored_config_results.md \
  --export-json .perf/authored_config_results.json \
  -n bare "env AGENT_STATUSBAR_CONFIG=/dev/null ./dist/agent-statusbar statusline" \
  -n authored "env AGENT_STATUSBAR_CONFIG='$authored_config' ./dist/agent-statusbar statusline"

echo "==> Running Scenario H (Claude Code Subagent Batch)..."
# The agent-panel row's path: Claude Code's mod lists the agents once, runs this
# command once for the whole batch through `$.process.run`, and draws every row from what it
# printed. The batch is 20 agents, well under the 64 that may run at once by default
# (CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS) and more than most sessions have: twelve rows at 116 columns
# and eight at 112, each with its own `columns`, so the per-task width override is exercised. The mod
# waits 150 ms to fold changes into one run, so each sample waits that long first, and the runtime floor takes the same gap. The mod never waits on
# this command to draw a row (its render hook answers from a cache), so the figure is how stale a
# row can be after a change, not a render cost; Claude Code's own first-answer window for a row is
# 300 ms. What `$.process.run` adds inside Claude Code's hooks worker is not measured here.
coalesce_gap="$payload_tmpdir/coalesce-gap.sh"
cat > "$coalesce_gap" <<EOF
#!/bin/sh
exec sleep 0.15
EOF
chmod +x "$coalesce_gap"
COLUMNS=120 hyperfine "${render_flags[@]}" --runs 30 \
  --input testdata/bench/subagent-batch.json \
  --export-markdown .perf/subagent_batch_results.md \
  --export-json .perf/subagent_batch_results.json \
  --prepare "$coalesce_gap" \
  -n batch_20 "./dist/agent-statusbar agent-panel claude" \
  -n runtime_floor "'$floor_binary'"

echo "==> Running Scenario I (Claude Code Stale Git Status)..."
# What a render pays to refresh Git status. Scenario C renders back to back inside the reading's 1 s
# lifetime, so almost none of its samples do, while Claude's idle tick is 10 s apart and does almost
# every time. The arms differ only in that lifetime: `fresh` outlives the run, and at 1 ms `stale`
# finds the last status too old in every sample. It then runs `git status` itself, or, in a checkout
# where the last run was too slow for that, draws the old status and starts a refresh child.
# Each sample first waits out any child, so no render shares the machine with one.
COLUMNS=120 hyperfine "${render_flags[@]}" --runs 30 \
  --input "$claude_payload" \
  --export-markdown .perf/stale_git_results.md \
  --export-json .perf/stale_git_results.json \
  --prepare "$wait_for_refresh" \
  -n fresh "env AGENT_STATUSBAR_GIT_CACHE_TTL_MS=600000 ./dist/agent-statusbar statusline" \
  -n stale "env AGENT_STATUSBAR_GIT_CACHE_TTL_MS=1 ./dist/agent-statusbar statusline"

echo "==> Generating CPU Profile..."
# Profile the shipped binary (bytecode, minified) rather than `bun src/main.ts`, because the source run
# mostly measured module loading. 100 µs gives a usable sample count where the 1 ms default gave a handful.
# The binary is minified, so locations read `/$bunfs/root/agent-statusbar:<line>`; names come from native frames
# and whatever survives minification.
# BUN_OPTIONS is inherited by the detached `__refresh` child a render may spawn, and that child writes
# a profile of its own; so every profile goes to a scratch directory and only the render's, named by
# its PID, is kept.
cpu_prof_dir=$(mktemp -d "${TMPDIR:-/tmp}/agent-statusbar-cpu-prof.XXXXXX")
BUN_OPTIONS="--cpu-prof-md --cpu-prof-interval=100 --cpu-prof-dir=$cpu_prof_dir" ./dist/agent-statusbar statusline < "$antigravity_payload" > /dev/null &
render_pid=$!
wait "$render_pid"
cp "$cpu_prof_dir"/CPU.*."$render_pid".*.md .perf/cpu_profile.md
rm -rf "$cpu_prof_dir"

echo "==> Summarizing instructions and wall time..."
# Hyperfine's markdown exports carry wall time only; its JSON exports also carry the instruction and
# cycle counters, the signal that repeats between runs. The summary reads every JSON export above.
bun scripts/perf/benchmark-summary.ts .perf/warm_cache_results.json \
  .perf/cold_cache_results.json \
  .perf/claude_results.json \
  .perf/claude_minimal_results.json \
  .perf/startup_floor_results.json \
  .perf/cadence_results.json \
  .perf/authored_config_results.json \
  .perf/subagent_batch_results.json \
  .perf/stale_git_results.json

echo "==> Benchmarks complete!"
echo "Warm Cache results saved to .perf/warm_cache_results.md"
echo "Cold Cache results saved to .perf/cold_cache_results.md"
echo "Claude Code results saved to .perf/claude_results.md"
echo "Claude Code Minimal results saved to .perf/claude_minimal_results.md"
echo "Startup floor results saved to .perf/startup_floor_results.md"
echo "Real-cadence results saved to .perf/cadence_results.md"
echo "Authored config results saved to .perf/authored_config_results.md"
echo "Subagent batch results saved to .perf/subagent_batch_results.md"
echo "Stale Git status results saved to .perf/stale_git_results.md"
echo "CPU profile saved to .perf/cpu_profile.md"
