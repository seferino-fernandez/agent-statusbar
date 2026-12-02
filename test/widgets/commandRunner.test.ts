import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  commandReading,
  RENDER_INLINE_BUDGET_MS,
  resolveInvocation,
} from "../../src/widgets/commandRunner";
import type { CommandReadingInput } from "../../src/widgets/commandRunner";
import { createWidgetRenderContext } from "../../src/widgets/context";
import { renderWidget, renderWidgetSpans } from "../../src/widgets/catalog";
import { RefreshCommand } from "../../src/commands/refresh";
import { BunRuntimeAdapter } from "../../src/platform/platformRuntime";
import type { ExecFileSyncOptions, PlatformRuntime } from "../../src/platform/platformRuntime";
import { hudLine } from "../helpers/compose";
import { validateRows } from "../helpers/config";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { renderHud } from "../helpers/providerRegistry";
import { createReadingStore, memoizeReadingStore } from "../../src/readings/store";
import { defaultConfig } from "../../src/config/cascade";
import type { WidgetDescriptor } from "../../src/config/types";
import type { WidgetRenderContext } from "../../src/widgets/types";
import type { StyledText } from "../../src/text/styled";
import { plain } from "../helpers/ansi";
import { seedFencedReading } from "../helpers/readings";

const CWD = "/home/user/project";
const NOW = new Date("2026-08-08T12:00:00Z");

/**
 * The mock stamps written files with its own clock, and freshness compares those stamps against
 * `ctx.now`. Both have to be the same instant, set before anything is written, or every cached
 * value reads as arbitrarily fresh or stale depending on the wall clock the suite runs at.
 */
function newRuntime(): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime();
  runtime.setNow(NOW);
  runtime.setArgv(["bun", "/app/src/main.ts", "statusline"]);
  return runtime;
}

function readingInput(widget: WidgetDescriptor, cwd = CWD): CommandReadingInput {
  const invocation = resolveInvocation(widget);
  if ("error" in invocation) {
    throw new Error(invocation.error);
  }
  const interval = typeof widget.interval === "number" ? widget.interval : 10;
  return { shell: invocation.shell, cwd, intervalMs: interval * 1000 };
}

/** What a render's store answers for the widget's entry; a stale value also starts a refresh. */
function readPublishedValue(runtime: MockPlatformRuntime, widget: WidgetDescriptor): string | null {
  return createReadingStore(runtime, runtime.now())
    .open(commandReading())
    .current(readingInput(widget));
}

/** The `--input` a detached refresh carried, as the receiving command parses it. */
function handoffInput(runtime: MockPlatformRuntime, index = 0): unknown {
  const spawn = runtime.getBackgroundSpawns()[index]!;
  return JSON.parse(spawn[spawn.indexOf("--input") + 1]!);
}

/** Run the last handed-off refresh the way the detached child does. */
async function runHandoff(runtime: MockPlatformRuntime, index = 0): Promise<number> {
  const spawn = runtime.getBackgroundSpawns()[index]!;
  return new RefreshCommand().execute({
    args: spawn.slice(spawn.indexOf("__refresh") + 1),
    runtime,
    stdout: () => {},
    stderr: () => {},
  });
}

/** One render's context: its clock and its store's clock are both `now`, as the registry makes them. */
function context(runtime: PlatformRuntime, now = NOW): WidgetRenderContext {
  return createWidgetRenderContext({
    snapshot: {},
    config: { ...defaultConfig(), color: false },
    readings: { gitBranch: "main" },
    now,
    runtime,
    cwd: CWD,
    readingStore: memoizeReadingStore(runtime, now),
  });
}

describe("resolveInvocation", () => {
  test("splits a bare command on whitespace and quotes every element", () => {
    const result = resolveInvocation({
      type: "command",
      command: "git rev-parse HEAD",
    });
    expect(result).toEqual({ shell: "'git' 'rev-parse' 'HEAD'" });
  });

  test("quotes explicit args, so no argument can become shell syntax", () => {
    // The argument is a shell fragment. Quoting is what keeps it an argument.
    const result = resolveInvocation({
      type: "command",
      command: "echo",
      args: ["; rm -rf /"],
    });
    expect(result).toEqual({ shell: `'echo' '; rm -rf /'` });
  });

  test("escapes an embedded single quote rather than ending the quoted run", () => {
    const result = resolveInvocation({
      type: "command",
      command: "echo",
      args: ["it's"],
    });
    expect(result).toEqual({ shell: `'echo' 'it'\\''s'` });
  });

  test("runs a spaced command with an empty args as one executable name", () => {
    expect(resolveInvocation({ type: "command", command: "echo hello world", args: [] })).toEqual({
      shell: "'echo hello world'",
    });
  });

  test("refuses shell syntax in a bare command and names the type that accepts it", () => {
    const result = resolveInvocation({
      type: "command",
      command: "gh pr status | head -1",
    });

    if (!("error" in result)) {
      throw new Error("the command resolved to a shell invocation");
    }
    expect(result.error).toContain("'gh pr status | head -1'");
    expect(result.error).toContain("'script'");
  });

  test("passes a script through verbatim, because a shell is the point of that type", () => {
    const result = resolveInvocation({
      type: "script",
      script: "gh pr status | head -1",
    });
    expect(result).toEqual({ shell: "gh pr status | head -1" });
  });

  test("requires 'script' rather than 'command' for a script widget", () => {
    expect(resolveInvocation({ type: "script", command: "a | b" })).toEqual({
      error: "script widget needs a 'script' string",
    });
  });

  test("appends a script's args single-quoted, so they reach its last command", () => {
    expect(resolveInvocation({ type: "script", script: "echo", args: ["a b", "it's"] })).toEqual({
      shell: "echo 'a b' 'it'\\''s'",
    });
  });

  test("trims a script's trailing newline before its args, so they do not start a new command", () => {
    expect(resolveInvocation({ type: "script", script: "echo hi\n", args: ["x"] })).toEqual({
      shell: "echo hi 'x'",
    });
  });

  test("leaves a script byte-identical when it has no args, so its reading key does not move", () => {
    const source = "gh pr status | head -1\n";
    expect(resolveInvocation({ type: "script", script: source, args: [] })).toEqual({
      shell: source,
    });
    expect(resolveInvocation({ type: "script", script: source })).toEqual({ shell: source });
  });

  test("reports a missing source instead of running an empty shell", () => {
    expect(resolveInvocation({ type: "command" })).toHaveProperty("error");
    expect(resolveInvocation({ type: "script", script: "   " })).toHaveProperty("error");
  });
});

