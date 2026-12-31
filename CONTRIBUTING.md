# Contributing

## Setup

You need [Bun](https://bun.sh). Bun's version is pinned in `package.json` under `packageManager`, and CI reads it from there, so match it rather than guessing. The gate also needs [Node.js](https://nodejs.org) and `python3` on `PATH`: the tooling suite's stub executables and npm launcher shim are Node scripts, and one platform test drives a pseudo-terminal with Python. GitHub's hosted runners ship both. If you prefer `just`, the repository's `justfile` wraps these `bun run` scripts, though `just` is optional.

```sh
bun install          # dependencies
bun run setup:hooks  # install the git hook; this is not agent-statusbar setup
bun run build        # produce the compiled dist/agent-statusbar binary
```

You do not need Antigravity CLI (`agy`) or Claude Code installed to build or test. You do need one
of them to see the status line render against a live agent.

## The gate

One command decides whether a change is acceptable:

```sh
bun run verify
```

It chains the file-hygiene hooks, format check, type-aware lint, the primary test suite, the same
suite compiled ahead of time, the tooling suite and `bun run mod`, and exits non-zero on any failure. The advisory Antigravity plugin
check, `bun run agy-plugin`, runs last and never changes the exit status. The fourth
step is wider than it looks: `bun run test` runs `tsc --noEmit` and a full compiled build before a
single test executes, so a type error or a broken binary fails the gate without ever reaching an
assertion. CI runs exactly this and nothing else, so a green `bun run verify` locally is the same
answer CI will give, with one exception: `bun run mod` checks the Claude Code mod in
`plugins/claude/` (a **mod** is a Claude Code plugin whose code registers hooks, which Claude Code
runs when its events happen; this one registers a `ui.render` hook for the `AgentRow` component in
`plugins/claude/hooks/register.ts`, and that hook supplies the body of the agent-panel rows) with
Claude Code's own
`claude plugin validate --strict`, which typechecks the mod's TypeScript against the engine's
types, and `claude plugin test`, under a throwaway `HOME`. The repository's
`tsc` and type-aware lint leave `plugins/claude/` out, since only the engine has those types; a
second lint run without type awareness covers `plugins/claude/hooks/` and `plugins/claude/tests/`. CI
installs a pinned Claude Code first and, with `CI` set, fails the step if `claude` is missing. A
local run without `claude` says it skipped them and stays green, so it can pass a mod change CI
will fail; install Claude Code to see CI's answer.

`bun run test:aot` runs the primary suite again with `bun test --aot`, which compiles the code ahead
of time as `bun run build` does. Bun calls that mode experimental. It is in the gate because the
released binary is compiled, so a defect in Bun's compiler would otherwise first show there. It does
not cover `--trim` or `--minify`: only the tests that run `dist/agent-statusbar` do. When it alone
fails, suspect the compiler before the code.

Both suites run with `bun test --parallel=6`: six worker processes, however many cores there are.
Several checkouts are often tested at once on one machine, where a worker per core holds far more
memory and finishes no sooner. Workers share out test files, never the tests inside one, so the
slowest file sets the least time a suite can take: split one that grows slow by subject, as
`test/tooling/perfCompare*.test.ts` are. A test may not depend on another file having run, or on
having the machine to itself.

The first step is `bun run hooks`, which runs the builtin file-hygiene hooks of
[prek](https://github.com/j178/prek) over every file. It skips the three local hooks — `oxfmt`,
`oxlint` and `typecheck` — because those are the gate's own next steps. **This step may rewrite your
working tree.** Two of the hooks, `trailing-whitespace` and `end-of-file-fixer`, have no check-only
mode; when they find something they correct the file _and_ exit non-zero. So a red run here often
means the fix is already applied and the change just needs staging, not that anything is left to do
by hand. The same applies to `oxfmt` at commit time, which reformats files in place, markdown
included.

prek is pinned as a dev dependency, so `bun install` provides the binary and every caller — the
gate, the git hook, and CI — runs the version `bun.lock` names. `bun run setup:hooks` installs the
git hook and is the whole of that script; the gate runs the hooks through `bun run hooks` without it.

`bun run fallow` is advisory and deliberately outside the gate. It reports dead code, duplication and
complexity hotspots — whole-project facts that oxlint cannot see, because oxlint reads one file at
a time and cannot tell that an export has no importer anywhere. A fallow finding does not block a
merge and never will: a green `bun run verify` has to stay the same answer CI gives, and adding a
second thing that can fail would break that. Run it when you are cleaning up, not when you are
trying to land. Its policy lives in `.fallowrc.json`, where every entry is narrow enough to
explain in one sentence.

Without coverage data, fallow estimates each function's CRAP score from how often it is
referenced, and that estimate overstates risk in well-tested code. `bun run fallow:coverage` runs the
coverage suite and scores CRAP from the lines the tests actually ran. fallow cannot read Bun's lcov,
so `scripts/lcov-to-istanbul.ts` converts it to an Istanbul map first. That map counts lines, not
expressions, and covers only files the suite loads, so tooling-only scripts keep the estimate. Once
`coverage/coverage-final.json` exists, plain `bun run fallow` picks it up too, even after the code
moves on; `bun run clean` removes it.

`bun run agy-plugin` checks the Antigravity plugin in `plugins/antigravity/` with Antigravity's own
validator, `agy plugin validate --strict`, which applies the rules the CLI loads a plugin by. Run it
after changing `plugins/antigravity/plugin.json` or the bundled skill
`plugins/antigravity/skills/agent-statusbar/SKILL.md`. `bun run verify` runs it last but never fails on it: a
warning or error prints the validator's report and leaves the gate's exit status alone. Without
`agy` on PATH it says it skipped and exits 0, with or without `CI` set, so CI never runs it.

The README screenshot, `docs/preview.png`, is made with [VHS](https://github.com/charmbracelet/vhs):
run `vhs docs/preview.tape` after `bun run build`. It is not part of the gate.

## What a change is expected to carry

**A test that fails when the fix is reverted.** Not a test that passes with the fix in place, which
is a weaker thing. Before opening a pull request, revert your production change, confirm the new
test goes red, and restore it. A test that survives that inversion has not proved what it claims.

**Real-adapter coverage where the in-memory model stops.** Filesystem tests use a deliberately small
in-memory model. `MockPlatformRuntime` follows a recorded symbolic link when that link is the final
component passed to an operation such as `statSync` or `readdirSync`; only `realpathSync` resolves
links in intermediate path components. Recursive code must classify every entry with `lstatSync`
before descending, unless entering linked directories is its documented purpose; then it must enter
each real path once and bound the whole walk, as `countRuleFiles` in
`src/workspace/workspaceContext.ts` does. Keep real-adapter coverage whenever behavior depends on filesystem semantics
outside the model, including intermediate-component link resolution.

**Evidence rather than assertion.** If a change rests on a measurement, include the measurement. If
it rests on a claim about what some other code does, cite that code by its file and symbol, never
by line number, because a line number goes stale on any edit above it. Write the citation as one
code span, `src/statusline/layout.ts frameFor`, as a symbol span followed by its path span,
`frameFor` (`src/statusline/layout.ts`), or as symbol spans followed by "in" and their path span,
`frameFor` and `Frame.overflow` in `src/statusline/layout.ts`, and name the enclosing function
when the claim is about a statement inside one. Descriptions of behaviour that nobody checked are
how documentation and tests drift apart.

**Scope that matches its message.** One concern per commit. If fixing a thing reveals a second
thing, say so in the pull request rather than folding it in.

## Performance benchmarking

`./scripts/perf/benchmark.sh` and `./scripts/perf/perf-compare.sh` run [hyperfine](https://github.com/sharkdp/hyperfine) (the optional `justfile` also wraps them as `just performance`, `just perf-breakdown`, `just perf-oversized`, `just perf-compare`, and `just perf-compare-diagnostic`). `./scripts/perf/perf-compare.sh` requires hyperfine 2, taken from `PERF_COMPARE_HYPERFINE_BIN` or else from `PATH`, and refuses any other major version before it builds anything; `./scripts/perf/benchmark.sh` runs the `hyperfine` on `PATH` and does not check its version.

`./scripts/perf/benchmark.sh` rebuilds the current tree, measures warm and cold Antigravity paths plus Claude
status-line paths, writes one-tree diagnostic artifacts under the gitignored `.perf/`, and generates
a CPU profile. Beside `--version` and the minimal render it times a runtime floor, an empty program
built with the same flags, which separates Bun's own startup from agent-statusbar's work. A real-cadence
scenario waits out Claude's 300 ms debounce before each render, because back-to-back samples
understate what a user waits for, an authored-config scenario times the same render reading no
config file and reading the committed
[`testdata/bench/authored-config.toml`](testdata/bench/authored-config.toml), and a subagent-batch
scenario times one `agent-panel` run for a 20-agent panel,
[`testdata/bench/subagent-batch.json`](testdata/bench/subagent-batch.json), as the agent-panel mod
runs it. A stale-Git scenario times a render that has to refresh Git status beside one that does not.
It ends by printing every command's median wall time, instructions and CPU cycles.
`./scripts/perf/benchmark.sh` does not record comparable history. `bun scripts/perf/perf-breakdown.ts [payload]` times isolated Claude status-line components for one payload, `testdata/bench/claude-payload.json` by default. `scripts/perf/oversized-transcript.ts` generates oversized-record transcripts in a throwaway directory (never committed) for timing that breakdown.

Use `./scripts/perf/perf-compare.sh --repeat=3 <ref>` for the local compiled-binary cold-and-warm comparison. It requires an
explicit reference and a clean tip, builds each side once, and measures both scenarios in three
counterbalanced blocks (`ref`/`tip`, `tip`/`ref`, `ref`/`tip`) with three warmups and 20 samples per
command. Every timed warm render gets fresh side-specific state, exactly one untimed seed, and up to
two seconds for a published Git cache result. Cold, seed, and warmed outputs must each be
byte-identical between sides; a mismatch, settlement timeout, or reference with no published cache
is non-comparable and records nothing. The record is the comparison's full JSON result; it is kept only when `PERF_COMPARE_RECORD_OUTPUT` names a path, and otherwise goes to the run's temporary directory, which is removed when the run ends. Every render reads no config file
(`AGENT_STATUSBAR_CONFIG=/dev/null`) unless you run
`./scripts/perf/perf-compare.sh --config=authored --repeat=3 <ref>`, which points both sides at the
committed [`testdata/bench/authored-config.toml`](testdata/bench/authored-config.toml) so the
authored configuration path is what gets measured. `--provider=claude|antigravity` (default `antigravity`) selects the render fixture and environment.

Cold and warm verdicts are independent and never netted. A clean comparison prints its cold and warm
verdicts, and a cold or warm regression makes the command exit nonzero. Nothing is written to the
repository. Run `./scripts/perf/perf-compare.sh --diagnostic <ref>` to measure a dirty tip: it runs both scenarios
and classifies its record `diagnostic-only`, never `acceptance`. Performance timing is a local review tool and never
a CI or `bun run verify` gate.

To measure a Bun upgrade, hold the commit constant and vary the Bun:
`./scripts/perf/perf-compare.sh --bun-ref=<path to the other bun> --repeat=3 [<commit>]` builds the
commit, `HEAD` by default, with that Bun on the ref side and the harness Bun
(`PERF_COMPARE_BUN_BIN`, else the Bun on `PATH`) on the tip side, and judges each scenario on median
instructions.

## Conventions

- Commit messages follow Conventional Commits: `fix(usage):`, `docs(surface):`, `chore(privacy):`.
  Write the body in prose and say why, not what; the diff already says what.
- `README.md` and `docs/` describe current behaviour. Changing behaviour means updating them in the
  same pull request.
- A test file that covers one module is named after it, as `test/<dir>/<module>.test.ts`; a test of
  behaviour across modules is named after that behaviour.

## Reporting a security problem

Do not open a public issue. See [SECURITY.md](SECURITY.md).
