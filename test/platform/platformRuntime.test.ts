import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { descriptorMayBeTerminal } from "../../src/platform/systemInfo";
import {
  BunRuntimeAdapter,
  RUNTIME_METHODS,
  normalizeBunArgv,
  withRuntime,
  xdgBaseDirectory,
} from "../../src/platform/platformRuntime";
import type { PlatformRuntime } from "../../src/platform/platformRuntime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";

test("MockPlatformRuntime supports in-memory file system operations", () => {
  const mock = new MockPlatformRuntime();
  expect(mock.statSync("/virtual/file.txt")).toBeNull();

  mock.mkdirSync("/virtual", { recursive: true });
  mock.writeFileSync("/virtual/file.txt", "hello world");

  expect(mock.statSync("/virtual/file.txt")).not.toBeNull();
  expect(mock.readFileSync("/virtual/file.txt")).toBe("hello world");

  const stat = mock.statSync("/virtual/file.txt");
  expect(stat).toBeTruthy();
  expect(stat?.isFile()).toBe(true);
  expect(stat?.isDirectory()).toBe(false);

  const files = mock.readdirSync("/virtual");
  expect(files).toEqual(["file.txt"]);

  mock.unlinkSync("/virtual/file.txt");
  expect(mock.statSync("/virtual/file.txt")).toBeNull();
});

test("MockPlatformRuntime readdirSync follows final directory links and fails closed", () => {
  const mock = new MockPlatformRuntime();
  mock.mkdirSync("/targets/absolute/nested", { recursive: true });
  mock.writeFileSync("/targets/absolute/first.txt", "first");
  mock.writeFileSync("/targets/absolute/nested/second.txt", "second");
  mock.mkdirSync("/targets/relative", { recursive: true });
  mock.writeFileSync("/targets/relative/third.txt", "third");

  mock.symlinkSync("/targets/absolute", "/links/absolute");
  mock.symlinkSync("../targets/relative", "/links/relative");
  mock.symlinkSync("/targets/missing", "/links/broken");
  mock.symlinkSync("loop-b", "/links/loop-a");
  mock.symlinkSync("loop-a", "/links/loop-b");

  expect(mock.readdirSync("/links/absolute").sort()).toEqual(["first.txt", "nested"]);
  expect(mock.readdirSync("/links/relative")).toEqual(["third.txt"]);
  expect(mock.readdirSync("/links/broken")).toEqual([]);
  expect(mock.readdirSync("/links/loop-a")).toEqual([]);

  expect(mock.lstatSync("/links/absolute")?.isSymbolicLink()).toBe(true);
  expect(mock.statSync("/links/absolute")?.isDirectory()).toBe(true);
  expect(mock.lstatSync("/links/broken")?.isSymbolicLink()).toBe(true);
  expect(mock.statSync("/links/broken")).toBeNull();
  expect(mock.lstatSync("/links/loop-a")?.isSymbolicLink()).toBe(true);
  expect(mock.statSync("/links/loop-a")).toBeNull();
});

test("MockPlatformRuntime preserves a directory mode when mkdirSync omits it", () => {
  const mock = new MockPlatformRuntime();
  const directory = "/virtual/preserved-mode";

  mock.mkdirSync(directory, { mode: 0o700 });
  mock.mkdirSync(directory, { recursive: true });

  expect(mock.statSync(directory)?.mode).toBe(0o700);
});

test("MockPlatformRuntime replaces a directory mode when mkdirSync supplies one", () => {
  const mock = new MockPlatformRuntime();
  const directory = "/virtual/replaced-mode";

  mock.mkdirSync(directory, { mode: 0o700 });
  mock.mkdirSync(directory, { mode: 0o755 });

  expect(mock.statSync(directory)?.mode).toBe(0o755);
});

test("MockPlatformRuntime seals its home directory inside the virtual filesystem", () => {
  const previousHome = process.env.HOME;
  process.env.HOME = "/overridden/mock/home";

  try {
    expect(new MockPlatformRuntime().homedir()).toBe("/mock/home");
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
  }
});

function expectExclusiveCreateFailure(write: () => void): void {
  let error: NodeJS.ErrnoException | undefined;
  try {
    write();
  } catch (error_) {
    error = error_ as NodeJS.ErrnoException;
  }
  expect(error?.code).toBe("EEXIST");
  expect(error?.message).toContain("EEXIST");
}