describe("command reading entry path", () => {
  test("keys on cwd, so one widget in two repositories is two readings", () => {
    const runtime = newRuntime();
    const store = createReadingStore(runtime, runtime.now());
    const shell = "'git' 'status'";
    const a = store.entryPath(commandReading(), { shell, cwd: "/repo/a", intervalMs: 0 });
    const b = store.entryPath(commandReading(), { shell, cwd: "/repo/b", intervalMs: 0 });
    expect(a).not.toBe(b);
  });

  test("hashes the invocation so no part of it can escape the cache directory", () => {
    const runtime = newRuntime();
    const entry = createReadingStore(runtime, runtime.now()).entryPath(commandReading(), {
      shell: "'cat' '../../etc/passwd'",
      cwd: CWD,
      intervalMs: 0,
    });

    expect(entry).not.toContain("..");
    expect(entry).toMatch(/\/command\/[0-9a-f]{64}$/);
  });

  test("keeps a space inside cwd or shell from merging two invocations into one entry", () => {
    const runtime = newRuntime();
    const store = createReadingStore(runtime, runtime.now());
    const a = store.entryPath(commandReading(), {
      cwd: "/work/a b",
      shell: "'ls'",
      intervalMs: 0,
    });
    const b = store.entryPath(commandReading(), {
      cwd: "/work/a",
      shell: "b 'ls'",
      intervalMs: 0,
    });
    expect(a).not.toBe(b);
  });

  test("keys two scripts that differ only in args as two readings", () => {
    const runtime = newRuntime();
    const store = createReadingStore(runtime, runtime.now());
    const a = store.entryPath(
      commandReading(),
      readingInput({ type: "script", script: "echo", args: ["a"] }),
    );
    const b = store.entryPath(
      commandReading(),
      readingInput({ type: "script", script: "echo", args: ["b"] }),
    );
    expect(a).not.toBe(b);
  });

  test("does not serve a version-1 envelope to the version-2 reading for the same input", async () => {
    const runtime = newRuntime();
    const store = createReadingStore(runtime, runtime.now());
    const input: CommandReadingInput = { shell: "'ls'", cwd: CWD, intervalMs: 60_000 };
    // Same input, same entry path as the current reading; only the envelope's `v` is old.
    const v1 = { ...commandReading(), version: 1 };
    expect(await seedFencedReading(runtime, store, v1, input, "old output")).toBe(true);

    // Control: the v1 envelope is really on disk and readable under its own version.
    expect(store.open(v1).current(input)).toBe("old output");
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);
    // The version-2 reading must treat it as a miss, never as a value.
    expect(store.open(commandReading()).current(input)).toBeNull();
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);
  });
});

