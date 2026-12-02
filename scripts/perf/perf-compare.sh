#!/usr/bin/env bash
# Build both sides once, then delegate the complete cold+warm comparison to the typed engine. The
# commit axis builds two revisions with one Bun; the Bun axis (--bun-ref) one revision with two.

set -euo pipefail

diagnostic=false
provider=antigravity
config=bare
repeat_count=1
requested_ref=
bun_ref=
options="[--diagnostic] [--provider=claude|antigravity] [--config=bare|authored] [--repeat=N]"
usage="Usage: $0 $options <ref>
       $0 --bun-ref=<path to a bun binary> $options [<commit>]"
while [[ $# -gt 0 ]]; do
  case $1 in
    --help|-h)
      echo "$usage"
      echo "Build each side once and compare cold plus deterministically seeded warm renders locally."
      echo "The commit axis (the first form) builds <ref> and the tip with the harness Bun: PERF_COMPARE_BUN_BIN, else bun on PATH. If the two builds would report different Bun versions it refuses before building, naming both."
      echo "--bun-ref=<path> is the Bun axis: it builds one <commit>, default HEAD, on both sides, the ref side with the given Bun binary and the tip side with the harness Bun. A path that is not an executable reporting a Bun version is refused before any build. Each scenario is judged on median instructions: below -1% is an improvement, above +1% a regression; wall time is recorded but decides nothing. Hyperfine must report instructions, or nothing is recorded. Each side also compiles and times an empty program with its own Bun, the runtime floor, which is recorded and decides nothing."
      echo "Every build runs the selected Bun's build subcommand with the flags of that side's own package.json build script, which must begin with 'bun build '; install, the engine and the prepare and seed steps run on the harness Bun."
      echo "Normal mode requires a clean tip and prints the cold and warm verdicts; a regression exits nonzero. Nothing is written to the repository; set PERF_COMPARE_RECORD_OUTPUT to a path to keep the full JSON record."
      echo "--diagnostic permits dirty measurement, runs both scenarios, classifies its record diagnostic-only, and is never acceptance evidence."
      echo "--provider selects the render fixture and environment; the default is antigravity."
      echo "--config=authored hands both sides AGENT_STATUSBAR_CONFIG=testdata/bench/authored-config.toml instead of /dev/null, so the authored configuration path is what gets timed; the default is bare."
      echo "--repeat reruns the paired comparison with the already-built binaries; the default is 1 and acceptance requires at least 3."
      echo "Timed renders run without a shell and are given a pipe on stdout, which is what a statusline really gets; measuring against /dev/null hides work that only happens when stdout cannot be a terminal."
      echo "Requires Hyperfine 2 (PERF_COMPARE_HYPERFINE_BIN, else hyperfine on PATH); any other major is refused before anything is built."
      echo "Claude renders are handed COLUMNS=120, as Claude Code passes it to a status-line command; Antigravity renders take the width their fixture pins."
      exit 0
      ;;
    --diagnostic)
      diagnostic=true
      ;;
    --provider=claude|--provider=antigravity)
      provider=${1#--provider=}
      ;;
    --provider=*)
      echo "Unsupported provider: ${1#--provider=}" >&2
      exit 2
      ;;
    --config=bare|--config=authored)
      config=${1#--config=}
      ;;
    --config=*)
      echo "Unsupported config: ${1#--config=}" >&2
      exit 2
      ;;
    --repeat=*)
      repeat_count=${1#--repeat=}
      if [[ ! $repeat_count =~ ^[1-9][0-9]*$ ]]; then
        echo "--repeat must be an integer of at least 1, received: $repeat_count" >&2
        exit 2
      fi
      ;;
    --bun-ref=*)
      bun_ref=${1#--bun-ref=}
      if [[ -z $bun_ref ]]; then
        echo "--bun-ref needs the path to a bun binary" >&2
        exit 2
      fi
      ;;
    -*)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
    *)
      if [[ -n $requested_ref ]]; then
        echo "$usage" >&2
        exit 2
      fi
      requested_ref=$1
      ;;
  esac
  shift
done
axis=commit
if [[ -n $bun_ref ]]; then
  axis=bun
fi
if [[ -z $requested_ref ]]; then
  if [[ $axis == commit ]]; then
    echo "$usage" >&2
    exit 2
  fi
  requested_ref=HEAD
fi
if [[ $diagnostic == false && $repeat_count -lt 3 ]]; then
  echo "Acceptance comparisons require --repeat=3 or greater; received --repeat=$repeat_count. Use --diagnostic for exploratory runs." >&2
  exit 2
fi

repo_root=$(git rev-parse --show-toplevel)

