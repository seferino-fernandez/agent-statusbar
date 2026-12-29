# Optional convenience wrapper around the primary `bun run` scripts in `package.json`.
# List all available recipes
default:
    @just --list

# Build the standalone compiled binary (no source maps)
build:
    rm -f dist/*.map
    bun run build

# Remove generated build and test artifacts
clean:
    bun run clean

# Build once, then run the build's own setup for the selected agent(s) (default: both)
[positional-arguments]
ship *agents:
    #!/usr/bin/env sh
    set -eu
    rm -f dist/*.map
    bun run build
    if [ "$#" -eq 0 ]; then
        set -- antigravity claude
    fi
    for agent in "$@"; do
        dist/agent-statusbar setup "$agent"
    done
    echo "Shipped ($*). Restart your agent CLI to pick it up."

# Run the builtin prek file-hygiene hooks over every file
hooks:
    bun run hooks

# Full verification gate
verify:
    bun run verify

# Validate the Claude Code mod and run its tests with Claude Code's own tools
mod:
    bun run mod

# Validate the Antigravity plugin with Antigravity's own validator (advisory)
agy-plugin:
    bun run agy-plugin

# Regenerate generated docs, or pass --check to report drift without writing
docs *args:
    bun scripts/generate-config-docs.ts {{args}}

# Format source code with oxfmt
format:
    bun run format

# Run oxlint to check and fix lint issues
lint:
    bun run lint:fix

# Report dead code, duplication, and complexity hotspots (advisory; deliberately not in `verify`)
fallow:
    bun run fallow

# Report health with CRAP scored from this run's test coverage instead of fallow's estimate (advisory)
fallow-coverage:
    bun run fallow:coverage

# Run TypeScript type check (tsc --noEmit)
typecheck:
    bun run typecheck

# Run the test suite
test:
    bun run test

# Run the test suite compiled ahead of time, as the released binary is
test-aot:
    bun run test:aot

# Run tests with test coverage enabled
test-coverage:
    bun run test:coverage

# Install node_modules dependencies via bun
install:
    bun install

# Generate one-tree diagnostic benchmarks (never a comparable-history or CI gate)
performance:
    ./scripts/perf/benchmark.sh

# Break down isolated Claude statusline component timings
perf-breakdown payload="testdata/bench/claude-payload.json":
    bun scripts/perf/perf-breakdown.ts {{payload}}

# Time perf-breakdown on the generated oversized-record transcripts (never a CI gate)
perf-oversized:
    #!/usr/bin/env sh
    set -eu
    scratch="$(mktemp -d)"
    trap 'rm -rf "$scratch"' EXIT
    bun scripts/perf/oversized-transcript.ts "$scratch" "{{justfile_directory()}}"
    for shape in string-heavy structure-heavy; do
        echo "$shape"
        bun scripts/perf/perf-breakdown.ts "$scratch/$shape.json"
    done

# Compare invariant compiled-binary cold and seeded-warm renders at an explicit ref and clean tip
perf-compare ref repeat="3":
    ./scripts/perf/perf-compare.sh --repeat={{repeat}} "{{ref}}"

# Measure a possibly dirty tip; the result is diagnostic-only, never acceptance
perf-compare-diagnostic ref:
    ./scripts/perf/perf-compare.sh --diagnostic "{{ref}}"

# Install and configure prek pre-commit hooks
setup:
    bun run setup:hooks