describe("command widget rendering", () => {
  test("renders the cached value and starts no refresh while it is fresh", async () => {
    const runtime = newRuntime();
    const widget: WidgetDescriptor = {
      type: "command",
      command: "hostname",
      interval: 60,
    };
    await seedFencedReading(
      runtime,
      createReadingStore(runtime, runtime.now()),
      commandReading(),
      readingInput(widget),
      "workstation\n",
    );

    expect(renderWidget(widget, context(runtime))).toBe("workstation");
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);
  });

  test("still renders a stale value, and hands off the refresh that replaces it next render", async () => {
    const runtime = newRuntime();
    const widget: WidgetDescriptor = {
      type: "command",
      command: "hostname",
      interval: 0,
    };
    await seedFencedReading(
      runtime,
      createReadingStore(runtime, runtime.now()),
      commandReading(),
      readingInput(widget),
      "workstation",
    );

    // A stale reading beats a blank segment: the row keeps its shape while the value catches up.
    expect(renderWidget(widget, context(runtime))).toBe("workstation");

    const spawns = runtime.getBackgroundSpawns();
    expect(spawns).toHaveLength(1);
    // There is no shell wrapper: the refresh is this binary running one internal command.
    expect(spawns[0]?.slice(0, 4)).toEqual(["bun", "/app/src/main.ts", "__refresh", "command"]);
    expect(handoffInput(runtime)).toEqual({
      shell: "'hostname'",
      cwd: CWD,
      intervalMs: 0,
    });
  });

  test("never blocks the render on the default path", () => {
    const runtime = newRuntime();
    renderWidget({ type: "command", command: "sleep 30" }, context(runtime));

    expect(runtime.getExecCalls()).toHaveLength(0);
  });

  test("renders empty with no cache yet, rather than waiting for a first value", () => {
    const runtime = newRuntime();
    expect(renderWidget({ type: "command", command: "hostname" }, context(runtime))).toBe("");
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);
  });

  test("holds the refresh for the 60-second guard and reclaims it once the guard has passed", () => {
    // The claim files themselves are the store's grammar, asserted in `test/readings/store.test.ts`;
    // what belongs to the widget is the guard's length, seen as when a render may spawn again.
    const runtime = newRuntime();
    const widget: WidgetDescriptor = { type: "command", command: "hostname" };

    runtime.setNow(new Date(NOW.getTime() - 60_001));
    renderWidget(widget, context(runtime, runtime.now()));
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);

    // Two milliseconds short of the guard the stranded refresh still holds it.
    runtime.setNow(new Date(NOW.getTime() - 2));
    renderWidget(widget, context(runtime, runtime.now()));
    expect(runtime.getBackgroundSpawns()).toHaveLength(1);

    runtime.setNow(NOW);
    renderWidget(widget, context(runtime));
    expect(runtime.getBackgroundSpawns()).toHaveLength(2);
    // Reclaimed, the new refresh holds the guard in turn.
    renderWidget(widget, context(runtime));
    expect(runtime.getBackgroundSpawns()).toHaveLength(2);
  });

  test("publishes what the child collected, under a bounded timeout, through the store", async () => {
    const runtime = newRuntime();
    const widget: WidgetDescriptor = {
      type: "command",
      command: "hostname",
      interval: 60,
    };
    renderWidget(widget, context(runtime));
    runtime.setExecResponse("sh", "collected-value\n");

    expect(await runHandoff(runtime)).toBe(0);

    const call = runtime.getExecCalls().at(-1);
    expect(call?.command).toBe("sh");
    expect(call?.options?.timeoutMs).toBe(30_000);
    expect(call?.options?.cwd).toBe(CWD);
    expect(renderWidget(widget, context(runtime))).toBe("collected-value");
  });

  test("caps what one refresh may publish at 64 KiB", async () => {
    const runtime = newRuntime();
    const widget: WidgetDescriptor = {
      type: "command",
      command: "hostname",
      interval: 60,
    };
    renderWidget(widget, context(runtime));
    runtime.setExecResponse("sh", "x".repeat(70_000));

    expect(await runHandoff(runtime)).toBe(0);

    const published = readPublishedValue(runtime, widget);
    expect(published).toHaveLength(64 * 1024);
  });

  test("publishes a U+FFFD where the refresh's cap splits a multi-byte character", async () => {
    const runtime = newRuntime();
    const widget: WidgetDescriptor = {
      type: "command",
      command: "hostname",
      interval: 60,
    };
    renderWidget(widget, context(runtime));
    runtime.setExecResponse("sh", "x".repeat(64 * 1024 - 1) + "é");

    expect(await runHandoff(runtime)).toBe(0);

    expect(readPublishedValue(runtime, widget)).toBe("x".repeat(64 * 1024 - 1) + "\uFFFD");
  });

  test("leaves the previous reading in place when the command fails or times out", async () => {
    const runtime = newRuntime();
    const widget: WidgetDescriptor = {
      type: "command",
      command: "hostname",
      interval: 0,
    };
    await seedFencedReading(
      runtime,
      createReadingStore(runtime, runtime.now()),
      commandReading(),
      readingInput(widget),
      "previous",
    );
    renderWidget(widget, context(runtime));

    // No exec response configured: the mock answers null, which is how a timeout or a non-zero
    // exit arrives. Publishing it would replace a good reading with an empty one.
    expect(await runHandoff(runtime)).toBe(1);
    expect(readPublishedValue(runtime, widget)).toBe("previous");
  });

  test("blocks under the given bound and preserves completed stdout when timeout_ms opts in", () => {
    const runtime = newRuntime();
    runtime.setExecResponse("sh", "fresh-value\n");

    const widgets: ReadonlyArray<WidgetDescriptor> = [
      { type: "command", command: "hostname", timeout_ms: 50 },
      { type: "script", script: "hostname", timeout_ms: 50 },
    ];

    for (const widget of widgets) {
      expect(renderWidget(widget, context(runtime))).toBe("fresh-value");
    }

    for (const call of runtime.getExecCalls()) {
      expect(call.command).toBe("sh");
      expect(call.options?.timeoutMs).toBe(50);
      expect(call.options?.cwd).toBe(CWD);
      expect(call.options?.allowNonZeroExit).toBe(true);
    }
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);
  });

  test("builds no store at all on the inline timeout_ms path", () => {
    const runtime = newRuntime();
    runtime.setExecResponse("sh", "inline\n");
    // The render's store accessor builds the store on its first call, so no call means no store.
    let storesBuilt = 0;
    const ctx: WidgetRenderContext = {
      ...context(runtime),
      readingStore: () => {
        storesBuilt += 1;
        return createReadingStore(runtime, NOW);
      },
    };

    expect(renderWidget({ type: "command", command: "hostname", timeout_ms: 50 }, ctx)).toBe(
      "inline",
    );
    expect(storesBuilt).toBe(0);
  });

  describe("caps an inline run's output at 64 KiB before presenting it", () => {
    // Sanitizing strips C0 controls, so this filler costs bytes and no columns: what renders
    // after it shows whether presentation saw past the cap.
    const FILLER = String.fromCharCode(1);
    const widget: WidgetDescriptor = { type: "command", command: "hostname", timeout_ms: 50 };

    function renderInline(output: string): string {
      const runtime = newRuntime();
      runtime.setExecResponse("sh", output);
      return renderWidget(widget, context(runtime));
    }

    test("drops everything past the cap", () => {
      expect(renderInline("head" + FILLER.repeat(70_000) + "tail")).toBe("head");
    });

    test("renders output under the cap whole", () => {
      expect(renderInline("head" + FILLER.repeat(60_000) + "tail")).toBe("headtail");
    });

    test("keeps a multi-byte character that ends exactly at the cap", () => {
      expect(renderInline(FILLER.repeat(64 * 1024 - 2) + "é")).toBe("é");
    });

    test("leaves a U+FFFD where the cut splits a multi-byte character, which presentation shows", () => {
      expect(renderInline(FILLER.repeat(64 * 1024 - 1) + "é")).toBe("\uFFFD");
    });
  });
});

