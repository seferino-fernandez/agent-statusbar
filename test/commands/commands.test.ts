import { describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { CliDispatcher, writeDescriptor } from "../../src/commands/dispatcher";
import type { CliCommand, CommandContext } from "../../src/commands/types";
import { ConfigCommand } from "../../src/commands/config";
import { HelpCommand } from "../../src/commands/help";
import { SetupCommand } from "../../src/commands/setup";
import { StatuslineCommand } from "../../src/commands/statusline";
import { AgentPanelCommand } from "../../src/commands/agentPanel";
import { UninstallCommand } from "../../src/commands/uninstall";
import { VersionCommand } from "../../src/commands/version";
import { PreviewCommand } from "../../src/commands/preview";
import { DoctorCommand } from "../../src/commands/doctor";
import { LegendCommand } from "../../src/commands/legend";
import { RefreshCommand } from "../../src/commands/refresh";
import { createDefaultDispatcher } from "../../src/commands";
import type { BoundedStdinResult } from "../../src/platform/boundedStdin";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { compiledMockRuntime } from "../helpers/installFixtures";
import { readGitStatus } from "../../src/workspace/gitStatus";
import { memoizeReadingStore } from "../../src/readings/store";
import { chooseRepository } from "../../src/workspace/repository";
import { documentedPayload } from "../helpers/fixtures";
import { outrunInlineGit } from "../helpers/readings";

const withTemporaryFile = <T>(run: (descriptor: number, filePath: string) => T): T => {
  const filePath = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-descriptor-")),
    "out",
  );
  const descriptor = fs.openSync(filePath, "w");
  try {
    return run(descriptor, filePath);
  } finally {
    fs.closeSync(descriptor);
    fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
  }
};