/** The errno code `lstatSync` throws for `filePath`, or undefined when it answers. */
function lstatFailureCode(runtime: PlatformRuntime, filePath: string): string | undefined {
  try {
    runtime.lstatSync(filePath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code;
  }
  return undefined;
}

function testWriteFileCapabilities(name: string, runtime: PlatformRuntime, filePath: string) {
  test(`${name} writeFileSync flag wx creates exclusively`, () => {
    runtime.writeFileSync(filePath, "first", { flag: "wx" });
    expect(runtime.readFileSync(filePath)).toBe("first");

    expectExclusiveCreateFailure(() => runtime.writeFileSync(filePath, "second", { flag: "wx" }));
    expect(runtime.readFileSync(filePath)).toBe("first");
  });

  test(`${name} statSync exposes permission bits written by writeFileSync`, () => {
    runtime.writeFileSync(`${filePath}.mode`, "shared", { mode: 0o666, flag: "wx" });

    const stat = runtime.statSync(`${filePath}.mode`);
    expect(stat).toBeTruthy();
    expect((stat?.mode ?? 0) & 0o777).toBe(0o666);
  });
}

function testAtomicFileCapabilities(
  name: string,
  runtime: PlatformRuntime,
  directory: string,
  createSymlink: (target: string, linkPath: string) => void,
) {
  test(`${name} exposes link metadata and atomically renames a replacement`, () => {
    const targetPath = path.join(directory, "atomic-target.json");
    const linkPath = path.join(directory, "atomic-link.json");
    const temporaryPath = path.join(directory, ".atomic-target.uuid.tmp");
    runtime.mkdirSync(directory, { recursive: true });
    runtime.writeFileSync(targetPath, "old", { mode: 0o640 });
    createSymlink("atomic-target.json", linkPath);

    expect(runtime.lstatSync(linkPath)?.isSymbolicLink()).toBe(true);
    expect(runtime.statSync(linkPath)?.isFile()).toBe(true);

    runtime.writeFileSync(temporaryPath, "new", { mode: 0o640, flag: "wx" });
    runtime.renameSync?.(temporaryPath, targetPath);

    expect(runtime.readFileSync(linkPath)).toBe("new");
    expect(runtime.statSync(temporaryPath)).toBeNull();
    expect(runtime.lstatSync(linkPath)?.isSymbolicLink()).toBe(true);
  });
}

testWriteFileCapabilities(
  "MockPlatformRuntime",
  new MockPlatformRuntime(),
  "/virtual/capability.txt",
);
const mockAtomicRuntime = new MockPlatformRuntime();
testAtomicFileCapabilities(
  "MockPlatformRuntime",
  mockAtomicRuntime,
  "/virtual/atomic-capability",
  (target, linkPath) => mockAtomicRuntime.symlinkSync(target, linkPath),
);

test("MockPlatformRuntime resolves source and compiled background self-relaunch", () => {
  const args = ["__refresh", "git-status", "value with spaces", "$(opaque)"] as const;
  const cases = [
    {
      argv: ["/usr/local/bin/bun", "/app/src/main.ts", "statusline"],
      expected: ["/usr/local/bin/bun", "/app/src/main.ts", ...args],
    },
    {
      argv: ["/usr/local/bin/agent-statusbar", "statusline"],
      expected: ["/usr/local/bin/agent-statusbar", ...args],
    },
    {
      argv: ["C:\\Program Files\\agent-statusbar.exe", "statusline"],
      expected: ["C:\\Program Files\\agent-statusbar.exe", ...args],
    },
  ] as const;

  for (const { argv, expected } of cases) {
    const runtime = new MockPlatformRuntime({ argv });
    expect(runtime.spawnSelfBackground(args)).toBe(true);
    expect(runtime.getBackgroundSpawns()[0]).toEqual([...expected]);
  }
});

test("MockPlatformRuntime rejects malformed or failed background self-relaunch", () => {
  const emptyArgs = new MockPlatformRuntime({ argv: ["agent-statusbar"] });
  expect(emptyArgs.spawnSelfBackground([])).toBe(false);
  expect(emptyArgs.getBackgroundSpawns()).toHaveLength(0);

  const missingExecutable = new MockPlatformRuntime({ argv: [] });
  expect(missingExecutable.spawnSelfBackground(["__refresh", "git-status"])).toBe(false);
  expect(missingExecutable.getBackgroundSpawns()).toHaveLength(0);

  const missingSourceEntrypoint = new MockPlatformRuntime({ argv: ["bun"] });
  expect(missingSourceEntrypoint.spawnSelfBackground(["__refresh", "git-status"])).toBe(false);
  expect(missingSourceEntrypoint.getBackgroundSpawns()).toHaveLength(0);

  const failedLaunch = new MockPlatformRuntime({ argv: ["agent-statusbar"] });
  failedLaunch.spawnBackground = () => false;
  expect(failedLaunch.spawnSelfBackground(["__refresh", "git-status"])).toBe(false);

  const throwingLaunch = new MockPlatformRuntime({ argv: ["agent-statusbar"] });
  throwingLaunch.spawnBackground = () => {
    throw new Error("spawn failed");
  };
  expect(throwingLaunch.spawnSelfBackground(["__refresh", "git-status"])).toBe(false);
});

test("MockPlatformRuntime reads no host environment", () => {
  const mock = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_CONFIG: "/mock/config.json" } });

  expect(process.env.PATH).toBeDefined();
  expect(mock.env("PATH")).toBeUndefined();
});