/**
 * A runtime whose blocking children take time on its own clock.
 *
 * A child whose shell is listed in `finishes` prints its output after that many milliseconds. Any
 * other child never finishes: it runs out the `timeoutMs` it was given and comes back null, which
 * is how a killed child arrives. Either way the runtime clock moves by the time the child took, so
 * the shared budget sees exactly what a real render would.
 */
class TimedExecRuntime extends MockPlatformRuntime {
  readonly finishes = new Map<string, { output: string; afterMs: number }>();

  override execFileSync(
    command: string,
    args: Array<string>,
    options?: ExecFileSyncOptions,
  ): string | null {
    const recorded = super.execFileSync(command, args, options);
    if (command !== "sh") {
      return recorded;
    }
    const givenMs = options?.timeoutMs ?? Number.POSITIVE_INFINITY;
    const finish = this.finishes.get(args[1] ?? "");
    const tookMs = finish && finish.afterMs <= givenMs ? finish.afterMs : givenMs;
    this.setNow(new Date(this.now().getTime() + tookMs));
    return finish && finish.afterMs <= givenMs ? finish.output : null;
  }

  /** The `timeoutMs` each blocking run was handed, in order. */
  inlineTimeouts(): Array<number | undefined> {
    return this.getExecCalls()
      .filter((call) => call.command === "sh")
      .map((call) => call.options?.timeoutMs);
  }
}

function timedRuntime(): TimedExecRuntime {
  const runtime = new TimedExecRuntime();
  runtime.setNow(NOW);
  runtime.setArgv(["bun", "/app/src/main.ts", "statusline"]);
  return runtime;
}

/** One full statusline render, through the ProviderRegistry, of a single row of `widgets`. */
function renderRow(runtime: TimedExecRuntime, widgets: Array<WidgetDescriptor>): Promise<string> {
  return renderHud(
    { cwd: CWD },
    { ...defaultConfig(), color: false, lines: [widgets] },
    {
      runtime,
    },
  );
}

function shellOf(widget: WidgetDescriptor): string {
  const invocation = resolveInvocation(widget);
  if ("error" in invocation) {
    throw new Error(invocation.error);
  }
  return invocation.shell;
}

const hang = (name: string, timeoutMs: number): WidgetDescriptor => ({
  type: "command",
  command: name,
  timeout_ms: timeoutMs,
});