describe("default output sinks", () => {
  // Once a descriptor meets EAGAIN it stays on its stream, and an EPIPE closes stdout, for the rest
  // of the process. A `bun test` process, parallel worker or not, runs many files, so a test that reached either state
  // in-process would leave it set for every later test. Those tests run their writes in a child.
  const dispatcherModule = path.resolve(import.meta.dir, "../../src/commands/dispatcher.ts");

  type LoggedWrite = { via: "writeSync" | "stream" | "mark"; fd: number; text: string };

  /**
   * Run `body` in a child Bun process with descriptors 1 and 2 instrumented: every `writeSync` and
   * every `process.stdout`/`process.stderr` write is logged instead of written, and the first
   * `writeSync` to each descriptor in `blockOnce` is logged and then throws `code`. `body` calls
   * `finish()` to save the log, which comes back as `log` (`undefined` if the child never got there).
   */
  const runInstrumentedChild = (
    body: Array<string>,
    blockOnce: Array<number>,
    code: "EAGAIN" | "EPIPE" = "EAGAIN",
  ) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-stream-"));
    const script = path.join(directory, "child.ts");
    const report = path.join(directory, "report.json");
    fs.writeFileSync(
      script,
      [
        'import fs from "node:fs";',
        `import { CliDispatcher, writeDescriptor } from ${JSON.stringify(dispatcherModule)};`,
        "void CliDispatcher, writeDescriptor;",
        "type Entry = { via: string; fd: number; text: string };",
        "const log: Entry[] = [];",
        `const blockOnce = new Set<number>(${JSON.stringify(blockOnce)});`,
        "const realWriteSync = fs.writeSync;",
        "fs.writeSync = ((...args: any[]) => {",
        "  const [fd, buffer, offset = 0, length = buffer.length - offset] = args;",
        "  if (fd !== 1 && fd !== 2) return (realWriteSync as any).apply(fs, args);",
        "  const text = Buffer.from(buffer.subarray(offset, offset + length)).toString('utf8');",
        "  log.push({ via: 'writeSync', fd, text });",
        "  if (blockOnce.delete(fd)) {",
        `    throw Object.assign(new Error('write failed'), { code: ${JSON.stringify(code)} });`,
        "  }",
        "  return length;",
        "}) as typeof fs.writeSync;",
        "for (const [fd, stream] of [[1, process.stdout], [2, process.stderr]] as const) {",
        "  stream.write = ((chunk: string | Uint8Array) => {",
        "    log.push({ via: 'stream', fd, text: Buffer.from(chunk).toString('utf8') });",
        "    return true;",
        "  }) as never;",
        "}",
        "const mark = (label: string) => log.push({ via: 'mark', fd: 0, text: label });",
        "const finish = () => fs.writeFileSync(process.argv[2]!, JSON.stringify(log));",
        "void mark, finish;",
        ...body,
      ].join("\n"),
    );

    try {
      const run = spawnSync(process.execPath, [script, report], {
        encoding: "utf8",
        env: { PATH: process.env.PATH },
        timeout: 20_000,
      });
      const log = fs.existsSync(report)
        ? (JSON.parse(fs.readFileSync(report, "utf8")) as Array<LoggedWrite>)
        : undefined;
      return { status: run.status, stderr: run.stderr, log };
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  };

  /**
   * A command that writes once to `fd` (blocked, so the descriptor goes to its stream), lets that
   * stream emit an `error` carrying `code` on a later tick, as a real stream does, then writes
   * twice more and returns 7.
   */
  const streamErrorChild = (fd: 1 | 2, code: string) =>
    runInstrumentedChild(
      [
        "const dispatcher = new CliDispatcher();",
        'dispatcher.registerLazy("run", async () => ({',
        "  execute: async (ctx) => {",
        `    const write = ${fd === 1 ? "ctx.stdout" : "ctx.stderr"};`,
        `    const stream = ${fd === 1 ? "process.stdout" : "process.stderr"};`,
        '    write("before\\n");',
        "    await new Promise<void>((resolve) => setTimeout(() => {",
        '      mark("error");',
        `      stream.emit("error", Object.assign(new Error("stream failed"), { code: ${JSON.stringify(code)} }));`,
        "      resolve();",
        "    }, 0));",
        '    write("after\\n");',
        '    write("after\\n");',
        "    finish();",
        "    return 7;",
        "  },",
        "}));",
        // Dispatched as main.ts does, without a top-level await: Bun 1.4.3 prints an uncaught error
        // thrown while a top-level await is pending but never exits.
        'void dispatcher.dispatch(["run"]).then((code) => { process.exitCode = code; });',
      ],
      [fd],
    );

  test("writes UTF-8 bytes rather than characters", () => {
    const written = withTemporaryFile((descriptor, filePath) => {
      // The HUD's own output: box drawing, an emoji outside the basic plane, a combining accent.
      writeDescriptor(descriptor, "│ 🚀 café\n");
      return fs.readFileSync(filePath, "utf8");
    });

    expect(written).toBe("│ 🚀 café\n");
  });

  test("resumes from the offset a short write reached", () => {
    const realWriteSync = fs.writeSync.bind(fs);
    const short = spyOn(fs, "writeSync");
    let writes = 0;
    try {
      // One byte per call: only an implementation that advances by what was actually written
      // finishes, and one that assumes the whole chunk landed writes "a" and stops.
      short.mockImplementation(((descriptor: number, buffer: Buffer, offset: number) => {
        writes++;
        return realWriteSync(descriptor, buffer, offset, 1);
      }) as never);

      const written = withTemporaryFile((descriptor, filePath) => {
        writeDescriptor(descriptor, "abcdef");
        short.mockRestore();
        return fs.readFileSync(filePath, "utf8");
      });

      expect(written).toBe("abcdef");
      expect(writes).toBe(6);
    } finally {
      short.mockRestore();
    }
  });

  test("hands a blocked non-blocking descriptor to the stream that can wait", () => {
    const { status, log } = runInstrumentedChild(
      ['writeDescriptor(1, "status\\n");', "finish();"],
      [1],
    );

    expect(status).toBe(0);
    expect(log?.filter((entry) => entry.via === "stream")).toEqual([
      { via: "stream", fd: 1, text: "status\n" },
    ]);
  });

  test("keeps a descriptor on its stream after it blocks once, so output stays in order", () => {
    const { status, log } = runInstrumentedChild(
      [
        'writeDescriptor(1, "a");',
        'writeDescriptor(1, "b");',
        'writeDescriptor(1, "c");',
        "finish();",
      ],
      [1],
    );

    expect(status).toBe(0);
    // The one blocked `writeSync`, then the remainder of that write and every later one through
    // the stream, in call order. Going back to `writeSync` could land "b" ahead of a queued "a".
    expect(log).toEqual([
      { via: "writeSync", fd: 1, text: "a" },
      { via: "stream", fd: 1, text: "a" },
      { via: "stream", fd: 1, text: "b" },
      { via: "stream", fd: 1, text: "c" },
    ]);
  });

  test("keeps stderr on its stream after it blocks once, and leaves stdout on writeSync", () => {
    const { status, log } = runInstrumentedChild(
      [
        'writeDescriptor(1, "out 1\\n");',
        'writeDescriptor(2, "err 1\\n");',
        'writeDescriptor(1, "out 2\\n");',
        'writeDescriptor(2, "err 2\\n");',
        'writeDescriptor(2, "err 3\\n");',
        'writeDescriptor(1, "out 3\\n");',
        'writeDescriptor(2, "err 4\\n");',
        "finish();",
      ],
      [2],
    );

    expect(status).toBe(0);
    // The one blocked stderr `writeSync`, then that write's remainder and every later stderr write
    // through `process.stderr`, in call order: a direct write could land ahead of bytes still queued
    // there. stdout never blocked, so its writes before and after stderr's block stay on
    // `writeSync`; none reaches `process.stdout`, which has no `EPIPE` listener, or goes missing.
    expect(log).toEqual([
      { via: "writeSync", fd: 1, text: "out 1\n" },
      { via: "writeSync", fd: 2, text: "err 1\n" },
      { via: "stream", fd: 2, text: "err 1\n" },
      { via: "writeSync", fd: 1, text: "out 2\n" },
      { via: "stream", fd: 2, text: "err 2\n" },
      { via: "stream", fd: 2, text: "err 3\n" },
      { via: "writeSync", fd: 1, text: "out 3\n" },
      { via: "stream", fd: 2, text: "err 4\n" },
    ]);
  });

  test("keeps stderr on writeSync after stdout falls back to its stream", () => {
    const { status, log } = runInstrumentedChild(
      ['writeDescriptor(1, "o");', 'writeDescriptor(2, "e");', "finish();"],
      [1],
    );

    expect(status).toBe(0);
    // stdout's fallback sends every later write through `writeDiverted`, but only stdout moved:
    // stderr never blocked, so it has no queued bytes to wait behind and stays on `writeSync`.
    expect(log).toEqual([
      { via: "writeSync", fd: 1, text: "o" },
      { via: "stream", fd: 1, text: "o" },
      { via: "writeSync", fd: 2, text: "e" },
    ]);
  });

  test("keeps stderr on writeSync after stdout's reader closes the pipe", () => {
    const { status, log } = runInstrumentedChild(
      [
        'writeDescriptor(1, "o");',
        'writeDescriptor(1, "later");',
        'writeDescriptor(2, "e");',
        "finish();",
      ],
      [1],
      "EPIPE",
    );

    expect(status).toBe(0);
    // `agent-statusbar preview | head -1`: once the reader has gone, stdout is dropped, but an `error:`
    // line written after that still has to reach stderr.
    expect(log).toEqual([
      { via: "writeSync", fd: 1, text: "o" },
      { via: "writeSync", fd: 2, text: "e" },
    ]);
  });

  test("an EPIPE from the stdout stream ends output quietly and keeps the command's own exit code", () => {
    const { status, stderr, log } = streamErrorChild(1, "EPIPE");

    expect(stderr).toBe("");
    expect(status).toBe(7);
    // Nothing reaches stdout, by either path, once the stream has reported the reader gone.
    const afterError = log!.slice(log!.findIndex((entry) => entry.via === "mark") + 1);
    expect(log).toContainEqual({ via: "stream", fd: 1, text: "before\n" });
    expect(afterError).toEqual([]);
  });

  test("any other stdout stream error still surfaces", () => {
    const { status, stderr, log } = streamErrorChild(1, "EIO");

    expect(status).not.toBe(7);
    expect(status).not.toBe(0);
    expect(stderr).toContain("stream failed");
    expect(log).toBeUndefined();
  });

  test("a stderr stream error is not swallowed, EPIPE included", () => {
    const { status, stderr, log } = streamErrorChild(2, "EPIPE");

    expect(status).not.toBe(7);
    expect(status).not.toBe(0);
    expect(stderr).toContain("stream failed");
    expect(log).toBeUndefined();
  });

  test("propagates a failure that waiting cannot fix", () => {
    const broken = spyOn(fs, "writeSync");
    try {
      broken.mockImplementation(() => {
        throw Object.assign(new Error("bad descriptor"), { code: "EBADF" });
      });

      expect(() => writeDescriptor(1, "status\n")).toThrow("bad descriptor");
    } finally {
      broken.mockRestore();
    }
  });

  test("a closed stdout pipe ends output quietly and keeps the command's own exit code", () => {
    // In a child process, because the dropped-stdout decision lasts for the rest of the process.
    // The command writes far more than a pipe buffer into `head -c 1`, which reads once and exits,
    // so the write that follows is guaranteed to meet EPIPE. Then it writes twice more.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-epipe-"));
    const script = path.join(directory, "flood.ts");
    const report = path.join(directory, "report.json");
    fs.writeFileSync(
      script,
      [
        'import fs from "node:fs";',
        `import { CliDispatcher } from ${JSON.stringify(dispatcherModule)};`,
        "let stdoutWrites = 0;",
        "const realWriteSync = fs.writeSync;",
        "fs.writeSync = ((...args) => {",
        "  if (args[0] === 1) stdoutWrites++;",
        "  return realWriteSync.apply(fs, args);",
        "}) as typeof fs.writeSync;",
        "const dispatcher = new CliDispatcher();",
        'dispatcher.registerLazy("flood", async () => ({',
        "  execute: (ctx) => {",
        '    ctx.stdout("x".repeat(4_000_000));',
        "    const afterFlood = stdoutWrites;",
        '    ctx.stdout("later\\n");',
        '    ctx.stdout("later\\n");',
        "    fs.writeFileSync(process.argv[2]!, JSON.stringify({ afterFlood, total: stdoutWrites }));",
        "    return 7;",
        "  },",
        "}));",
        'process.exitCode = await dispatcher.dispatch(["flood"]);',
      ].join("\n"),
    );

    try {
      const run = spawnSync(
        "bash",
        ["-c", '"$BUN" "$SCRIPT" "$REPORT" | head -c 1 >/dev/null; echo "${PIPESTATUS[0]}"'],
        {
          encoding: "utf8",
          env: { PATH: process.env.PATH, BUN: process.execPath, SCRIPT: script, REPORT: report },
        },
      );
      expect(run.stderr).not.toContain("error:");
      expect(run.stderr).toBe("");
      expect(run.stdout).toBe("7\n");

      const writes = JSON.parse(fs.readFileSync(report, "utf8")) as {
        afterFlood: number;
        total: number;
      };
      // The flood reached the pipe at least once, and nothing was written after it closed.
      expect(writes.afterFlood).toBeGreaterThan(0);
      expect(writes.total).toBe(writes.afterFlood);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a reader that closes after stdout fell back to its stream leaves the exit code alone", () => {
    // No stubs on the write path. Touching `process.stdout` makes descriptor 1 non-blocking under
    // Bun, so flooding it into `head -c 1` meets EAGAIN once the pipe buffer fills, and the bytes
    // handed to the stream then meet EPIPE when `head` exits: the stream reports it on its `error`
    // event. The child counts stream writes, without replacing them, to prove it took that path.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-epipe-stream-"));
    const script = path.join(directory, "flood.ts");
    const report = path.join(directory, "report.json");
    fs.writeFileSync(
      script,
      [
        'import fs from "node:fs";',
        `import { CliDispatcher } from ${JSON.stringify(dispatcherModule)};`,
        "let streamWrites = 0;",
        "const realWrite = process.stdout.write;",
        "process.stdout.write = ((...args: unknown[]) => {",
        "  streamWrites++;",
        "  return (realWrite as (...a: unknown[]) => boolean).apply(process.stdout, args);",
        "}) as typeof process.stdout.write;",
        "const dispatcher = new CliDispatcher();",
        'dispatcher.registerLazy("flood", async () => ({',
        "  execute: (ctx) => {",
        '    ctx.stdout("x".repeat(4_000_000));',
        '    ctx.stdout("later\\n");',
        "    fs.writeFileSync(process.argv[2]!, JSON.stringify({ streamWrites }));",
        "    return 7;",
        "  },",
        "}));",
        'void dispatcher.dispatch(["flood"]).then((code) => { process.exitCode = code; });',
      ].join("\n"),
    );

    try {
      const run = spawnSync(
        "bash",
        [
          "-c",
          '"$BUN" "$SCRIPT" "$REPORT" | (sleep 0.2; head -c 1 >/dev/null); echo "${PIPESTATUS[0]}"',
        ],
        {
          encoding: "utf8",
          env: { PATH: process.env.PATH, BUN: process.execPath, SCRIPT: script, REPORT: report },
          timeout: 20_000,
        },
      );
      expect(run.stderr).toBe("");
      expect(run.stdout).toBe("7\n");
      const { streamWrites } = JSON.parse(fs.readFileSync(report, "utf8")) as {
        streamWrites: number;
      };
      expect(streamWrites).toBeGreaterThan(0);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("EPIPE on stderr still propagates", () => {
    const broken = spyOn(fs, "writeSync");
    try {
      broken.mockImplementation(() => {
        throw Object.assign(new Error("broken pipe"), { code: "EPIPE" });
      });

      expect(() => writeDescriptor(2, "diagnostic\n")).toThrow("broken pipe");
    } finally {
      broken.mockRestore();
    }
  });
});

describe("CliDispatcher & Command Engine", () => {
  test("rejects a forged Git-status refresh handoff before collecting Git status", async () => {
    class CountingRuntime extends MockPlatformRuntime {
      execCalls = 0;

      override execFileSync(command: string, args: Array<string>): string | null {
        this.execCalls++;
        return super.execFileSync(command, args);
      }
    }

    const runtime = new CountingRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/cache" },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.setNow(new Date(10_000));
    runtime.mkdirSync("/repo", { recursive: true });
    runtime.mkdirSync("/repo/.git/refs/heads", { recursive: true });
    runtime.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/main\n");
    runtime.writeFileSync("/repo/.git/refs/heads/main", "abc\n");
    runtime.setExecResponse("git", "# branch.oid abc\n# branch.head main\n? forged.ts\n");
    outrunInlineGit(runtime);
    expect(
      readGitStatus(
        chooseRepository("/repo", runtime),
        runtime,
        memoizeReadingStore(runtime, runtime.now()),
      ),
    ).toBeNull();
    const forged = runtime.getBackgroundSpawns()[0]!.slice(2);
    forged[forged.indexOf("--generation") + 1] = "999";
    forged[forged.indexOf("--owner") + 1] = "00000000-0000-4000-8000-000000000001";

    const code = await createDefaultDispatcher().dispatch(forged, {
      runtime,
      stdout: () => {},
      stderr: () => {},
    });

    expect(code).toBe(1);
    expect(runtime.execCalls).toBe(0);
  });

  test("dispatches the hidden reading refresh without advertising it", async () => {
    const runtime = new MockPlatformRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/cache" },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.setNow(new Date(10_000));
    runtime.mkdirSync("/repo", { recursive: true });
    runtime.mkdirSync("/repo/.git/refs/heads", { recursive: true });
    runtime.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/main\n");
    runtime.writeFileSync("/repo/.git/refs/heads/main", "abc\n");
    runtime.setExecResponse("git", "# branch.oid abc\n# branch.head main\n? refreshed.ts\n");
    outrunInlineGit(runtime);
    expect(
      readGitStatus(
        chooseRepository("/repo", runtime),
        runtime,
        memoizeReadingStore(runtime, runtime.now()),
      ),
    ).toBeNull();
    const spawned = runtime.getBackgroundSpawns()[0]!;

    let stdout = "";
    let stderr = "";
    const dispatcher = createDefaultDispatcher();
    expect(
      await dispatcher.dispatch(spawned.slice(2), {
        runtime,
        stdout: (chunk) => (stdout += chunk),
        stderr: (chunk) => (stderr += chunk),
      }),
    ).toBe(0);
    expect(
      readGitStatus(
        chooseRepository("/repo", runtime),
        runtime,
        memoizeReadingStore(runtime, runtime.now()),
      )?.stats.untracked,
    ).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("");

    await dispatcher.dispatch(["help"], {
      runtime,
      stdout: (chunk) => (stdout += chunk),
      stderr: (chunk) => (stderr += chunk),
    });
    expect(stdout).toContain("usage: agent-statusbar");
    expect(stdout).not.toContain("__refresh");
    expect(stderr).toBe("");
  });

  test("rejects a replayed Git-status refresh handoff before collecting again", async () => {
    class CountingRuntime extends MockPlatformRuntime {
      execCalls = 0;

      override execFileSync(command: string, args: Array<string>): string | null {
        this.execCalls++;
        return super.execFileSync(command, args);
      }
    }

    const runtime = new CountingRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/cache" },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    runtime.setNow(new Date(10_000));
    runtime.mkdirSync("/repo", { recursive: true });
    runtime.mkdirSync("/repo/.git/refs/heads", { recursive: true });
    runtime.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/main\n");
    runtime.writeFileSync("/repo/.git/refs/heads/main", "abc\n");
    runtime.setExecResponse("git", "# branch.oid abc\n# branch.head main\n? first.ts\n");
    outrunInlineGit(runtime);
    expect(
      readGitStatus(
        chooseRepository("/repo", runtime),
        runtime,
        memoizeReadingStore(runtime, runtime.now()),
      ),
    ).toBeNull();
    const handoff = runtime.getBackgroundSpawns()[0]!.slice(2);
    const dispatcher = createDefaultDispatcher();

    expect(
      await dispatcher.dispatch(handoff, {
        runtime,
        stdout: () => {},
        stderr: () => {},
      }),
    ).toBe(0);
    runtime.setExecResponse("git", "# branch.oid abc\n# branch.head main\n? replayed.ts\n");
    expect(
      await dispatcher.dispatch(handoff, {
        runtime,
        stdout: () => {},
        stderr: () => {},
      }),
    ).toBe(1);
    expect(runtime.execCalls).toBe(1);
    expect(
      readGitStatus(
        chooseRepository("/repo", runtime),
        runtime,
        memoizeReadingStore(runtime, runtime.now()),
      )?.stats.untracked,
    ).toBe(1);
  });

  test("dispatches to lazy-registered command and alias", async () => {
    let constructed = false;
    const dispatcher = new CliDispatcher();
    dispatcher.registerLazy(
      "lazy",
      async () => {
        constructed = true;
        return {
          execute: (ctx: CommandContext) => {
            ctx.stdout("lazy executed\n");
            return 0;
          },
        };
      },
      ["lazy_alias"],
    );

    expect(constructed).toBe(false);

    let stdout = "";
    const code = await dispatcher.dispatch(["lazy_alias"], {
      stdout: (chunk) => {
        stdout += chunk;
      },
    });

    expect(code).toBe(0);
    expect(constructed).toBe(true);
    expect(stdout).toBe("lazy executed\n");
  });

  test("defaults to statusline command when no command name provided", async () => {
    let executed = false;
    const statuslineCmd: CliCommand = {
      execute: () => {
        executed = true;
        return 0;
      },
    };

    const dispatcher = new CliDispatcher();
    dispatcher.registerLazy("statusline", async () => statuslineCmd);

    const code = await dispatcher.dispatch([], {});
    expect(code).toBe(0);
    expect(executed).toBe(true);
  });

  test("returns exit code 2 and usage text when unknown command provided", async () => {
    const dispatcher = new CliDispatcher();
    let stderr = "";
    const code = await dispatcher.dispatch(["nonexistent"], {
      stderr: (chunk) => {
        stderr += chunk;
      },
    });

    expect(code).toBe(2);
    expect(stderr).toContain("usage: agent-statusbar");
  });

  test("answers <command> --help or -h with that command's usage on stdout and exits 0", async () => {
    const dispatcher = createDefaultDispatcher();
    for (const args of [
      ["setup", "--help"],
      ["setup", "claude", "--help"],
      ["doctor", "-h"],
      ["preview", "--width=80", "--help"],
      ["config", "presets", "-h"],
    ]) {
      let stdout = "";
      let stderr = "";
      const code = await dispatcher.dispatch(args, {
        runtime: new MockPlatformRuntime(),
        stdout: (chunk) => (stdout += chunk),
        stderr: (chunk) => (stderr += chunk),
      });
      const command = (await dispatcher.resolve(args[0]!))!;

      expect({ args, code, stderr }).toEqual({ args, code: 0, stderr: "" });
      expect(stdout).toBe(`usage: agent-statusbar ${command.usage}\n\n${command.description}\n`);
    }
  });

  test("resolves a name nothing registered to undefined rather than throwing", async () => {
    const dispatcher = new CliDispatcher();
    dispatcher.registerLazy("probe", async () => ({ execute: () => 0 }));

    expect(await dispatcher.resolve("nope")).toBeUndefined();
  });

  test("a --help argument never runs the command or reads its stdin", async () => {
    let executed = false;
    const stdin = new PassThrough();
    const read = spyOn(stdin, "read");
    const dispatcher = new CliDispatcher();
    dispatcher.registerLazy("probe", async () => ({
      usage: "probe [--flag]",
      description: "A probe",
      execute: () => {
        executed = true;
        return 9;
      },
    }));

    let stdout = "";
    const code = await dispatcher.dispatch(["probe", "--flag", "-h"], {
      stdin,
      stdout: (chunk) => (stdout += chunk),
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(executed).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(stdout).toBe("usage: agent-statusbar probe [--flag]\n\nA probe\n");
  });

  test("--help on a command without usage names the command it was registered as, even through an alias", async () => {
    const dispatcher = new CliDispatcher();
    dispatcher.registerLazy("bare", async () => ({ execute: () => 9 }), ["bare_alias"]);

    let stdout = "";
    for (const name of ["bare", "bare_alias"]) {
      expect(
        await dispatcher.dispatch([name, "--help"], {
          stdout: (chunk) => (stdout += chunk),
          stderr: () => {},
        }),
      ).toBe(0);
    }
    expect(stdout).toBe("usage: agent-statusbar bare\nusage: agent-statusbar bare\n");
  });

  test("a hidden command keeps its own handling of --help", async () => {
    const seen: Array<Array<string>> = [];
    const dispatcher = new CliDispatcher();
    dispatcher.registerLazy(
      "__internal",
      async () => ({
        usage: "__internal",
        execute: (ctx) => {
          seen.push(ctx.args);
          return 3;
        },
      }),
      ["__alias"],
      true,
    );

    let stdout = "";
    for (const name of ["__internal", "__alias"]) {
      expect(
        await dispatcher.dispatch([name, "--help"], {
          stdout: (chunk) => (stdout += chunk),
          stderr: () => {},
        }),
      ).toBe(3);
    }
    expect(seen).toEqual([["--help"], ["--help"]]);
    expect(stdout).toBe("");
  });

  test("catches unhandled errors in command execution and outputs to stderr", async () => {
    const failingCmd: CliCommand = {
      execute: () => {
        throw new Error("unexpected error");
      },
    };

    const dispatcher = new CliDispatcher();
    dispatcher.registerLazy("fail", async () => failingCmd);

    let stderr = "";
    const code = await dispatcher.dispatch(["fail"], {
      stderr: (chunk) => {
        stderr += chunk;
      },
    });

    expect(code).toBe(1);
    expect(stderr).toContain("error: unexpected error");
  });

  test("the dispatcher's own lines print control code points as visible escapes", async () => {
    const sequence = "\x1b]0;PWNED\x07";
    const shown = "\\u001b]0;PWNED\\u0007";
    const dispatcher = new CliDispatcher();
    dispatcher.registerLazy(`probe${sequence}`, async () => ({
      usage: `probe${sequence}`,
      description: `A probe${sequence}`,
      execute: () => {
        throw new Error(`failed${sequence}`);
      },
    }));
    const run = async (args: Array<string>) => {
      let stdout = "";
      let stderr = "";
      const code = await dispatcher.dispatch(args, {
        stdout: (chunk) => (stdout += chunk),
        stderr: (chunk) => (stderr += chunk),
      });
      return { code, stdout, stderr };
    };

    expect(await run(["nonexistent"])).toEqual({
      code: 2,
      stdout: "",
      stderr: `usage: agent-statusbar [probe${shown}]\n`,
    });
    expect(await run([`probe${sequence}`, "--help"])).toEqual({
      code: 0,
      stdout: `usage: agent-statusbar probe${shown}\n\nA probe${shown}\n`,
      stderr: "",
    });
    expect(await run([`probe${sequence}`])).toEqual({
      code: 1,
      stdout: "",
      stderr: `error: failed${shown}\n`,
    });
  });

  test("uses default stdout and stderr when deps are omitted", async () => {
    const dispatcher = new CliDispatcher();
    // The defaults write descriptors 1 and 2 directly rather than through `process.stdout`, so
    // this captures them at `fs.writeSync`.
    const writes = spyOn(fs, "writeSync");
    let errOutput = "";
    let outOutput = "";

    writes.mockImplementation(((descriptor: number, buffer: Buffer) => {
      const text = Buffer.from(buffer).toString("utf8");
      if (descriptor === 2) {
        errOutput += text;
      }
      if (descriptor === 1) {
        outOutput += text;
      }
      return buffer.length;
    }) as never);

    try {
      // 1. Unknown command writes to defaultStderr
      const code1 = await dispatcher.dispatch(["unknown_default_cmd"]);
      expect(code1).toBe(2);
      expect(errOutput).toContain("usage: agent-statusbar");

      // 2. Custom command writes to defaultStdout
      dispatcher.registerLazy("out_test", async () => ({
        execute: (ctx) => {
          ctx.stdout("test_stdout_stream\n");
          return 0;
        },
      }));
      const code2 = await dispatcher.dispatch(["out_test"]);
      expect(code2).toBe(0);
      expect(outOutput).toContain("test_stdout_stream");
    } finally {
      writes.mockRestore();
    }
  });
});

async function runSetup(args: Array<string>) {
  const runtime = compiledMockRuntime("/mock/home");
  let stdout = "";
  let stderr = "";
  const code = await new SetupCommand().execute({
    args,
    runtime,
    stdout: (s) => (stdout += s),
    stderr: (s) => (stderr += s),
  });
  // `runSetup` serves both agents, so a write to either provider's settings file counts.
  const written = [
    "/mock/home/.claude/settings.json",
    "/mock/home/.gemini/antigravity-cli/settings.json",
  ].some((file) => runtime.statSync(file) !== null);
  return { code, stdout, stderr, written };
}

describe("Command Handlers Direct Unit Coverage", () => {
  test("HelpCommand outputs usage, descriptions, and synopses for every visible command", async () => {
    const dispatcher = createDefaultDispatcher();
    const cmd = new HelpCommand(dispatcher);
    let stdout = "";
    let stderr = "";
    const code = await cmd.execute({
      args: [],
      runtime: new MockPlatformRuntime(),
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
    });
    expect(code).toBe(0);
    // Requested help is the command's output, so `agent-statusbar help | less` shows it.
    expect(stderr).toBe("");
    expect(stdout).toContain(dispatcher.usageLine());
    for (const { name, hidden } of dispatcher.listCommands()) {
      if (hidden) {
        continue;
      }
      const command = await dispatcher.resolve(name);
      expect(command).toBeDefined();
      expect(command!.description).toMatch(/\S/);
      expect(command!.description).not.toMatch(/[\r\n]/);
      expect(command!.usage).toMatch(/\S/);
      expect(command!.usage).not.toMatch(/[\r\n]/);
      expect(stdout).toContain(`${name} — ${command!.description}`);
      expect(stdout).toContain(`  agent-statusbar ${command!.usage}`);
    }
    expect(stdout).not.toContain("__refresh");
  });

  test("ConfigCommand show, get, and error handling", async () => {
    const cmd = new ConfigCommand();
    const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_CONFIG: "/config.toml" } });

    expect(await cmd.execute({ args: ["init"], runtime, stdout: () => {}, stderr: () => {} })).toBe(
      0,
    );

    // 1. show --raw, the authored document as JSON, as it parses
    let stdout = "";
    let code = await cmd.execute({
      args: ["show", "--raw"],
      runtime,
      stdout: (s) => {
        stdout += s;
      },
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(stdout).toContain('"preset": "default"');

    // 2. get without key
    let stderr = "";
    code = await cmd.execute({
      args: ["get"],
      runtime,
      stdout: () => {},
      stderr: (s) => {
        stderr += s;
      },
    });
    expect(code).toBe(1);
    expect(stderr).toContain("missing key");

    // 3. get valid authored key
    stdout = "";
    code = await cmd.execute({
      args: ["get", "layout.preset"],
      runtime,
      stdout: (s) => {
        stdout += s;
      },
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(stdout).toBe("default\n");

    // 4. get layout object key
    stdout = "";
    code = await cmd.execute({
      args: ["get", "layout"],
      runtime,
      stdout: (s) => {
        stdout += s;
      },
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(stdout).toContain('"preset"');

    // 5. get unknown key
    stderr = "";
    code = await cmd.execute({
      args: ["get", "unknownKey"],
      runtime,
      stdout: () => {},
      stderr: (s) => {
        stderr += s;
      },
    });
    expect(code).toBe(1);
    expect(stderr).toContain("unknown config key");
  });

  test("config init keeps the first of a repeated --preset, unlike setup", async () => {
    for (const args of [
      ["init", "--preset", "minimal", "--preset", "dense"],
      ["init", "--preset=minimal", "--preset=dense"],
    ]) {
      const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_CONFIG: "/config.toml" } });
      const code = await new ConfigCommand().execute({
        args,
        runtime,
        stdout: () => {},
        stderr: () => {},
      });
      expect({ args, code }).toEqual({ args, code: 0 });
      expect(Bun.TOML.parse(runtime.readFileSync("/config.toml"))).toEqual({
        layout: { preset: "minimal" },
      });
    }
  });

  test("SetupCommand argument parsing and execution", async () => {
    const cmd = new SetupCommand();
    // Compiled, so setup stages and writes instead of refusing as it does from source.
    const runtime = compiledMockRuntime("/mock/home");

    // 1. Success execution with custom flags
    let stdout = "";
    let code = await cmd.execute({
      args: ["-a", "claude"],
      runtime,
      stdout: (s) => {
        stdout += s;
      },
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(stdout).toContain("Successfully configured statusLine");

    // 2. Success execution with positional agent argument
    stdout = "";
    code = await cmd.execute({
      args: ["antigravity"],
      runtime,
      stdout: (s) => {
        stdout += s;
      },
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(stdout).toContain("Successfully configured statusLine");

    // 3. Unknown agent rejected before anything is written
    let stderr = "";
    code = await cmd.execute({
      args: ["--agent", "codex"],
      runtime,
      stdout: () => {},
      stderr: (s) => {
        stderr += s;
      },
    });
    expect(code).toBe(1);
    expect(stderr).toContain("error: unknown agent 'codex'");
    expect(stderr).toContain("usage: agent-statusbar setup");

    // 4. Non-numeric --refresh-interval rejected
    stderr = "";
    code = await cmd.execute({
      args: ["--refresh-interval", "soon"],
      runtime,
      stdout: () => {},
      stderr: (s) => {
        stderr += s;
      },
    });
    expect(code).toBe(1);
    expect(stderr).toContain("error: --refresh-interval must be an integer of at least 1");

    // 5. Negative --padding rejected
    stderr = "";
    code = await cmd.execute({
      args: ["--padding", "-1"],
      runtime,
      stdout: () => {},
      stderr: (s) => {
        stderr += s;
      },
    });
    expect(code).toBe(1);
    expect(stderr).toContain("error: --padding must be a non-negative integer");

    // 6. Unrecognized argument rejected
    stderr = "";
    code = await cmd.execute({
      args: ["--bogus-flag"],
      runtime,
      stdout: () => {},
      stderr: (s) => {
        stderr += s;
      },
    });
    expect(code).toBe(1);
    expect(stderr).toContain("error: unknown setup argument '--bogus-flag'");

    // 7. --no-refresh removes a refreshInterval set by an earlier run
    code = await cmd.execute({
      args: ["-a", "claude", "--refresh-interval", "5"],
      runtime,
      stdout: () => {},
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(
      (
        JSON.parse(runtime.readFileSync("/mock/home/.claude/settings.json")) as {
          statusLine: { refreshInterval?: number };
        }
      ).statusLine.refreshInterval,
    ).toBe(5);

    code = await cmd.execute({
      args: ["-a", "claude", "--no-refresh"],
      runtime,
      stdout: () => {},
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(
      (
        JSON.parse(runtime.readFileSync("/mock/home/.claude/settings.json")) as {
          statusLine: { refreshInterval?: number };
        }
      ).statusLine.refreshInterval,
    ).toBeUndefined();

    // 8. A configuration failure surfaces through stderr and a non-zero exit. The broken file is
    // restored afterwards, so step 11 still writes Antigravity's settings.
    const antigravitySettings = "/mock/home/.gemini/antigravity-cli/settings.json";
    const antigravityBefore = runtime.readFileSync(antigravitySettings);
    runtime.writeFileSync(antigravitySettings, "not json");
    stderr = "";
    code = await cmd.execute({
      args: ["antigravity"],
      runtime,
      stdout: () => {},
      stderr: (s) => {
        stderr += s;
      },
    });
    expect(code).toBe(1);
    expect(stderr).toContain("Failed to configure statusLine");
    runtime.writeFileSync(antigravitySettings, antigravityBefore);

    // 9. Names inherited from Object.prototype are reported as unknown arguments, not looked up
    // as if they were declared flags.
    for (const inherited of ["constructor", "toString", "__proto__"]) {
      stderr = "";
      code = await cmd.execute({
        args: [inherited],
        runtime,
        stdout: () => {},
        stderr: (s) => {
          stderr += s;
        },
      });
      expect(code).toBe(1);
      expect(stderr).toContain(`error: unknown setup argument '${inherited}'`);
    }

    // 9b. A prototype-name argument followed by other flags must not smuggle its way into
    // Object.prototype and let parsing continue to a real write.
    stderr = "";
    code = await cmd.execute({
      args: ["__proto__", "x", "-a", "claude"],
      runtime,
      stdout: () => {},
      stderr: (s) => {
        stderr += s;
      },
    });
    expect(code).toBe(1);
    expect(stderr).toContain("error: unknown setup argument '__proto__'");

    // 10. A value-taking flag with no following value is a missing value, not a blank setting
    stderr = "";
    code = await cmd.execute({
      args: ["--padding"],
      runtime,
      stdout: () => {},
      stderr: (s) => {
        stderr += s;
      },
    });
    expect(code).toBe(1);
    expect(stderr).toContain("error: missing value for setup argument '--padding'");

    // 11. --padding 0 is the minimum accepted value
    stdout = "";
    code = await cmd.execute({
      args: ["--padding", "0"],
      runtime,
      stdout: (s) => {
        stdout += s;
      },
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(stdout).toContain("Successfully configured statusLine");
  });

  describe("SetupCommand refuses a flag that belongs to the other provider", () => {
    test("setup antigravity names the first Claude-only flag and writes nothing", async () => {
      const run = await runSetup([
        "antigravity",
        "--agent-panel",
        "--refresh-interval",
        "5",
        "--hide-vim-mode-indicator",
        "--replace-existing",
      ]);
      expect(run.code).toBe(1);
      expect(
        run.stderr.startsWith("error: --agent-panel applies only to claude, not antigravity\n"),
      ).toBe(true);
      expect(run.stderr).toContain("usage: agent-statusbar setup");
      expect(run.written).toBe(false);
    });

    test("a refused flag is refused before the settings file is read", async () => {
      const runtime = new MockPlatformRuntime();
      const settings = "/mock/home/.claude/settings.json";
      runtime.writeFileSync(settings, "{");
      let stdout = "";
      let stderr = "";
      const code = await new SetupCommand().execute({
        args: ["claude", "--stack-with-default"],
        runtime,
        stdout: (s) => (stdout += s),
        stderr: (s) => (stderr += s),
      });
      expect(code).toBe(1);
      expect(stderr).toContain(
        "error: --stack-with-default applies only to antigravity, not claude\n",
      );
      expect(stdout + stderr).not.toContain("Refusing to overwrite");
      expect(runtime.readFileSync(settings)).toBe("{");
    });

    test("the agent is final only after the loop, and defaults to antigravity", async () => {
      const defaulted = await runSetup(["--no-refresh"]);
      expect(defaulted.code).toBe(1);
      expect(defaulted.stderr).toContain(
        "error: --no-refresh applies only to claude, not antigravity\n",
      );
      expect(defaulted.written).toBe(false);

      const trailingAgent = await runSetup(["--no-refresh", "claude"]);
      expect({ code: trailingAgent.code, stderr: trailingAgent.stderr }).toEqual({
        code: 0,
        stderr: "",
      });
      expect(trailingAgent.written).toBe(true);

      const flagAgent = await runSetup(["--no-stack-with-default", "-a", "claude"]);
      expect(flagAgent.code).toBe(1);
      expect(
        flagAgent.stderr.startsWith(
          "error: --no-stack-with-default applies only to antigravity, not claude\n",
        ),
      ).toBe(true);
      expect(flagAgent.written).toBe(false);
    });

    // A literal list, not the adapters' acceptedFlags, so moving a flag into the wrong adapter's
    // list turns its row red.
    test.each([
      ["--agent-panel", "claude", "antigravity"],
      ["--no-agent-panel", "claude", "antigravity"],
      ["--refresh-interval", "claude", "antigravity"],
      ["--no-refresh", "claude", "antigravity"],
      ["--hide-vim-mode-indicator", "claude", "antigravity"],
      ["--show-vim-mode-indicator", "claude", "antigravity"],
      ["--stack-with-default", "antigravity", "claude"],
      ["--no-stack-with-default", "antigravity", "claude"],
    ])("%s belongs to %s and is refused for %s", async (flag, owner, other) => {
      const run = await runSetup([other, flag, ...(flag === "--refresh-interval" ? ["5"] : [])]);
      expect(run.code).toBe(1);
      expect(run.stderr.startsWith(`error: ${flag} applies only to ${owner}, not ${other}\n`)).toBe(
        true,
      );
      expect(run.written).toBe(false);
    });

    test("--replace-existing is accepted by setup antigravity as well as setup claude", async () => {
      for (const agent of ["antigravity", "claude"]) {
        const run = await runSetup([agent, "--replace-existing"]);
        expect({ agent, code: run.code, stderr: run.stderr }).toEqual({
          agent,
          code: 0,
          stderr: "",
        });
        expect(run.written).toBe(true);
      }
    });

    test("shared flags and each provider's own flags are accepted", async () => {
      for (const args of [
        ["claude", "--padding", "2", "--replace-existing"],
        ["antigravity", "--padding", "2", "--stack-with-default"],
      ]) {
        const run = await runSetup(args);
        expect({ args, code: run.code, stderr: run.stderr }).toEqual({ args, code: 0, stderr: "" });
        expect(run.written).toBe(true);
      }
    });

    test("a per-token error keeps its precedence over the provider check", async () => {
      const run = await runSetup(["--refresh-interval", "soon", "claude"]);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("error: --refresh-interval must be an integer of at least 1");
      expect(run.stderr).not.toContain("applies only to");
    });
  });

  test("setup claude refuses --subagents and --no-subagents as unknown arguments and writes and stages nothing", async () => {
    for (const flag of ["--subagents", "--no-subagents"]) {
      const runtime = compiledMockRuntime("/mock/home");
      let out = "";
      const code = await new SetupCommand().execute({
        args: ["claude", flag],
        runtime,
        stdout: (s) => (out += s),
        stderr: (s) => (out += s),
      });
      expect({ flag, code, out }).toEqual({
        flag,
        code: 1,
        out: `error: unknown setup argument '${flag}'\nusage: agent-statusbar ${new SetupCommand().usage}\n`,
      });
      for (const written of [
        "/mock/home/.claude/settings.json",
        "/mock/home/.claude/skills/agent-statusbar/hooks/hooks.json",
        "/mock/home/.local/share/agent-statusbar/bin/agent-statusbar",
      ]) {
        expect({ flag, written, stat: runtime.lstatSync(written) }).toEqual({
          flag,
          written,
          stat: null,
        });
      }
    }
  });

  test("StatuslineCommand execution with forced agent and helper", async () => {
    const cmd = new StatuslineCommand();
    const runtime = new MockPlatformRuntime();
    runtime.setStdin(JSON.stringify({ model: { display_name: "TestModel" } }));

    let stdout = "";
    const code = await cmd.execute({
      args: ["claude"],
      runtime,
      stdin: undefined,
      stdout: (s) => {
        stdout += s;
      },
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(stdout).toContain("TestModel");
    expect(stdout.endsWith("\n")).toBe(true);
    expect(stdout.endsWith("\n\n")).toBe(false);
  });

  test("StatuslineCommand renders an exactly 65,536-byte payload", async () => {
    const runtime = new MockPlatformRuntime();
    const shell = JSON.stringify({ model: { display_name: "ExactModel" }, padding: "" });
    runtime.setStdin(shell.replace('""}', `"${"x".repeat(65_536 - Buffer.byteLength(shell))}"}`));

    let stdout = "";
    const code = await new StatuslineCommand().execute({
      args: ["claude"],
      runtime,
      stdout: (value) => (stdout += value),
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(stdout).toContain("ExactModel");
    expect(stdout.endsWith("\n")).toBe(true);
    expect(stdout.endsWith("\n\n")).toBe(false);
  });

  test("StatuslineCommand falls back immediately on overflow without EOF", async () => {
    const runtime = new MockPlatformRuntime();
    const stdin = new PassThrough();
    let stdout = "";
    const execution = new StatuslineCommand().execute({
      args: [],
      runtime,
      stdin,
      stdout: (value) => (stdout += value),
      stderr: () => {},
    });
    stdin.write(Buffer.alloc(65_537, 0x78));

    expect(await execution).toBe(0);
    expect(stdout).toBe("agent-statusbar\n");
  });

  test("StatuslineCommand renders a complete payload from a host that never closes stdin", async () => {
    // agy writes the whole payload and holds stdin open; waiting for EOF
    // would spend the deadline and lose the frame to the fallback.
    const runtime = new MockPlatformRuntime();
    const stdin = new PassThrough();
    let stdout = "";
    const execution = new StatuslineCommand().execute({
      args: ["claude"],
      runtime,
      stdin,
      stdout: (value) => (stdout += value),
      stderr: () => {},
    });
    stdin.write(JSON.stringify(documentedPayload("claude")));

    expect(await execution).toBe(0);
    expect(stdout).not.toBe("agent-statusbar\n");
    expect(stdout).toContain("Opus");
  });

  test("StatuslineCommand bounded failures bypass provider lifecycle work", async () => {
    class FailedBoundedRuntime extends MockPlatformRuntime {
      lifecycleReads = 0;

      override readBoundedStdin(): Promise<BoundedStdinResult> {
        const failed = {
          ok: false,
          reason: "overflow",
          // Deliberately present so removing the command short-circuit would render a valid
          // provider payload instead of falling back during provider detection.
          input: JSON.stringify({ model: { display_name: "Must not render" } }),
        } as const;
        return Promise.resolve(failed);
      }

      override now(): Date {
        this.lifecycleReads++;
        return super.now();
      }
    }

    const runtime = new FailedBoundedRuntime();
    let stdout = "";
    expect(
      await new StatuslineCommand().execute({
        args: ["claude"],
        runtime,
        stdout: (value) => (stdout += value),
        stderr: () => {},
      }),
    ).toBe(0);
    expect(stdout).toBe("agent-statusbar\n");
    expect(runtime.lifecycleReads).toBe(0);
  });

  test("StatuslineCommand falls back on deadline and stream errors", async () => {
    for (const failure of ["timeout", "error"] as const) {
      const runtime = new MockPlatformRuntime();
      const stdin = new PassThrough();
      let stdout = "";
      const execution = new StatuslineCommand().execute({
        args: [],
        runtime,
        stdin,
        stdout: (value) => (stdout += value),
        stderr: () => {},
      });
      if (failure === "timeout") {
        stdin.write("below bound and still open");
      } else {
        stdin.destroy(new Error("hostile stdin"));
      }

      expect(await execution).toBe(0);
      expect(stdout).toBe("agent-statusbar\n");
    }
  });

  test("StatuslineCommand sends bounded malformed JSON through provider fallback", async () => {
    const runtime = new MockPlatformRuntime();
    runtime.setStdin("{malformed");
    let stdout = "";

    expect(
      await new StatuslineCommand().execute({
        args: [],
        runtime,
        stdout: (value) => (stdout += value),
        stderr: () => {},
      }),
    ).toBe(0);
    expect(stdout).toBe("agent-statusbar\n");
  });

  // The registrations in `createDefaultDispatcher` are the only statement of which names reach
  // which command, so resolve every name it accepts, aliases included, to the command it runs.
  test("default dispatcher's command table maps every name and alias to its canonical command", async () => {
    const dispatcher = createDefaultDispatcher();
    const expected = {
      statusline: StatuslineCommand,
      "agent-panel": AgentPanelCommand,
      setup: SetupCommand,
      uninstall: UninstallCommand,
      config: ConfigCommand,
      version: VersionCommand,
      "-v": VersionCommand,
      "--version": VersionCommand,
      help: HelpCommand,
      "-h": HelpCommand,
      "--help": HelpCommand,
      preview: PreviewCommand,
      doctor: DoctorCommand,
      legend: LegendCommand,
      __refresh: RefreshCommand,
    } satisfies Record<string, new (...args: Array<never>) => CliCommand>;

    for (const [name, command] of Object.entries(expected)) {
      expect({ name, resolved: await dispatcher.resolve(name) }).toEqual({
        name,
        resolved: expect.any(command),
      });
    }
  });

  // Every other assertion on the derived usage line is `toContain` / `not.toContain`, which
  // cannot notice an alias leaking into `registrations` (or `__refresh` losing its `hidden`
  // flag) as long as the canonical names are still present somewhere in the string. Pin the
  // exact set and order so either mistake goes red instead of passing by inspection.
  test("default dispatcher's usage line is exactly the ten canonical, non-hidden command names", () => {
    const dispatcher = createDefaultDispatcher();

    expect(dispatcher.usageLine()).toBe(
      "usage: agent-statusbar [statusline|agent-panel|setup|uninstall|config|version|help|preview|doctor|legend]",
    );
    expect(dispatcher.listCommands().map((r) => r.name)).toEqual([
      "statusline",
      "agent-panel",
      "setup",
      "uninstall",
      "config",
      "version",
      "help",
      "preview",
      "doctor",
      "legend",
      "__refresh",
    ]);
  });
});

// Bun stamps every bundled module's source path as a `// <path>` comment ahead of its code
// (confirmed by inspection); collecting those from a chunk and every chunk reachable from it
// through a *static* import edge is the module graph that chunk evaluates.
function staticChunkImportSpecifiers(text: string): Set<string> {
  const specifiers = new Set<string>();
  for (const match of text.matchAll(/\bfrom\s*["'](\.\/chunk-[\w.-]+\.js)["']/g)) {
    specifiers.add(match[1]!);
  }
  for (const match of text.matchAll(/\bimport\s*["'](\.\/chunk-[\w.-]+\.js)["']/g)) {
    specifiers.add(match[1]!);
  }
  return specifiers;
}

// `createDefaultDispatcher`'s remark claims two module graphs. The entry point's own graph
// stops at the dispatcher: it contains no command module and not `src/providers/registry.ts`, so
// `--version`, `help` and `__refresh` never evaluate the render graph. A `statusline` render's
// graph contains no command module but `statusline.ts`, and never touches
// `src/install/installer.ts`.
//
// Spawning `bun src/main.ts statusline` and tracing `require.cache` would prove the *runtime*
// graph directly, but it is slow enough (a fresh Bun process per assertion) that it does not
// belong in the primary suite. `Bun.build` with `splitting: true` proves the same shape from the
// *static* graph in single-digit milliseconds: every command wired through
// `dispatcher.registerLazy`, `statusline` included, sits behind a runtime `import()`, so Bun's
// bundler factors it into its own chunk, reachable only through that dynamic `import()`.
//
// Reading only the entry chunk's own text is not enough: when a module is *also* imported
// statically somewhere (a stray top-level `import`, or a factory that returns a statically
// imported command while the original `registerLazy` factory is still sitting right there,
// unremoved), Bun's bundler hoists that shared module OUT of the entry chunk into its own chunk
// to avoid duplicating it between the entry and the dynamic-import call site. The entry then only
// carries a *static* `import { X } from "./chunk-*.js"` pointing at it: the module's own
// `// <path>` stamp never appears in the entry chunk's text, so a substring check on that text
// alone stays green straight through the regression. Bun.build with a stray static import proves
// this doesn't just tickle a rare corner: it is the same hoist that must fire once a module
// belongs to a shared registerLazy factory at all.
//
// So the walk below follows a chunk's *static* import edges (`import ... from "./chunk-*.js"`
// and bare `import "./chunk-*.js"`, both of which Bun only ever emits for eagerly-loaded chunks)
// transitively across every chunk they lead to, and unions the `// <path>` stamps found along
// the way into one module set. Dynamic `import("./chunk-*.js")` specifiers are deliberately
// excluded from that walk: those are exactly the lazy edges this test exists to allow. Walking
// from the entry chunk gives the entry graph, what every command evaluates before it dispatches.
// Walking from the entry chunk and from the chunk stamped `src/commands/statusline.ts` gives the
// render graph, what a `statusline` render evaluates once its one lazy edge resolves.
// `src/install/installer.ts` shows up in either set whenever `doctor.ts` is dragged in statically,
// since `doctor.ts` imports it: this test must catch transitive drag-in as well as the direct case.
//
// This is a static-reachability proof, not a runtime one: it would not catch a lazy factory that
// still manages to execute its module eagerly through some other path. It does catch the mistake
// this block exists to guard against: a command module, `src/providers/registry.ts` or
// `src/install/installer.ts` becoming a *static* dependency of the entry point, whether through a stray
// top-level import left alongside its `registerLazy` factory, or through a factory that returns
// a statically imported command instead of importing it.
describe("statusline module graph", () => {
  const entrypoint = path.join(import.meta.dir, "..", "..", "src", "main.ts");

  interface StaticGraph {
    modules: Set<string>;
    builtins: Set<string>;
  }

  interface ModuleGraphs {
    entry: StaticGraph;
    render: StaticGraph;
    /** Every module stamped in any chunk, lazy ones included. */
    bundled: Set<string>;
  }

  async function buildModuleGraphs(): Promise<ModuleGraphs> {
    const result = await Bun.build({ entrypoints: [entrypoint], target: "bun", splitting: true });
    const textsByPath = new Map<string, string>();
    for (const output of result.outputs) {
      textsByPath.set(output.path, await output.text());
    }
    const entry = result.outputs.find((output) => output.kind === "entry-point");
    if (!entry) {
      throw new Error("Bun.build produced no entry-point output for src/main.ts");
    }
    const statusline = result.outputs.find((output) =>
      /^\/\/ src\/commands\/statusline\.ts$/m.test(textsByPath.get(output.path)!),
    );
    if (!statusline) {
      throw new Error("Bun.build emitted no chunk for src/commands/statusline.ts");
    }

    function staticClosure(roots: Array<string>): StaticGraph {
      const modules = new Set<string>();
      const builtins = new Set<string>();
      const visited = new Set(roots);
      const pending = [...roots];
      while (pending.length > 0) {
        const text = textsByPath.get(pending.pop()!);
        if (text === undefined) {
          continue;
        }
        for (const match of text.matchAll(/^\/\/ (src\/.+)$/gm)) {
          modules.add(match[1]!);
        }
        // Bun emits the specifier without its `node:` prefix, so both spellings count.
        for (const match of text.matchAll(/\bfrom\s*["'](?:node:)?(crypto|os|url)["']/g)) {
          builtins.add(match[1]!);
        }
        for (const specifier of staticChunkImportSpecifiers(text)) {
          if (visited.has(specifier)) {
            continue;
          }
          visited.add(specifier);
          pending.push(specifier);
        }
      }
      return { modules, builtins };
    }

    const bundled = new Set<string>();
    for (const text of textsByPath.values()) {
      for (const match of text.matchAll(/^\/\/ (src\/.+)$/gm)) {
        bundled.add(match[1]!);
      }
    }
    return {
      entry: staticClosure([entry.path]),
      render: staticClosure([entry.path, statusline.path]),
      bundled,
    };
  }

  let moduleGraphs: Promise<ModuleGraphs> | undefined;
  function graphs(): Promise<ModuleGraphs> {
    moduleGraphs ??= buildModuleGraphs();
    return moduleGraphs;
  }

  const forbiddenModules = [
    "src/commands/agentPanel.ts",
    "src/statusline/agentPanel.ts",
    "src/commands/setup.ts",
    "src/commands/uninstall.ts",
    "src/commands/doctor.ts",
    "src/commands/preview/index.ts",
    "src/commands/preview/clock.ts",
    "src/commands/preview/claudeFixture.ts",
    "src/commands/preview/antigravityFixture.ts",
    "src/commands/config.ts",
    "src/commands/legend.ts",
    "src/commands/help.ts",
    "src/commands/version.ts",
    "src/commands/refresh.ts",
    "src/install/installer.ts",
    "src/install/engine.ts",
    "src/install/staging.ts",
    "src/install/settingsIo.ts",
    "src/install/claude.ts",
    "src/install/antigravity.ts",
    "src/install/types.ts",
    "src/install/claudeModFiles.ts",
    "src/readings/cacheRootRemoval.ts",
    // The embedded plugin files: only `setup antigravity` loads them, through a dynamic import.
    "src/install/pluginFiles.ts",
  ];

  test("the embedded plugin files are bundled, but only behind a lazy edge", async () => {
    const { entry, render, bundled } = await graphs();
    // Present in the build, so their absence from both graphs below is not vacuous.
    expect(bundled.has("src/install/pluginFiles.ts")).toBe(true);
    expect(forbiddenModules.filter((modulePath) => !bundled.has(modulePath))).toEqual([]);
    expect(entry.modules.has("src/install/pluginFiles.ts")).toBe(false);
    expect(render.modules.has("src/install/pluginFiles.ts")).toBe(false);
  });

  // `index.ts` and `dispatcher.ts` are the routing layer every command goes through, and
  // `types.ts` only declares types; everything else under `src/commands/` belongs to one command.
  const routingModules = new Set([
    "src/commands/index.ts",
    "src/commands/dispatcher.ts",
    "src/commands/types.ts",
  ]);

  test("the entry graph stops at the dispatcher, without the provider registry or any command module", async () => {
    const { entry } = await graphs();
    expect(entry.modules.has("src/commands/dispatcher.ts")).toBe(true);
    expect(entry.modules.has("src/providers/registry.ts")).toBe(false);
    expect(entry.modules.has("src/commands/statusline.ts")).toBe(false);
    const commandModules = [...entry.modules].filter(
      (modulePath) => modulePath.startsWith("src/commands/") && !routingModules.has(modulePath),
    );
    expect(
      commandModules,
      `entry graph reached command modules: ${commandModules.join(", ")}`,
    ).toEqual([]);
    const hits = forbiddenModules.filter((modulePath) => entry.modules.has(modulePath));
    expect(hits, `entry graph unexpectedly reached: ${hits.join(", ")}`).toEqual([]);
  });

  test("the render graph excludes every other lazily-dispatched command module and the installer", async () => {
    const { render } = await graphs();
    const hits = forbiddenModules.filter((modulePath) => render.modules.has(modulePath));
    expect(hits, `render graph unexpectedly reached: ${hits.join(", ")}`).toEqual([]);
  });

  test("the render graph carries only the main statusline render path", async () => {
    const { render } = await graphs();
    expect(render.modules.has("src/commands/statusline.ts")).toBe(true);
    expect(render.modules.has("src/providers/registry.ts")).toBe(true);
    expect(render.modules.has("src/commands/agentPanel.ts")).toBe(false);
  });

  test("the render graph carries the reading store without optional runtime builtins", async () => {
    const { render } = await graphs();
    // Every persistent reading goes through the store, so a render initializes it by design.
    expect(render.modules.has("src/readings/store.ts")).toBe(true);
    expect(render.modules.has("src/readings/claims.ts")).toBe(true);

    // Hashes go through `Bun.CryptoHasher` and UUIDs through the global `crypto`, so the render
    // graph imports none of these builtins.
    expect(Array.from(render.builtins)).toEqual([]);
  });
});