test("the stdout terminal guard answers for every kind of descriptor, and never throws", () => {
  // The guard's whole job is to be cheap enough to run before every render, so it is an `fstat`
  // rather than an `isatty` and answers "could this be a terminal" rather than "is it one". These
  // are the descriptor kinds a statusline actually gets handed, pinned so the conservative
  // direction stays conservative.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-guard-"));
  const regularFile = path.join(directory, "payload.json");
  fs.writeFileSync(regularFile, "{}");

  const file = fs.openSync(regularFile, "r");
  const devNull = fs.openSync("/dev/null", "w");

  try {
    // A redirect to a file is the case the guard exists to skip: no terminal, so no width, so no
    // reason to have built a stream to ask.
    expect(descriptorMayBeTerminal(file)).toBe(false);

    // `/dev/null` is a character device without being a terminal, so it passes. That is the guard
    // being wrong in the only direction it is allowed to be wrong: it costs a `columns` read that
    // returns `undefined`, and never hides a width that existed.
    expect(descriptorMayBeTerminal(devNull)).toBe(true);

    // A descriptor that cannot be stat'd cannot be measured either, so failure reads as absence
    // here exactly as it does everywhere else the runtime asks the host.
    fs.closeSync(file);
    expect(descriptorMayBeTerminal(file)).toBe(false);
    expect(descriptorMayBeTerminal(-1)).toBe(false);
    expect(descriptorMayBeTerminal(4096)).toBe(false);
  } finally {
    fs.closeSync(devNull);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("the stdout guard never suppresses a width a real terminal would have reported", async () => {
  // The risk the guard carries is exactly one thing: skipping a `columns` that would have
  // answered. No in-process assertion can rule that out, because a test process has whatever
  // stdout the runner gave it. So this allocates a real pty, sets a window size nothing else in
  // the repo uses, hands it to a child as descriptor 1, and asks the child what it saw.
  const columns = 137;
  const script = `
    const fs = require("node:fs");
    const { BunRuntimeAdapter } = await import(${JSON.stringify(path.resolve("src/platform/platformRuntime.ts"))});
    const { descriptorMayBeTerminal } = await import(${JSON.stringify(path.resolve("src/platform/systemInfo.ts"))});
    // Guarded path first, while this process still has not materialized the stdout shim, because
    // that untouched state is the one a render actually runs in.
    const runtimeColumns = new BunRuntimeAdapter().terminalColumns() ?? null;
    const guard = descriptorMayBeTerminal(1);
    const stdoutColumns = process.stdout?.columns ?? null;
    fs.writeSync(2, JSON.stringify({ guard, stdoutColumns, runtimeColumns }));
  `;

  // Bun cannot open a pty, so Python drives one. The child reports on stderr so that descriptor 1
  // stays whichever shape the case is about.
  const driver = `
import os, pty, sys, json, fcntl, termios, struct, subprocess

script, shape, cols = sys.argv[1], sys.argv[2], int(sys.argv[3])
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, cols, 0, 0))

child = subprocess.Popen(
    ["bun", "-e", script],
    stdin=subprocess.DEVNULL,
    stdout=(slave if shape == "tty" else subprocess.PIPE),
    stderr=subprocess.PIPE,
)
os.close(slave)
_, err = child.communicate()
os.close(master)
sys.stdout.write(err.decode())
`;

  const ask = async (shape: "tty" | "pipe"): Promise<Record<string, unknown>> => {
    const child = Bun.spawn(["python3", "-c", driver, script, shape, String(columns)], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const text = await new Response(child.stdout).text();
    if (text.trim() === "") {
      throw new Error(await new Response(child.stderr).text());
    }
    return JSON.parse(text) as Record<string, unknown>;
  };

  // Descriptor 1 is a terminal that knows its width. The guard has to let it through, and the
  // width the adapter returns has to be that terminal's, not a fallback that happens to look sane.
  expect(await ask("tty")).toEqual({
    guard: true,
    stdoutColumns: columns,
    runtimeColumns: columns,
  });

  // The Claude Code statusline shape. The guard stops here, and `stdoutColumns` confirms there was
  // nothing to stop it from finding: skipping the read cost this render an `undefined`.
  const piped = await ask("pipe");
  expect(piped.guard).toBe(false);
  expect(piped.stdoutColumns).toBeNull();
  // And the adapter has no other source to fall back on: a piped stdout reports no width.
  expect(piped.runtimeColumns).toBeNull();
});

test("compiled Bun argv relaunches the real executable instead of its virtual entrypoint", () => {
  expect(
    normalizeBunArgv(
      ["bun", "/$bunfs/root/agent-statusbar", "statusline", "antigravity"],
      "/usr/local/bin/agent-statusbar",
    ),
  ).toEqual([
    "/usr/local/bin/agent-statusbar",
    "/usr/local/bin/agent-statusbar",
    "statusline",
    "antigravity",
  ]);
  expect(normalizeBunArgv(["bun", "/app/src/main.ts", "statusline"], "/usr/local/bin/bun")).toEqual(
    ["bun", "/app/src/main.ts", "statusline"],
  );
});

test("a script that imports the adapter cannot relaunch itself as this program", async () => {
  // `spawnSelfBackground` relaunches argv, and under `bun <script>` argv names the script. A script
  // that renders - a benchmark, a probe - would be started again with `__refresh` arguments it never
  // reads, render again, and start the next copy of itself: a chain nothing ends. The child below is
  // such a script. Its launcher only records, so a regression reports the command it would have run
  // and starts nothing.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-foreign-entry-"));
  const script = path.join(directory, "probe.ts");
  fs.writeFileSync(
    script,
    `
    import { BunRuntimeAdapter } from ${JSON.stringify(path.resolve("src/platform/platformRuntime.ts"))};
    const spawns: Array<Array<string>> = [];
    class RecordingAdapter extends BunRuntimeAdapter {
      override spawnBackground(cmd: Array<string>): boolean {
        spawns.push(cmd);
        return true;
      }
    }
    const launched = new RecordingAdapter().spawnSelfBackground(["__refresh", "git-status"]);
    process.stdout.write(JSON.stringify({ launched, spawns }));
  `,
  );
  try {
    const child = Bun.spawn(["bun", script], { stdout: "pipe", stderr: "pipe" });
    expect(JSON.parse(await new Response(child.stdout).text())).toEqual({
      launched: false,
      spawns: [],
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("bounded stdin reads the process's own stdin through Bun, not process.stdin", async () => {
  // The payload path is the one that must never touch `process.stdin`, and the only honest way
  // to prove which stdin a process read is to be a process that reads one.
  const script = `
    const { BunRuntimeAdapter } = await import(${JSON.stringify(path.resolve("src/platform/platformRuntime.ts"))});
    const limit = Number(process.env.BOUNDED_STDIN_LIMIT);
    const result = await new BunRuntimeAdapter().readBoundedStdin(undefined, limit, 250);
    process.stdout.write(JSON.stringify(result));
  `;
  const read = async (input: string, maxBytes: number): Promise<unknown> => {
    const child = Bun.spawn(["bun", "-e", script], {
      stdin: new TextEncoder().encode(input),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, BOUNDED_STDIN_LIMIT: String(maxBytes) },
    });
    return JSON.parse(await new Response(child.stdout).text());
  };

  expect(await read("payload from a real pipe", 65_536)).toEqual({
    ok: true,
    input: "payload from a real pipe",
  });
  expect(await read("far too much", 4)).toEqual({ ok: false, reason: "overflow" });
});

test("BunRuntimeAdapter spawnBackground detects immediate spawn failures", () => {
  const adapter = new BunRuntimeAdapter();
  expect(adapter.spawnBackground([])).toBe(false);

  expect(adapter.spawnBackground(["echo", "test"])).toBe(true);
});

test("BunRuntimeAdapter spawnBackground reports a missing executable as a failed spawn", () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(new BunRuntimeAdapter().spawnBackground(["/nonexistent/agent-statusbar-test-bin"])).toBe(
      false,
    );
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[0])).toStartWith(
      "Failed to spawn /nonexistent/agent-statusbar-test-bin: ",
    );
  } finally {
    error.mockRestore();
  }
});

/**
 * Runs `spawnBackground(cmd)` in a `bun -e` child that returns straight after, as a render does,
 * and resolves once that child has exited. `returnedAt` is the child's clock when the call
 * returned, so the wait that follows excludes the child's own startup.
 */
async function spawnBackgroundFromChild(
  cmd: ReadonlyArray<string>,
): Promise<{ started: boolean; returnedAt: number; exitedAt: number }> {
  const script = `
    const { BunRuntimeAdapter } = await import(${JSON.stringify(path.resolve("src/platform/platformRuntime.ts"))});
    const started = new BunRuntimeAdapter().spawnBackground(JSON.parse(process.env.BACKGROUND_CMD));
    process.stdout.write(JSON.stringify({ started, returnedAt: Date.now() }));
  `;
  const child = Bun.spawn(["bun", "-e", script], {
    stdout: "pipe",
    stderr: "ignore",
    env: { ...process.env, BACKGROUND_CMD: JSON.stringify(cmd) },
  });
  const report = await new Response(child.stdout).text();
  await child.exited;
  const exitedAt = Date.now();
  const parsed: { started: boolean; returnedAt: number } = JSON.parse(report);
  return { ...parsed, exitedAt };
}

/** The pid a background shell wrote with `echo $$ > f.tmp && mv f.tmp f`, once it is there. */
async function backgroundPid(pidFile: string): Promise<number | undefined> {
  for (let attempt = 0; attempt < 200 && !fs.existsSync(pidFile); attempt++) {
    await Bun.sleep(10);
  }
  const pid = Number(fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8").trim() : Number.NaN);
  // Never 0 or 1: `process.kill(0)` would signal this test's own process group.
  return Number.isInteger(pid) && pid > 1 ? pid : undefined;
}

function processGroupOf(pid: number): number {
  const ps = Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(pid)], { stdout: "pipe" });
  return Number(ps.stdout.toString().trim());
}

test("a background spawn does not keep the spawning process alive", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-spawn-unref-"));
  const pidFile = path.join(directory, "background.pid");
  try {
    const result = await spawnBackgroundFromChild([
      "sh",
      "-c",
      'echo $$ > "$1.tmp" && mv "$1.tmp" "$1" && exec sleep 1',
      "sh",
      pidFile,
    ]);

    expect(result.started).toBe(true);
    // A child left referenced holds the spawner open for the whole second it sleeps.
    expect(result.exitedAt - result.returnedAt).toBeLessThan(600);
  } finally {
    const pid = await backgroundPid(pidFile);
    if (pid !== undefined) {
      try {
        process.kill(pid);
      } catch {
        // The background child has already exited.
      }
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a background spawn writing to stdout outlives the process that spawned it", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-spawn-stdio-"));
  const marker = path.join(directory, "finished");
  const spawnerExited = path.join(directory, "spawner-exited");
  try {
    // The child holds its `echo` until this test has seen the spawner exit, so the write always
    // lands after the spawner is gone rather than racing its exit. The wait is bounded so a child
    // the spawner waits on cannot deadlock it.
    const result = await spawnBackgroundFromChild([
      "sh",
      "-c",
      'i=0; while [ ! -e "$2" ] && [ $i -lt 250 ]; do i=$((i+1)); sleep 0.02; done; echo out; sleep 1; touch "$1"',
      "sh",
      marker,
      spawnerExited,
    ]);
    fs.writeFileSync(spawnerExited, "");

    expect(result.started).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    // A stdout piped back to the exited spawner kills the child with SIGPIPE at its `echo`.
    for (let attempt = 0; attempt < 300 && !fs.existsSync(marker); attempt++) {
      await Bun.sleep(10);
    }
    expect(fs.existsSync(marker)).toBe(true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "a background spawn runs in its own process group, apart from the spawner's",
  async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-spawn-group-"));
    const groupFile = path.join(directory, "group");
    try {
      expect(
        new BunRuntimeAdapter().spawnBackground([
          "sh",
          "-c",
          'echo $$ $(ps -o pgid= -p $$) > "$1.tmp" && mv "$1.tmp" "$1"',
          "sh",
          groupFile,
        ]),
      ).toBe(true);
      for (let attempt = 0; attempt < 200 && !fs.existsSync(groupFile); attempt++) {
        await Bun.sleep(10);
      }
      const [pid, group] = fs.readFileSync(groupFile, "utf8").trim().split(/\s+/).map(Number);

      // A host that kills the render's process group must not take the refresh with it.
      expect(group).not.toBe(processGroupOf(process.pid));
      expect(group).toBe(pid as number);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-runtime-test-"));
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
const testFile = path.join(tmpDir, "roundtrip.txt");
const subDir = path.join(tmpDir, "subdir");

test("BunRuntimeAdapter repairs an exclusive private file when the umask masks owner bits", () => {
  const runtime = new BunRuntimeAdapter();
  const exclusivePath = path.join(tmpDir, "exclusive-restrictive-umask.txt");
  const previousUmask = process.umask(0o700);
  try {
    runtime.writeFileSync(exclusivePath, "private", { mode: 0o600, flag: "wx" });
    expect((runtime.statSync(exclusivePath)?.mode ?? 0) & 0o777).toBe(0o600);
  } finally {
    process.umask(previousUmask);
    runtime.unlinkSync(exclusivePath);
  }
});

function testAdapter(name: string, runtime: PlatformRuntime) {
  test(`${name} filesystem operations write, read, stat, readdir, unlink`, () => {
    runtime.mkdirSync(tmpDir, { recursive: true });
    runtime.writeFileSync(testFile, "roundtrip");
    expect(runtime.statSync(testFile)).not.toBeNull();
    expect(runtime.readFileSync(testFile)).toBe("roundtrip");

    const stat = runtime.statSync(testFile);
    expect(stat).toBeTruthy();
    expect(stat?.isFile()).toBe(true);

    runtime.mkdirSync(subDir, { recursive: true });
    const entries = runtime.readdirSync(tmpDir);
    expect(entries.includes("roundtrip.txt")).toBe(true);
    expect(entries.includes("subdir")).toBe(true);

    runtime.unlinkSync(testFile);
    expect(runtime.statSync(testFile)).toBeNull();
  });

  /**
   * `rmdirSync` removes an empty directory and refuses a populated one.
   *
   * The sweep empties a container and then removes it, and reports the removal as done. That
   * report is only true if the runtime refuses a directory that still holds something, so the
   * refusal is pinned on the real adapter and mirrored on the mock: a mock that quietly forgot a
   * non-empty directory would let a half-finished sweep pass.
   */
  test(`${name} rmdirSync removes an empty directory and refuses a populated one`, () => {
    const populated = path.join(tmpDir, "rmdir-populated");
    const empty = path.join(tmpDir, "rmdir-empty");
    runtime.mkdirSync(populated, { recursive: true });
    runtime.mkdirSync(empty, { recursive: true });
    runtime.writeFileSync(path.join(populated, "occupant.txt"), "still here");

    expect(() => runtime.rmdirSync(populated)).toThrow();
    expect(runtime.statSync(populated)).not.toBeNull();

    runtime.rmdirSync(empty);
    expect(runtime.statSync(empty)).toBeNull();

    expect(() => runtime.rmdirSync(path.join(tmpDir, "rmdir-absent"))).toThrow();
    // A file, not a directory: the sweep only ever calls this on a container it has emptied, so
    // a runtime that silently accepted a file would hide a container/entry mix-up.
    expect(() => runtime.rmdirSync(path.join(populated, "occupant.txt"))).toThrow();
    expect(runtime.statSync(path.join(populated, "occupant.txt"))).not.toBeNull();

    runtime.unlinkSync(path.join(populated, "occupant.txt"));
    runtime.rmdirSync(populated);
    expect(runtime.statSync(populated)).toBeNull();
  });

  test(`${name} process execution execFileSync`, () => {
    const output = runtime.execFileSync("echo", ["hello"]);
    expect(output).not.toBeNull();
    expect(output?.trim()).toBe("hello");
  });

  test.skipIf(process.platform === "win32")(
    `${name} preserves completed stdout on non-zero exit but discards timed-out prefixes when opted in`,
    () => {
      expect(
        runtime.execFileSync("sh", ["-c", "printf abc; exit 3"], { allowNonZeroExit: true }),
      ).toBe("abc");
      expect(runtime.execFileSync("sh", ["-c", "printf abc; exit 3"])).toBeNull();
      expect(
        runtime.execFileSync("sh", ["-c", "printf abc; sleep 5"], {
          timeoutMs: 200,
          allowNonZeroExit: true,
        }),
      ).toBeNull();
    },
  );

  test(`${name} homedir answers HOME, and the system home when HOME is unset or empty`, () => {
    const previousHome = process.env.HOME;
    const overriddenHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-runtime-home-"));
    const fallbackHome = os.homedir();

    try {
      process.env.HOME = overriddenHome;
      expect(runtime.homedir()).toBe(overriddenHome);
      expect(process.env.HOME).toBe(overriddenHome);

      delete process.env.HOME;
      expect(runtime.homedir()).toBe(fallbackHome);
      expect(Object.hasOwn(process.env, "HOME")).toBe(false);

      process.env.HOME = "";
      expect(runtime.homedir()).toBe(fallbackHome);
      expect(process.env.HOME).toBe("");
    } finally {
      fs.rmSync(overriddenHome, { recursive: true, force: true });
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
    }
  });

  test(`${name} lstatSync answers null for an absent entry and throws for a path it cannot inspect`, () => {
    const file = path.join(tmpDir, "lstat-file.txt");
    const loop = path.join(tmpDir, "lstat-loop");
    runtime.writeFileSync(file, "a file, not a directory");
    fs.symlinkSync("lstat-loop", loop);

    expect(runtime.lstatSync(path.join(tmpDir, "lstat-absent"))).toBeNull();
    expect(lstatFailureCode(runtime, path.join(file, "child"))).toBe("ENOTDIR");
    expect(lstatFailureCode(runtime, path.join(loop, "child"))).toBe("ELOOP");
  });
}

testAdapter("BunRuntimeAdapter", new BunRuntimeAdapter());

/**
 * The mock mirrors the adapter's `rmdirSync`, because every sweep test runs against the mock.
 *
 * If the mock forgot a non-empty directory the store's own suite would call a half-emptied
 * container "removed" and the leak the sweep closes would come back with a green test beside it.
 */
test("MockPlatformRuntime rmdirSync mirrors the adapter: empty goes, populated and absent throw", () => {
  const runtime = new MockPlatformRuntime();
  runtime.mkdirSync("/mock/populated", { recursive: true });
  runtime.mkdirSync("/mock/empty", { recursive: true });
  runtime.writeFileSync("/mock/populated/occupant.txt", "still here");

  expect(() => runtime.rmdirSync("/mock/populated")).toThrow("ENOTEMPTY");
  expect(runtime.statSync("/mock/populated")).not.toBeNull();
  expect(() => runtime.rmdirSync("/mock/absent")).toThrow("ENOENT");
  expect(() => runtime.rmdirSync("/mock/populated/occupant.txt")).toThrow("ENOTDIR");

  runtime.rmdirSync("/mock/empty");
  expect(runtime.statSync("/mock/empty")).toBeNull();

  runtime.unlinkSync("/mock/populated/occupant.txt");
  runtime.rmdirSync("/mock/populated");
  expect(runtime.statSync("/mock/populated")).toBeNull();
});

testWriteFileCapabilities(
  "BunRuntimeAdapter",
  new BunRuntimeAdapter(),
  path.join(tmpDir, "bun-capability.txt"),
);

testAtomicFileCapabilities(
  "BunRuntimeAdapter",
  new BunRuntimeAdapter(),
  path.join(tmpDir, "bun-atomic-capability"),
  (target, linkPath) => fs.symlinkSync(target, linkPath),
);

/** Bytes that are not valid UTF-8, so any text round trip would change them. */
const RAW_BYTES = new Uint8Array([0xff, 0xfe, 0x00, 0x41, 0xc3, 0x28, 0xef, 0xbb, 0xbf]);

function testByteWriteCapabilities(name: string, runtime: PlatformRuntime, directory: string) {
  test(`${name} writeFileBytesSync round-trips raw bytes through readFileRangeBytes`, () => {
    runtime.mkdirSync(directory, { recursive: true });
    const filePath = path.join(directory, "raw.bin");
    runtime.writeFileBytesSync(filePath, RAW_BYTES);

    expect(runtime.statSync(filePath)?.size).toBe(RAW_BYTES.byteLength);
    expect([...runtime.readFileRangeBytes(filePath, 0, RAW_BYTES.byteLength)]).toEqual([
      ...RAW_BYTES,
    ]);
    expect([...runtime.readFileRangeBytes(filePath, 1, 2)]).toEqual([0xfe, 0x00]);
  });

  test(`${name} writeFileBytesSync applies the exact mode, and refuses wx over an existing file`, () => {
    runtime.mkdirSync(directory, { recursive: true });
    const filePath = path.join(directory, "executable.bin");
    runtime.writeFileBytesSync(filePath, RAW_BYTES, { mode: 0o755, flag: "wx" });
    expect((runtime.statSync(filePath)?.mode ?? 0) & 0o777).toBe(0o755);

    expectExclusiveCreateFailure(() =>
      runtime.writeFileBytesSync(filePath, new Uint8Array([1]), { mode: 0o755, flag: "wx" }),
    );
    expect(runtime.statSync(filePath)?.size).toBe(RAW_BYTES.byteLength);

    // A mode the umask would strip is still applied exactly.
    runtime.writeFileBytesSync(filePath, RAW_BYTES, { mode: 0o777 });
    expect((runtime.statSync(filePath)?.mode ?? 0) & 0o777).toBe(0o777);
  });
}

testByteWriteCapabilities("MockPlatformRuntime", new MockPlatformRuntime(), "/virtual/bytes");
testByteWriteCapabilities("BunRuntimeAdapter", new BunRuntimeAdapter(), path.join(tmpDir, "bytes"));

/** `{}` behind a UTF-8 BOM, as an editor that writes one saves an empty settings file. */
const BOM_EMPTY_OBJECT = new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]);

/**
 * Text reads and writes drop a leading BOM, on the adapter and the mock alike, so every test run
 * against the mock sees a BOM-prefixed file as production does. `seed` lays the raw bytes down and
 * `bytesOf` reads them back, both beneath the runtime under test.
 */
function testBomCapabilities(
  name: string,
  runtime: PlatformRuntime,
  directory: () => string,
  seed: (filePath: string, bytes: Uint8Array) => void,
  bytesOf: (filePath: string) => Array<number>,
) {
  test(`${name} readFileSync drops a leading BOM and writeFileSync never writes one`, () => {
    const read = path.join(directory(), "bom-read.json");
    seed(read, BOM_EMPTY_OBJECT);
    expect(runtime.readFileSync(read)).toBe("{}");

    const written = path.join(directory(), "bom-written.json");
    runtime.writeFileSync(written, "﻿{}");
    expect(bytesOf(written)).toEqual([0x7b, 0x7d]);
    // Only a BOM that comes first is dropped: one further in is the file's own content.
    runtime.writeFileSync(written, "{}﻿");
    expect(runtime.readFileSync(written)).toBe("{}﻿");
  });
}

const bomMock = new MockPlatformRuntime();
testBomCapabilities(
  "MockPlatformRuntime",
  bomMock,
  () => "/virtual/bom",
  (filePath, bytes) => bomMock.writeFileBytesSync(filePath, bytes),
  (filePath) => [...bomMock.readFileRangeBytes(filePath, 0, bomMock.statSync(filePath)!.size)],
);
let bomDirectory = "";
beforeAll(() => {
  bomDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-runtime-bom-"));
});
afterAll(() => fs.rmSync(bomDirectory, { recursive: true, force: true }));
testBomCapabilities(
  "BunRuntimeAdapter",
  new BunRuntimeAdapter(),
  () => bomDirectory,
  (filePath, bytes) => fs.writeFileSync(filePath, bytes),
  (filePath) => [...fs.readFileSync(filePath)],
);

test("MockPlatformRuntime keeps text writes as they were beside byte writes", () => {
  const mock = new MockPlatformRuntime();
  mock.writeFileSync("/virtual/text.txt", "é");
  expect(mock.statSync("/virtual/text.txt")?.size).toBe(2);
  expect([...mock.readFileRangeBytes("/virtual/text.txt", 0, 2)]).toEqual([0xc3, 0xa9]);

  // A text write over a byte file replaces the bytes.
  mock.writeFileBytesSync("/virtual/text.txt", RAW_BYTES);
  mock.writeFileSync("/virtual/text.txt", "plain");
  expect(mock.readFileSync("/virtual/text.txt")).toBe("plain");
  expect(mock.statSync("/virtual/text.txt")?.size).toBe(5);

  // The mock keeps its own copy, so a caller mutating its buffer afterwards changes nothing.
  const buffer = new Uint8Array([1, 2, 3]);
  mock.writeFileBytesSync("/virtual/copy.bin", buffer);
  buffer[0] = 9;
  expect([...mock.readFileRangeBytes("/virtual/copy.bin", 0, 3)]).toEqual([1, 2, 3]);
});

test("BunRuntimeAdapter.compiledExecutablePath is null under bun test, which runs the source", () => {
  expect(Bun.argv[1]?.startsWith("/$bunfs/")).toBe(false);
  expect(new BunRuntimeAdapter().compiledExecutablePath()).toBeNull();
});

test("withRuntime forwards every method and applies the overrides it is given", () => {
  const base = new MockPlatformRuntime({ env: { EXAMPLE: "base" }, cwd: "/base/cwd" });
  base.writeFileSync("/virtual/overlay.txt", "from base");
  const overlay = withRuntime(base, {
    now: () => new Date("2026-08-10T12:00:00.000Z"),
    writeFileSync: () => {},
  });

  expect(Object.keys(overlay).sort()).toEqual([...RUNTIME_METHODS].sort());
  expect(overlay.readFileSync("/virtual/overlay.txt")).toBe("from base");
  expect(overlay.cwd()).toBe("/base/cwd");
  expect(overlay.env("EXAMPLE")).toBe("base");
  expect(overlay.now().toISOString()).toBe("2026-08-10T12:00:00.000Z");

  overlay.writeFileSync("/virtual/blocked.txt", "nope");
  expect(base.statSync("/virtual/blocked.txt")).toBeNull();
});

test("withRuntime binds late, so patching the base after construction still takes effect", () => {
  const base = new MockPlatformRuntime({ cwd: "/before" });
  const overlay = withRuntime(base, { now: () => new Date(0) });
  expect(overlay.cwd()).toBe("/before");

  let spawned: ReadonlyArray<string> | undefined;
  base.spawnSelfBackground = (args) => {
    spawned = args;
    return false;
  };
  base.setCwd("/after");

  expect(overlay.cwd()).toBe("/after");
  expect(overlay.spawnSelfBackground(["__refresh"])).toBe(false);
  expect(spawned).toEqual(["__refresh"]);
  // An override still wins over the patched base.
  base.setNow(new Date(5000));
  expect(overlay.now().getTime()).toBe(0);
});

test("withRuntime overrides keep their own `this`, so an object of overrides can hold state", () => {
  const base = new MockPlatformRuntime();
  const recorder = {
    calls: [] as Array<string>,
    readFileSync(filePath: string): string {
      this.calls.push(filePath);
      return "recorded";
    },
  };
  const overlay = withRuntime(base, recorder);

  expect(overlay.readFileSync("/virtual/a.txt")).toBe("recorded");
  expect(recorder.calls).toEqual(["/virtual/a.txt"]);
});

test("xdgBaseDirectory returns an absolute XDG value and ignores an unset, empty or relative one", () => {
  const runtime = new MockPlatformRuntime();
  const read = (value: string | undefined) => {
    runtime.setEnv("XDG_CACHE_HOME", value);
    runtime.setEnv("XDG_CONFIG_HOME", value);
    return [
      xdgBaseDirectory(runtime, "XDG_CACHE_HOME"),
      xdgBaseDirectory(runtime, "XDG_CONFIG_HOME"),
    ];
  };

  expect(read("/xdg")).toEqual(["/xdg", "/xdg"]);
  expect(read("rel")).toEqual([undefined, undefined]);
  expect(read("./rel")).toEqual([undefined, undefined]);
  expect(read("")).toEqual([undefined, undefined]);
  expect(read(undefined)).toEqual([undefined, undefined]);
  // Not trimmed: leading whitespace makes the value relative, so it is ignored.
  expect(read(" /xdg")).toEqual([undefined, undefined]);
});