engine="$repo_root/scripts/perf/performance-comparison.ts"
if [[ $provider == claude ]]; then
  fixture_source="$repo_root/testdata/bench/claude-payload.json"
  fixture_width=0
else
  fixture_source="$repo_root/testdata/bench/antigravity-payload.json"
  fixture_width=84
fi
authored_config="$repo_root/testdata/bench/authored-config.toml"
bun_bin=${PERF_COMPARE_BUN_BIN:-$(command -v bun)}
hyperfine_bin=${PERF_COMPARE_HYPERFINE_BIN:-$(command -v hyperfine || true)}
if [[ -z $hyperfine_bin ]]; then
  echo "Hyperfine not found; perf-compare requires Hyperfine 2. Refusing before build or timing." >&2
  exit 2
fi
# The engine passes Hyperfine 2's flags and parses Hyperfine 2's export, so any other
# major is refused here, before anything is installed, built, timed or recorded.
hyperfine_version_output=$("$hyperfine_bin" --version 2>/dev/null || true)
hyperfine_version=${hyperfine_version_output#hyperfine }
if [[ ! $hyperfine_version =~ ^([0-9]+)\.[0-9]+\.[0-9]+ ]]; then
  echo "Cannot read a Hyperfine version from $hyperfine_bin --version (got: ${hyperfine_version_output:-nothing}); perf-compare requires Hyperfine 2. Refusing before build or timing." >&2
  exit 2
fi
if [[ ${BASH_REMATCH[1]} != 2 ]]; then
  echo "Hyperfine $hyperfine_version found at $hyperfine_bin; perf-compare requires Hyperfine major version 2. Refusing before build or timing." >&2
  exit 2
fi

# The first line `<bun> --version` prints in <directory>, when it reads as a Bun version. Asked in
# the side's own tree, because a version manager's `bun` shim answers per directory, and that is
# the Bun the side's build would get.
read_bun_version() {
  local bun=$1 directory=$2 output
  output=$(cd "$directory" && "$bun" --version 2>/dev/null) || return 1
  output=${output%%$'\n'*}
  [[ $output =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] || return 1
  printf '%s' "$output"
}

# The Bun axis's ref Bun is refused before anything is resolved, installed or built.
if [[ $axis == bun ]]; then
  if [[ $bun_ref != /* ]]; then
    bun_ref="$PWD/$bun_ref"
  fi
  if [[ -d $bun_ref || ! -x $bun_ref ]] || ! read_bun_version "$bun_ref" "$PWD" >/dev/null; then
    echo "--bun-ref=$bun_ref is not an executable that reports a Bun version; refusing before build or timing." >&2
    exit 2
  fi
fi
warmup_count=${PERF_COMPARE_WARMUP_COUNT:-3}
run_count=${PERF_COMPARE_RUN_COUNT:-20}
settlement_timeout_ms=${PERF_COMPARE_SETTLEMENT_TIMEOUT_MS:-2000}
temporary_root=$(mktemp -d "${TMPDIR:-/tmp}/agent-statusbar-perf-compare.XXXXXX")
temporary_git_dir="$temporary_root/repository.git"
ref_worktree="$temporary_root/ref"
tip_worktree="$temporary_root/tip"
scenario_root="$temporary_root/scenario"
scenario_workspace="$scenario_root/agent-statusbar"
floor_root="$temporary_root/floor"
record_output=${PERF_COMPARE_RECORD_OUTPUT:-$temporary_root/record.json}

cleanup() {
  git --git-dir="$temporary_git_dir" worktree remove --force "$ref_worktree" >/dev/null 2>&1 || true
  git --git-dir="$temporary_git_dir" worktree remove --force "$tip_worktree" >/dev/null 2>&1 || true
  rm -rf -- "$temporary_root"
}
trap cleanup EXIT

if ! ref_commit=$(git -C "$repo_root" rev-parse --verify "${requested_ref}^{commit}" 2>/dev/null); then
  echo "Cannot resolve git ref: $requested_ref" >&2
  exit 2
fi
head_commit=$(git -C "$repo_root" rev-parse --verify HEAD)
# The tip side builds in the checkout itself, as it always has, unless the Bun axis names a commit
# other than HEAD; then both sides build from detached worktrees of that commit.
tip_commit=$head_commit
tip_tree=$repo_root
ref_build_bun=$bun_bin
if [[ $axis == bun ]]; then
  tip_commit=$ref_commit
  ref_build_bun=$bun_ref
  if [[ $tip_commit != "$head_commit" ]]; then
    tip_tree=$tip_worktree
  fi
fi
tip_build_bun=$bun_bin

if [[ ! -f "$fixture_source" ]]; then
  echo "Missing $provider fixture: $fixture_source" >&2
  exit 2
fi
if [[ $config == authored && ! -f "$authored_config" ]]; then
  echo "Missing authored config: $authored_config" >&2
  exit 2
fi
if [[ ! -f "$engine" ]]; then
  echo "Missing typed performance comparison engine: $engine" >&2
  exit 2
fi
fixture_transcript_args=()
if [[ $provider == claude ]]; then
  claude_transcript="$temporary_root/claude-transcript.jsonl"
  fixture_transcript_args=(--fixture-transcript "$claude_transcript")
  "$bun_bin" "$repo_root/scripts/perf/bench-transcript.ts" "$claude_transcript"
  fixture="$temporary_root/claude-payload.json"
  "$bun_bin" "$repo_root/scripts/perf/fill-placeholders.ts" "$fixture_source" \
    --repo="$repo_root" \
    --transcript="$claude_transcript" > "$fixture"
else
  fixture="$temporary_root/antigravity-payload.json"
  "$bun_bin" "$repo_root/scripts/perf/fill-placeholders.ts" "$fixture_source" \
    --cwd="$scenario_workspace" > "$fixture"
fi

# Checked on both axes: even when the Bun axis builds its tip from a detached worktree, the checkout
# still supplies the engine and the fixtures.
tip_dirty=false
if [[ -n $(git -C "$repo_root" status --porcelain=v1 --untracked-files=all) ]]; then
  tip_dirty=true
fi
if [[ $tip_dirty == true && $diagnostic == false ]]; then
  echo "Tip worktree is dirty; refusing an acceptance comparison before build or timing. Re-run with --diagnostic for a diagnostic-only measurement." >&2
  exit 2
fi

mkdir -p "$scenario_workspace"
printf "benchmark fixture\n" > "$scenario_workspace/fixture.txt"
git -C "$scenario_workspace" init --quiet
git -C "$scenario_workspace" add fixture.txt
git -C "$scenario_workspace" \
  -c user.name="agent-statusbar Benchmark" \
  -c user.email="benchmark@agent-statusbar.invalid" \
  commit --quiet -m "benchmark fixture"
git -C "$scenario_workspace" branch -m benchmark-performance
git_cache_seed="$scenario_workspace/.git/index"

git clone --bare --shared --quiet "$repo_root" "$temporary_git_dir"
git --git-dir="$temporary_git_dir" worktree add --detach "$ref_worktree" "$ref_commit"
if [[ $tip_tree == "$tip_worktree" ]]; then
  git --git-dir="$temporary_git_dir" worktree add --detach "$tip_worktree" "$tip_commit"
fi

ref_dirty=false
if [[ -n $(git -C "$ref_worktree" status --porcelain=v1 --untracked-files=all) ]]; then
  ref_dirty=true
fi
if [[ $ref_dirty == true && $diagnostic == false ]]; then
  echo "Detached reference worktree is dirty; refusing an acceptance comparison before build or timing. Re-run with --diagnostic for a diagnostic-only measurement." >&2
  exit 2
fi
if [[ $tip_tree == "$tip_worktree" && -n $(git -C "$tip_worktree" status --porcelain=v1 --untracked-files=all) ]]; then
  tip_dirty=true
  if [[ $diagnostic == false ]]; then
    echo "Detached tip worktree is dirty; refusing an acceptance comparison before build or timing. Re-run with --diagnostic for a diagnostic-only measurement." >&2
    exit 2
  fi
fi

# Each side's Bun, as that side's tree sees it. The commit axis holds the toolchain constant, so two
# versions there mean the comparison would measure a Bun change as a code change.
if ! ref_bun_version=$(read_bun_version "$ref_build_bun" "$ref_worktree"); then
  echo "Cannot read a Bun version from $ref_build_bun --version in the ref tree; refusing before build or timing." >&2
  exit 2
fi
if ! tip_bun_version=$(read_bun_version "$tip_build_bun" "$tip_tree"); then
  echo "Cannot read a Bun version from $tip_build_bun --version in the tip tree; refusing before build or timing." >&2
  exit 2
fi
if [[ $axis == commit && $ref_bun_version != "$tip_bun_version" ]]; then
  echo "The ref build would use Bun $ref_bun_version and the tip build Bun $tip_bun_version; a commit-axis comparison needs one Bun on both sides, so nothing is built, timed or recorded. Measure a Bun change with --bun-ref." >&2
  exit 2
fi

# Every build runs the selected Bun's own build subcommand, with the flags of that side's
# package.json build script; the engine derives the command and refuses a script it cannot.
build_command_for() {
  local tree=$1
  shift
  "$bun_bin" "$engine" build-command "$tree/package.json" "$@"
}
if ! ref_build_script=$(build_command_for "$ref_worktree" "$ref_build_bun") \
  || ! tip_build_script=$(build_command_for "$tip_tree" "$tip_build_bun"); then
  exit 2
fi
floor_source="$floor_root/empty.ts"
ref_floor_binary="$floor_root/ref/runtime-floor"
tip_floor_binary="$floor_root/tip/runtime-floor"
if [[ $axis == bun ]]; then
  if ! ref_floor_script=$(build_command_for "$ref_worktree" "$ref_build_bun" "$floor_source" "$ref_floor_binary") \
    || ! tip_floor_script=$(build_command_for "$tip_tree" "$tip_build_bun" "$floor_source" "$tip_floor_binary"); then
    exit 2
  fi
fi

echo "==> Installing and building ref ${ref_commit} with Bun ${ref_bun_version}..."
(cd "$ref_worktree" && "$bun_bin" install --frozen-lockfile --ignore-scripts --silent)
(cd "$ref_worktree" && sh -c "$ref_build_script")

echo "==> Installing and building tip ${tip_commit} with Bun ${tip_bun_version}..."
(cd "$tip_tree" && "$bun_bin" install --frozen-lockfile --ignore-scripts --silent)
(cd "$tip_tree" && sh -c "$tip_build_script")

ref_binary="$ref_worktree/dist/agent-statusbar"
tip_binary="$tip_tree/dist/agent-statusbar"
if [[ ! -x "$ref_binary" || ! -x "$tip_binary" ]]; then
  echo "Both builds must produce an executable dist/agent-statusbar" >&2
  exit 1
fi

shell_quote() {
  local value=${1//\'/\'\\\'\'}
  printf "'%s'" "$value"
}

floor_args=()
if [[ $axis == bun ]]; then
  echo "==> Building each side's runtime floor, an empty program, with its own Bun..."
  mkdir -p "$floor_root/ref" "$floor_root/tip"
  printf '0;\n' > "$floor_source"
  (cd "$ref_worktree" && sh -c "$ref_floor_script")
  (cd "$tip_tree" && sh -c "$tip_floor_script")
  if [[ ! -x "$ref_floor_binary" || ! -x "$tip_floor_binary" ]]; then
    echo "Both runtime-floor builds must produce an executable" >&2
    exit 1
  fi
  floor_args=(
    --ref-floor-binary "$ref_floor_binary"
    --tip-floor-binary "$tip_floor_binary"
    --ref-floor-build-command "cd $(shell_quote "$ref_worktree") && $ref_floor_script"
    --tip-floor-build-command "cd $(shell_quote "$tip_tree") && $tip_floor_script"
  )
fi

config_file_args=()
if [[ $config == authored ]]; then
  config_file_args=(--config-file "$authored_config")
fi

"$bun_bin" "$engine" run \
  --axis "$axis" \
  --requested-ref "$requested_ref" \
  --ref-commit "$ref_commit" \
  --tip-commit "$tip_commit" \
  --ref-bun-version "$ref_bun_version" \
  --tip-bun-version "$tip_bun_version" \
  ${floor_args[@]+"${floor_args[@]}"} \
  --ref-dirty "$ref_dirty" \
  --tip-dirty "$tip_dirty" \
  --diagnostic "$diagnostic" \
  --ref-binary "$ref_binary" \
  --tip-binary "$tip_binary" \
  --provider "$provider" \
  --config "$config" \
  ${config_file_args[@]+"${config_file_args[@]}"} \
  --fixture "$fixture" \
  --fixture-source "$fixture_source" \
  ${fixture_transcript_args[@]+"${fixture_transcript_args[@]}"} \
  --fixture-width "$fixture_width" \
  --warmup-count "$warmup_count" \
  --run-count "$run_count" \
  --repeat-count "$repeat_count" \
  --settlement-timeout-ms "$settlement_timeout_ms" \
  --temporary-root "$temporary_root" \
  --scenario-root "$scenario_root" \
  --git-index-seed "$git_cache_seed" \
  --hyperfine-bin "$hyperfine_bin" \
  --hyperfine-version "$hyperfine_version" \
  --bun-bin "$bun_bin" \
  --module-path "$engine" \
  --record-output "$record_output" \
  --ref-install-command "cd $(shell_quote "$ref_worktree") && $(shell_quote "$bun_bin") install --frozen-lockfile --ignore-scripts --silent" \
  --tip-install-command "cd $(shell_quote "$tip_tree") && $(shell_quote "$bun_bin") install --frozen-lockfile --ignore-scripts --silent" \
  --ref-build-command "cd $(shell_quote "$ref_worktree") && $ref_build_script" \
  --tip-build-command "cd $(shell_quote "$tip_tree") && $tip_build_script"