describe("one render's blocking runs share one inline budget", () => {
  test("gives a second never-ending command only what the first left, and both render empty", async () => {
    const runtime = timedRuntime();

    const output = await renderRow(runtime, [hang("first", 3000), hang("second", 3000)]);

    expect(runtime.inlineTimeouts()).toEqual([3000, 1000]);
    const budgeted = runtime.inlineTimeouts().reduce((sum: number, ms) => sum + (ms ?? 0), 0);
    expect(budgeted).toBeLessThanOrEqual(RENDER_INLINE_BUDGET_MS);
    expect(runtime.now().getTime() - NOW.getTime()).toBeLessThanOrEqual(RENDER_INLINE_BUDGET_MS);
    expect(output).toBe("");
  });

  test("cuts a single widget's larger timeout_ms at the budget", async () => {
    const runtime = timedRuntime();

    await renderRow(runtime, [hang("slow", 10_000)]);

    expect(runtime.inlineTimeouts()).toEqual([4000]);
  });

  test("still renders a quick command that fits in what an earlier blocking run left", async () => {
    const runtime = timedRuntime();
    const quick: WidgetDescriptor = { type: "command", command: "quick", timeout_ms: 500 };
    runtime.finishes.set(shellOf(quick), { output: "quick-value\n", afterMs: 50 });

    const output = await renderRow(runtime, [hang("first", 3000), quick]);

    expect(runtime.inlineTimeouts()).toEqual([3000, 500]);
    expect(output).toBe("quick-value");
  });

  test("does not spawn a blocking widget reached after the budget is spent", async () => {
    const runtime = timedRuntime();

    const output = await renderRow(runtime, [
      hang("first", 3000),
      hang("second", 3000),
      hang("third", 3000),
    ]);

    expect(runtime.inlineTimeouts()).toEqual([3000, 1000]);
    expect(
      runtime.getExecCalls().some((call) => call.args[1] === shellOf(hang("third", 3000))),
    ).toBe(false);
    expect(output).toBe("");
  });

  test("gives each render its own full budget", async () => {
    const runtime = timedRuntime();
    const row = [hang("first", 3000), hang("second", 3000)];

    await renderRow(runtime, row);
    await renderRow(runtime, row);

    expect(runtime.inlineTimeouts()).toEqual([3000, 1000, 3000, 1000]);
  });

  test("is spent through a copy of the render context, as the layout's copies are", () => {
    const runtime = timedRuntime();
    const ctx = context(runtime);
    // A spread copy, the way the ProviderRegistry hands widgets `{ ...ctx, ... }`. A budget held by
    // value would not be shared.
    hudLine([hang("first", 3000)], { ...ctx }, 100);
    expect(renderWidget(hang("second", 3000), { ...ctx, config: { ...ctx.config } })).toBe("");

    expect(runtime.inlineTimeouts()).toEqual([3000, 1000]);
    expect(ctx.inlineBudget.deadlineMs).toBe(NOW.getTime() + RENDER_INLINE_BUDGET_MS);
  });

  test("leaves the budget untouched when no widget blocks", async () => {
    const runtime = timedRuntime();
    const ctx = context(runtime);
    await seedFencedReading(
      runtime,
      createReadingStore(runtime, runtime.now()),
      commandReading(),
      readingInput({ type: "command", command: "hostname" }),
      "cached",
    );

    const line = hudLine(
      [
        { type: "command", command: "hostname" },
        { type: "command", command: "hostname", timeout_ms: 0 },
      ],
      ctx,
      120,
    );

    expect(line).toBe("cached │ cached");
    expect(ctx.inlineBudget.deadlineMs).toBeUndefined();
    expect(runtime.inlineTimeouts()).toEqual([]);
  });

  test.skipIf(process.platform === "win32")(
    "kills a real child at the shared deadline and spawns nothing after it",
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-inline-budget-"));
      try {
        const runtime = new BunRuntimeAdapter();
        const now = runtime.now();
        const ctx = createWidgetRenderContext({
          snapshot: {},
          config: { ...defaultConfig(), color: false },
          readings: {},
          now,
          runtime,
          cwd: dir,
          readingStore: memoizeReadingStore(runtime, now),
        });
        // The 4 s budget is too long for a unit test, so this render starts with 300 ms of it
        // left: the state an earlier blocking run would have left behind.
        ctx.inlineBudget.deadlineMs = runtime.now().getTime() + 300;
        const marker = path.join(dir, "spawned");

        const started = performance.now();
        const line = hudLine(
          [
            { type: "script", script: "sleep 5; echo late", timeout_ms: 3000 },
            { type: "script", script: `touch '${marker}'; echo after`, timeout_ms: 3000 },
          ],
          ctx,
          120,
        );
        const elapsedMs = performance.now() - started;

        expect(line).toBe("");
        // Killed at the shared deadline, not at its own 3 s timeout_ms. A loaded machine only
        // makes this slower, so the bound sits just under that timeout rather than near 300 ms.
        expect(elapsedMs).toBeGreaterThanOrEqual(250);
        expect(elapsedMs).toBeLessThan(3000);
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("script args on a real shell", () => {
  test.skipIf(process.platform === "win32")(
    "hands a real shell a script's args as whole arguments of its last command",
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-script-args-"));
      try {
        const runtime = new BunRuntimeAdapter();
        const now = runtime.now();
        const ctx = createWidgetRenderContext({
          snapshot: {},
          config: { ...defaultConfig(), color: false },
          readings: {},
          now,
          runtime,
          cwd: dir,
          readingStore: memoizeReadingStore(runtime, now),
        });

        const line = hudLine(
          [{ type: "script", script: "printf '%s|'", args: ["a b", "c"], timeout_ms: 3000 }],
          ctx,
          120,
        );

        expect(line).toBe("a b|c|");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe.skipIf(process.platform === "win32")("the published reading on a real filesystem", () => {
  /**
   * The published reading's permissions, whatever the umask allows.
   *
   * Command output is account state (a token in a `gh` line, a path, a hostname), so the store
   * writes it 0o600 under a 0o700 directory, through the runtime.
   */
  /**
   * The spawn loop, pinned across renders rather than within one.
   *
   * A command that prints and exits non-zero still caches what it printed. Losing those bytes
   * would leave the entry permanently cold, and a cold entry starts a refresh on every single
   * render. That consequence is invisible to any test that renders once, so this one renders five
   * times and runs each handoff inline the way the detached child would.
   */
  test("spawns one refresh across five renders when the command prints and exits non-zero", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-cmd-loop-"));
    try {
      const runtime = new (class extends BunRuntimeAdapter {
        readonly handoffs: Array<Array<string>> = [];
        override env(name: string): string | undefined {
          return name === "AGENT_STATUSBAR_CACHE_DIR" ? dir : super.env(name);
        }
        override argv(): ReadonlyArray<string> {
          return ["bun", "/app/src/main.ts", "statusline"];
        }
        // The child is run inline below instead of detaching, so what would be a race is a
        // sequence: every handoff this render produced has completed before the next render.
        override spawnSelfBackground(args: ReadonlyArray<string>): boolean {
          this.handoffs.push([...args]);
          return true;
        }
      })();

      const widget: WidgetDescriptor = {
        type: "script",
        script: "echo out; exit 7",
        interval: 60,
      };
      const rendered: Array<string> = [];
      const handoffExitCodes: Array<number> = [];
      let handled = 0;
      for (let render = 0; render < 5; render += 1) {
        // The store stamps entries with the render clock, so the render and the child that
        // publishes for it have to share one; `runtime.now()` is that clock on both sides.
        const now = runtime.now();
        rendered.push(renderWidget(widget, { ...context(runtime, now), cwd: dir }));
        for (; handled < runtime.handoffs.length; handled += 1) {
          const args = runtime.handoffs[handled]!;
          handoffExitCodes.push(
            await new RefreshCommand().execute({
              args: args.slice(1),
              runtime,
              stdout: () => {},
              stderr: () => {},
            }),
          );
        }
      }

      // The count comes first deliberately: when this regresses it is the number that names the
      // defect - one spawn per render, forever - and any other assertion failing ahead of it
      // would hide that.
      expect(runtime.handoffs).toHaveLength(1);
      expect(handoffExitCodes).toEqual([0]);
      // The first render is the cold miss that asked for the value; every later one reads it.
      expect(rendered).toEqual(["", "out", "out", "out", "out"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("writes command output 0o600 under a 0o700 directory, whatever the umask", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-cmd-modes-"));
    const previousUmask = process.umask(0o022);
    try {
      const handoffs: Array<ReadonlyArray<string>> = [];
      const runtime = new (class extends BunRuntimeAdapter {
        override env(name: string): string | undefined {
          return name === "AGENT_STATUSBAR_CACHE_DIR" ? dir : super.env(name);
        }
        override argv(): ReadonlyArray<string> {
          return ["bun", "/app/src/main.ts", "statusline"];
        }
        // The handoff is run below, in this process, exactly as the detached child would run it.
        override spawnSelfBackground(args: ReadonlyArray<string>): boolean {
          handoffs.push(args);
          return true;
        }
      })();

      // The child publishes against its own wall clock, so read it back against the same one.
      const store = createReadingStore(runtime, runtime.now());
      const input = {
        shell: "printf %s published",
        cwd: dir,
        intervalMs: 60_000,
      };
      expect(store.open(commandReading()).current(input)).toBeNull();
      expect(handoffs).toHaveLength(1);
      const handoff = handoffs[0]!;

      expect(
        await new RefreshCommand().execute({
          args: handoff.slice(handoff.indexOf("__refresh") + 1),
          runtime,
          stdout: () => {},
          stderr: () => {},
        }),
      ).toBe(0);

      const container = store.entryPath(commandReading(), input)!;
      const files = fs.readdirSync(container);
      expect(files.length).toBeGreaterThan(0);
      for (const name of files) {
        expect(fs.statSync(path.join(container, name)).mode & 0o777).toBe(0o600);
      }
      expect(fs.statSync(container).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(dir, "command")).mode & 0o777).toBe(0o700);
      expect(createReadingStore(runtime, runtime.now()).open(commandReading()).current(input)).toBe(
        "published",
      );
      expect(handoffs).toHaveLength(1);
    } finally {
      process.umask(previousUmask);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

async function render(raw: string, extra: Partial<WidgetDescriptor> = {}): Promise<StyledText> {
  const runtime = newRuntime();
  const widget: WidgetDescriptor = {
    type: "command",
    command: "hostname",
    ...extra,
  };
  await seedFencedReading(
    runtime,
    createReadingStore(runtime, runtime.now()),
    commandReading(),
    readingInput(widget),
    raw,
  );
  return renderWidgetSpans(widget, context(runtime));
}

async function renderInline(output: string, extra: Partial<WidgetDescriptor>): Promise<StyledText> {
  const runtime = newRuntime();
  runtime.setExecResponse("sh", output);
  return renderWidgetSpans(
    { type: "command", command: "hostname", timeout_ms: 50, ...extra },
    context(runtime),
  );
}

describe("command widget output handling", () => {
  test("collapses multi-line output to one line even when raw", async () => {
    // `visibleLen` counts a newline as one ordinary column, so a widget that smuggles one past
    // the layout corrupts the width accounting for its whole row.
    expect(plain(await render("one\ntwo", { raw: true }))).toBe("one two");
    expect(plain(await render("one\ntwo"))).toBe("one two");
  });

  test("keeps a tab as a space, so tab-separated numbers stay apart", async () => {
    // Strip mode deletes U+0009, so `3\t5` from `git rev-list --left-right --count` read as 35.
    expect(await render("3\t5")).toEqual([{ kind: "text", text: "3 5" }]);
  });

  describe("turns a lone CR, VT or FF into a space on both paths, in both modes", () => {
    // A raw CR returns the cursor to column 0 and a raw VT or FF feeds a line, though the layout
    // measured each as one column; strip mode deleted them, gluing `ab\rcd` into `abcd`.
    const rows = [
      ["a lone CR", "ab\rcd", "ab cd"],
      ["a VT", "ab\vcd", "ab cd"],
      ["an FF", "ab\fcd", "ab cd"],
      ["CRLF", "ab\r\ncd", "ab cd"],
    ] as const;

    test.each(rows)("cached, strip: renders %s as one space", async (_name, output, expected) => {
      expect(await render(output, {})).toEqual([{ kind: "text", text: expected }]);
    });

    test("cached, raw: keeps SGR colour around a CR and changes only the CR", async () => {
      const ESC = String.fromCharCode(27);
      expect(await render(`${ESC}[31mab\rcd${ESC}[0m`, { raw: true })).toEqual([
        { kind: "raw", text: `${ESC}[31mab cd${ESC}[0m` },
      ]);
    });
  });

  describe("raw keeps only SGR colour and clean OSC 8 hyperlinks, on both paths", () => {
    // Cursor moves, title and clipboard writes, lone ESC, C0, C1 and bidi characters would reach
    // the terminal, where the layout never measures them, so raw output drops them.
    // [name, output, raw span, strip span]
    const rows = [
      ["SGR colour", "\x1b[31mred\x1b[0m", "\x1b[31mred\x1b[0m", "red"],
      ["erase and cursor CSI", "\x1b[2J\x1b[Htop", "top", "top"],
      ["a private-marker CSI ending in m", "\x1b[>4;2mx", "x", "x"],
      [
        "an OSC 8 whose payload holds CAN and bidi",
        "\x1b]8;;\x18vis\u202e\x07link\x1b]8;;\x07",
        "link\x1b]8;;\x07",
        "link",
      ],
      ["a BEL before a space", "\x07 x", "x", "x"],
      ["a complete Kitty APC graphics sequence", "\x1b_Ga=T,f=100;AAAA\x1b\\ok", "ok", "ok"],
      ["a complete Sixel DCS sequence", "\x1bPq#0;2;0;0;0\x1b\\ok", "ok", "ok"],
      ["a truncated Kitty APC payload", "ok\x1b_Ga=T,f=100;AAAA", "ok", "ok"],
    ] as const;
    const pick = (...names: Array<string>) => rows.filter(([name]) => names.includes(name));
    const paths = [
      [
        "inline",
        renderInline,
        pick(
          "SGR colour",
          "a complete Kitty APC graphics sequence",
          "a complete Sixel DCS sequence",
          "a truncated Kitty APC payload",
        ),
        pick(
          "SGR colour",
          "erase and cursor CSI",
          "an OSC 8 whose payload holds CAN and bidi",
          "a complete Kitty APC graphics sequence",
          "a truncated Kitty APC payload",
        ),
      ],
      [
        "cached",
        render,
        pick(
          "SGR colour",
          "a BEL before a space",
          "a complete Kitty APC graphics sequence",
          "a truncated Kitty APC payload",
        ),
        pick(
          "SGR colour",
          "a private-marker CSI ending in m",
          "a BEL before a space",
          "a complete Sixel DCS sequence",
        ),
      ],
    ] as const;

    for (const [pathName, renderOn, rawRows, stripRows] of paths) {
      test.each(rawRows)(`${pathName}, raw: %s`, async (_name, output, rawSpan) => {
        expect(await renderOn(output, { raw: true })).toEqual([{ kind: "raw", text: rawSpan }]);
      });
      test.each(stripRows)(`${pathName}, strip: %s`, async (_name, output, _rawSpan, stripSpan) => {
        expect(await renderOn(output, {})).toEqual([{ kind: "text", text: stripSpan }]);
      });
    }

    // A link still open at the end of raw output is closed, even when the output fits, or it
    // would link every widget drawn after it.
    test("cached, raw: closes an OSC 8 link never closed", async () => {
      expect(await render("\x1b]8;;http://x\x1b\\link", { raw: true })).toEqual([
        { kind: "raw", text: "\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\" },
      ]);
    });
  });

  test("truncates to the descriptor's width", async () => {
    expect(plain(await render("abcdefghij", { width: 4 }))).toHaveLength(4);
  });

  test("cuts raw output to the descriptor's width between sequences, never inside one", async () => {
    const ESC = String.fromCharCode(27);
    const link = `${ESC}]8;;https://example.test${ESC}\\`;
    const close = `${ESC}]8;;${ESC}\\`;
    const output = `${ESC}[31m${link}abcdef${close}${ESC}[0m`;

    // A UTF-16 slice to six units would have stopped inside the hyperlink's opening OSC.
    expect(await render(output, { raw: true, width: 3 })).toEqual([
      { kind: "raw", text: `${ESC}[31m${link}abc${close}` },
    ]);
    expect(await render(`${ESC}[1m项目目录`, { raw: true, width: 5 })).toEqual([
      { kind: "raw", text: `${ESC}[1m项目` },
    ]);
  });

  describe("trim = false strips only a trailing line ending and preserves padding", () => {
    test("preserves leading and trailing spaces in plain and raw modes on both paths", async () => {
      const ESC = String.fromCharCode(27);
      expect(await render("  ▄██▄  \n", { trim: false })).toEqual([
        { kind: "text", text: "  ▄██▄  " },
      ]);
      expect(await render("  ▄██▄  \r\n", { trim: false })).toEqual([
        { kind: "text", text: "  ▄██▄  " },
      ]);
      expect(await renderInline(`${ESC}[36m  hi  ${ESC}[0m\n`, { raw: true, trim: false })).toEqual(
        [{ kind: "raw", text: `${ESC}[36m  hi  ${ESC}[0m` }],
      );
      expect(await render(`${ESC}[36m  hi  ${ESC}[0m\r\n`, { raw: true, trim: false })).toEqual([
        { kind: "raw", text: `${ESC}[36m  hi  ${ESC}[0m` },
      ]);
    });

    test("flattens internal newlines without turning a trailing newline into an extra space", async () => {
      expect(await render("  a\nb  \n", { trim: false })).toEqual([
        { kind: "text", text: "  a b  " },
      ]);
    });

    test("keeps intentional space-only padding rows while dropping empty newline-only output", async () => {
      expect(await render("    \n", { raw: true, trim: false })).toEqual([
        { kind: "raw", text: "    " },
      ]);
      expect(await render("\n", { raw: true, trim: false })).toEqual([]);
      expect(await render("\r\n", { trim: false })).toEqual([]);
    });

    test("default (trim omitted or true) still trims surrounding whitespace", async () => {
      expect(await render("  hi  \n", {})).toEqual([{ kind: "text", text: "hi" }]);
      expect(await render("  hi  \n", { raw: true, trim: true })).toEqual([
        { kind: "raw", text: "hi" },
      ]);
    });
  });
});

describe("config validate reports invocations that cannot run", () => {
  test("warns on shell syntax in a bare command without failing the config", () => {
    const result = validateRows([[{ type: "command", command: "gh pr status | head -1" }]]);

    const warnings = result.diagnostics.filter((entry) => entry.severity === "warning");
    expect(result.value).not.toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("presentation.command.invalid");
    expect(warnings[0]?.path).toBe("$.layout.lines[0][0]");
    expect(warnings[0]?.message).toContain("'gh pr status | head -1'");
    expect(warnings[0]?.message).toContain("'script'");
  });

  test.each([
    ["a padded name, quoted trimmed", "  my tool  ", "my tool"],
    ["a tab inside the name, shown escaped", "my\ttool", "my\\u0009tool"],
  ])("warns that an empty args runs %s as one executable", (_name, command, shown) => {
    const result = validateRows([[{ type: "command", command, args: [] }]]);

    const warnings = result.diagnostics.filter((entry) => entry.severity === "warning");
    expect(result.value).not.toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("presentation.command.invalid");
    expect(warnings[0]?.path).toBe("$.layout.lines[0][0].args");
    expect(warnings[0]?.message).toContain(`'${shown}'`);
  });

  test.each<[string, WidgetDescriptor]>([
    [
      "a command widget with both interval and positive timeout_ms",
      { type: "command", command: "date", interval: 30, timeout_ms: 500 },
    ],
    [
      "a script widget with both interval and positive timeout_ms",
      { type: "script", script: "date +%H:%M", interval: 10, timeout_ms: 250 },
    ],
  ])("warns when %s sets both interval and positive timeout_ms", (_name, descriptor) => {
    const result = validateRows([[descriptor]]);

    const warnings = result.diagnostics.filter((entry) => entry.severity === "warning");
    expect(result.value).not.toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("presentation.command.invalid");
    expect(warnings[0]?.path).toBe("$.layout.lines[0][0].interval");
    expect(warnings[0]?.message).toContain("'interval'");
    expect(warnings[0]?.message).toContain("'timeout_ms'");
  });

  test.each<[string, WidgetDescriptor]>([
    ["an unspaced name with an empty args", { type: "command", command: "echo", args: [] }],
    ["a name spaced only outside it", { type: "command", command: "  echo  ", args: [] }],
    ["a spaced name with no args", { type: "command", command: "echo hello world" }],
    ["a spaced name with non-empty args", { type: "command", command: "my tool", args: ["x"] }],
    [
      "a spaced script with an empty args",
      { type: "script", script: "echo hello world", args: [] },
    ],
    [
      "interval paired with timeout_ms = 0 (cached path)",
      { type: "command", command: "date", interval: 30, timeout_ms: 0 },
    ],
    ["interval alone", { type: "script", script: "date", interval: 30 }],
    ["timeout_ms alone", { type: "script", script: "date", timeout_ms: 500 }],
    ["trim = false on a command", { type: "command", command: "date", raw: true, trim: false }],
  ])("stays quiet on %s", (_name, descriptor) => {
    expect(validateRows([[descriptor]]).diagnostics).toEqual([]);
  });

  test("stays quiet on a well-formed pair", () => {
    const result = validateRows([
      [
        {
          type: "command",
          command: "git",
          args: ["rev-parse", "--short", "HEAD"],
        },
        { type: "script", script: "gh pr status | head -1" },
      ],
    ]);
    expect(result.diagnostics.filter((entry) => entry.severity === "warning")).toEqual([]);
  });
});
