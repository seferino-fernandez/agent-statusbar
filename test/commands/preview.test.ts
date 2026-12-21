import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { strip } from "../../src/text/ansi";
import { getAuthInfo } from "../../src/providers/auth";
import { createDefaultDispatcher } from "../../src/commands";
import { createPreviewRuntime, previewRequest } from "../../src/commands/preview";
import {
  PREVIEW_CLAUDE_ACCOUNT_JSON,
  PREVIEW_CLAUDE_ACCOUNT_PATH,
  PREVIEW_CLAUDE_CONFIG_DIR,
  PREVIEW_CLAUDE_TRANSCRIPT_BYTES,
  PREVIEW_CLAUDE_TRANSCRIPT_PATH,
} from "../../src/commands/preview/claudeFixture";
import { resolveBranch } from "../../src/workspace/gitInfo";
import type { GitPayloadCandidate } from "../../src/workspace/gitInfo";
import { normalizeSharedSnapshot } from "../../src/providers/wireNormalization";
import { createReadingStore } from "../../src/readings/store";
import { commandReading, resolveInvocation } from "../../src/widgets/commandRunner";
import { publishGitStatus, seedFencedReading } from "../helpers/readings";
import { BunRuntimeAdapter, withRuntime } from "../../src/platform/platformRuntime";
import type {
  ExecFileSyncOptions,
  PlatformRuntime,
  WriteFileSyncOptions,
} from "../../src/platform/platformRuntime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { toToml } from "../helpers/config";
import { testdata } from "../helpers/fixtures";

/**
 * The exact bytes the shared default renders for widths 60, 80 and 120 through
 * `MockPlatformRuntime`. Preview output is the project's presentation contract, including the
 * presence of both providers and Antigravity's two normalized usage windows. Regenerate with
 * `env -u NO_COLOR -u COLORTERM bun src/main.ts preview > testdata/preview/default-render.txt`.
 */
const PREVIEW_RENDER_FROM_MAIN = fs.readFileSync(testdata("preview", "default-render.txt"), "utf8");

const render = async (zone: string): Promise<string> => {
  process.env.TZ = zone;
  const runtime = new MockPlatformRuntime({
    env: {
      AGENT_STATUSBAR_CONFIG: "/mock/preview-config.toml",
      AGENT_STATUSBAR_PRESETS_DIR: "/mock/presets",
    },
  });
  runtime.writeFileSync("/mock/preview-config.toml", toToml({ layout: { preset: "clock-zone" } }));
  runtime.writeFileSync(
    "/mock/presets/clock-zone.toml",
    toToml({
      layout: {
        lines: [[{ type: "usage", style: "text", reset: "clock" }, { type: "time" }]],
      },
    }),
  );

  let output = "";
  const code = await createDefaultDispatcher().dispatch(
    ["preview", "--agent=antigravity", "--width=120"],
    {
      stdout: (chunk) => {
        output += chunk;
      },
      stderr: () => {},
      runtime,
    },
  );
  expect(code).toBe(0);
  return output;
};

const run = async (width: string) => {
  let stdout = "";
  let stderr = "";
  const code = await createDefaultDispatcher().dispatch(["preview", `--width=${width}`], {
    stdout: (chunk) => (stdout += chunk),
    stderr: (chunk) => (stderr += chunk),
    runtime: new MockPlatformRuntime(),
  });
  return { code, stdout, stderr };
};

const renderDefault = async (): Promise<string> => {
  let output = "";
  const code = await createDefaultDispatcher().dispatch(
    ["preview", "--agent=claude", "--width=120"],
    {
      stdout: (chunk) => {
        output += chunk;
      },
      stderr: () => {},
      runtime: new MockPlatformRuntime(),
    },
  );
  expect(code).toBe(0);
  return output;
};

const renderArgs = async (args: Array<string>): Promise<string> => {
  let output = "";
  await createDefaultDispatcher().dispatch(args, {
    stdout: (chunk) => {
      output += chunk;
    },
    stderr: () => {},
    runtime: new MockPlatformRuntime(),
  });
  return output;
};

const renderMachine = async (machine: {
  hostname: string;
  loadAverage: Array<number>;
  mcpSettings: string | null;
  branch: string;
}): Promise<string> => {
  const base = new MockPlatformRuntime({
    env: {
      AGENT_STATUSBAR_CONFIG: "/mock/config.toml",
      AGENT_STATUSBAR_GIT_BRANCH: machine.branch,
    },
  });
  base.writeFileSync(
    "/mock/config.toml",
    toToml({ layout: { lines: [["host_info", "system_load", "counters", "git"]] } }),
  );
  if (machine.mcpSettings !== null) {
    base.writeFileSync("/mock/home/.gemini/antigravity-cli/settings.json", machine.mcpSettings);
  }
  base.hostname = () => machine.hostname;
  base.loadAverage = () => machine.loadAverage;

  let output = "";
  const code = await createDefaultDispatcher().dispatch(
    ["preview", "--agent=both", "--width=160"],
    {
      stdout: (chunk) => {
        output += chunk;
      },
      stderr: () => {},
      runtime: base,
    },
  );
  expect(code).toBe(0);
  return output;
};

const runWithEnv = async (args: Array<string>, env: Record<string, string>): Promise<string> => {
  let output = "";
  const code = await createDefaultDispatcher().dispatch(args, {
    stdout: (chunk) => (output += chunk),
    stderr: () => {},
    runtime: new MockPlatformRuntime({ env }),
  });
  expect(code).toBe(0);
  return output;
};

describe("PreviewCommand and Config CLI enhancements", () => {
  test("does not resolve a live git branch from either complete preview payload", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-preview-git-"));
    const repository = path.join(root, "agent-statusbar");
    fs.mkdirSync(path.join(repository, ".git"), { recursive: true });
    fs.writeFileSync(
      path.join(repository, ".git", "HEAD"),
      "ref: refs/heads/client-acme-private-merger\n",
    );

    const originalCwd = process.cwd();
    try {
      const runtime = new BunRuntimeAdapter();
      for (const workingDirectory of [repository, root]) {
        process.chdir(workingDirectory);
        for (const agent of ["claude", "antigravity"] as const) {
          const payload: GitPayloadCandidate = normalizeSharedSnapshot(
            JSON.parse(previewRequest(agent, 120).input),
          );
          const oldPayload: GitPayloadCandidate = {
            ...payload,
            cwd: "/Users/dev/open-source/agent-statusbar",
            workspace: {
              ...payload.workspace,
              currentDir: "agent-statusbar",
              projectDir: "agent-statusbar",
            },
          };

          // The relative `agent-statusbar` candidates resolve against the runtime's cwd. From `root`
          // they name the repository, so its branch is real evidence. From inside the repository
          // they name `agent-statusbar/agent-statusbar`, which does not exist, and the absolute cwd is an
          // unrelated directory: a basename match against the process directory would hand that
          // payload the repository's branch anyway.
          expect(resolveBranch(oldPayload, runtime)).toBe(
            workingDirectory === root ? "client-acme-private-merger" : "",
          );
          expect(resolveBranch(payload, runtime)).toBe("");
        }
      }
    } finally {
      process.chdir(originalCwd);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("renders both providers byte-exactly by default at widths 60, 80 and 120", async () => {
    let output = "";
    const code = await createDefaultDispatcher().dispatch(["preview"], {
      stdout: (chunk) => {
        output += chunk;
      },
      stderr: () => {},
      runtime: new MockPlatformRuntime(),
    });

    expect(code).toBe(0);
    expect(output).toBe(PREVIEW_RENDER_FROM_MAIN);
  });

  test("renders usage clock and time widgets in UTC regardless of the host process zone", async () => {
    const originalZone = process.env.TZ;

    try {
      const utc = await render("UTC");
      const tokyo = await render("Asia/Tokyo");

      expect(tokyo).toBe(utc);
      expect(utc).toContain("resets 14:00");
      expect(utc).toContain("12:00");
    } finally {
      if (originalZone === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = originalZone;
      }
    }
  });

  test("renders usage clock and time widgets in UTC from a process started in another zone", () => {
    // The test above changes the zone inside a process the preload already started in UTC, so it
    // cannot tell a pinned zone from the one the process began with. This process begins in Tokyo.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-preview-zone-"));
    const configPath = path.join(directory, "config.toml");
    const presetsDir = path.join(directory, "presets");
    fs.mkdirSync(presetsDir);
    fs.writeFileSync(configPath, toToml({ layout: { preset: "clock-zone" } }));
    fs.writeFileSync(
      path.join(presetsDir, "clock-zone.toml"),
      toToml({
        layout: {
          lines: [[{ type: "usage", style: "text", reset: "clock" }, { type: "time" }]],
        },
      }),
    );

    try {
      const child = spawnSync(
        process.execPath,
        [
          path.join(import.meta.dir, "..", "..", "src", "main.ts"),
          "preview",
          "--agent=antigravity",
          "--width=120",
        ],
        {
          cwd: directory,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            HOME: directory,
            TZ: "Asia/Tokyo",
            NO_COLOR: "1",
            AGENT_STATUSBAR_CONFIG: configPath,
            AGENT_STATUSBAR_PRESETS_DIR: presetsDir,
          },
        },
      );

      expect({ status: child.status, stderr: child.stderr }).toEqual({ status: 0, stderr: "" });
      expect(child.stdout).toContain("resets 14:00");
      // The `time` widget ends the row.
      expect(child.stdout).toContain("│ 12:00\n");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("hides the one store root, relocated or default", () => {
    const base = new MockPlatformRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/mock/live-cache" },
    });
    // Both roots: the one the override names, and the default the override is withheld in favour
    // of. A preview that read either would print a real repository's dirtiness or a real email.
    // The cache root keeps every reading under one hidden boundary.
    const hiddenDirectories = ["/mock/live-cache", "/mock/home/.cache/agent-statusbar"];
    const hiddenFiles = [
      ...hiddenDirectories.map((directory) => path.join(directory, "entry.json")),
      ...hiddenDirectories.map((directory) => path.join(directory, "quota", "entry.json")),
    ];
    for (const filePath of hiddenFiles) {
      base.writeFileSync(filePath, '{"secret":true}');
    }
    base.writeFileSync("/mock/authored.toml", '[theme]\nname = "nord"\n');

    const preview = createPreviewRuntime(base);

    for (const filePath of hiddenFiles) {
      expect(preview.statSync(filePath)).toBeNull();
      expect(() => preview.readFileSync(filePath)).toThrow("preview cache is hidden");
      expect(preview.readFileRangeBytes(filePath, 0, 4)).toEqual(new Uint8Array());
      // The overlay forwards what it is not given, so link inspection is gated as well: a
      // forwarded lstat would report a hidden entry's size, mtime and mode.
      expect(preview.lstatSync(filePath)).toBeNull();
      expect(base.lstatSync(filePath)).not.toBeNull();
    }
    for (const directory of hiddenDirectories) {
      expect(preview.readdirSync(directory)).toEqual([]);
      expect(base.readdirSync(directory).sort()).toEqual(["entry.json", "quota"]);
    }
    // Authored presentation is still read live, which is the whole point of preview.
    expect(preview.readFileSync("/mock/authored.toml")).toBe('[theme]\nname = "nord"\n');
    expect(preview.statSync("/mock/authored.toml")).not.toBeNull();
  });

  test("hides the relocated store root under every spelling of the override, relative ones included", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-preview-hidden-"));
    try {
      const store = seedLiveStore(directory);
      // `x` exists so the kernel, like `path.resolve`, can walk `x/..` back to the directory.
      fs.mkdirSync(path.join(directory, "x"));
      const spellings = [
        `${store}/`,
        `${store}/.`,
        `${directory}/x/../live-cache`,
        // Relative to the runtime's working directory, not to wherever the test process runs.
        "live-cache",
        "rel/../live-cache",
      ];
      for (const override of spellings) {
        const base = storeRuntime(directory, override);
        const preview = createPreviewRuntime(base);

        expectStoreHidden(preview, base, store, store);
        // Authored presentation beside the store is still read live.
        expect(preview.readFileSync(path.join(directory, "authored.toml"))).toBe(AUTHORED_THEME);
        expect(preview.statSync(path.join(directory, "authored.toml"))).not.toBeNull();
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("hides a path under the store root however the path itself is spelled", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-preview-hidden-"));
    try {
      const store = seedLiveStore(directory);
      fs.mkdirSync(path.join(directory, "x"));
      const base = storeRuntime(directory, store);
      const preview = createPreviewRuntime(base);

      // Neither spelling begins with the root as written, so only a resolved comparison hides it.
      expectStoreHidden(preview, base, store, `${directory}/x/../live-cache`);
      expect(preview.readFileSync(`${directory}/x/../authored.toml`)).toBe(AUTHORED_THEME);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("reads the working directory live when no override is set", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-preview-hidden-"));
    try {
      seedLiveStore(directory);
      // An unset override names no root: it does not stand for the directory it would resolve in.
      const preview = createPreviewRuntime(storeRuntime(directory, undefined));

      expect(preview.readFileSync(path.join(directory, "authored.toml"))).toBe(AUTHORED_THEME);
      expect(preview.readdirSync(directory).sort()).toEqual(["authored.toml", "live-cache"]);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("cannot write, spawn, execute or fetch, and renders against one fixed clock", async () => {
    // The base names a relocated store, so the overlay has an override to withhold: every reading
    // preview opens must resolve the default root, which is hidden, not the root the user set.
    const base = new MockPlatformRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/mock/live-cache" },
    });
    const preview = createPreviewRuntime(base);

    preview.writeFileSync("/mock/written.txt", "nope");
    preview.writeFileBytesSync("/mock/written.bin", new Uint8Array([1]));
    preview.mkdirSync("/mock/made", { recursive: true });
    preview.unlinkSync("/mock/authored.toml");
    // The overlay forwards what it is not given, so the sweep's directory removal is gated too:
    // a preview render must not be able to delete a cache directory it is forbidden to read.
    base.mkdirSync("/mock/kept", { recursive: true });
    preview.rmdirSync("/mock/kept");
    preview.renameSync("/mock/a", "/mock/b");

    expect(base.statSync("/mock/written.txt")).toBeNull();
    expect(base.statSync("/mock/written.bin")).toBeNull();
    expect(base.statSync("/mock/made")).toBeNull();
    expect(base.statSync("/mock/kept")).not.toBeNull();
    expect(preview.spawnSelfBackground(["__refresh"])).toBe(false);
    expect(preview.execFileSync("echo", ["hi"])).toBeNull();
    expect(preview.now().toISOString()).toBe("2026-08-10T12:00:00.000Z");
    expect(base.env("AGENT_STATUSBAR_CACHE_DIR")).toBe("/mock/live-cache");
    expect(preview.env("AGENT_STATUSBAR_CACHE_DIR")).toBeUndefined();
  });

  test("uses live custom config, preset, and theme reads through a stable inert lifecycle", async () => {
    const runtime = new PreviewTrackingRuntime();
    const configPath = "/mock/preview-config.toml";
    const presetsDir = "/mock/presets";
    const themesDir = "/mock/themes";
    const presetPath = path.join(presetsDir, "preview-custom.toml");
    const themePath = path.join(themesDir, "preview-custom-theme.toml");
    // Outranking every widget beside it, so width pressure drops them first, never the command.
    const command = { type: "command", command: "printf LEAK", priority: 1000 };
    const invocation = resolveInvocation(command);
    if ("error" in invocation) {
      throw new Error(invocation.error);
    }
    runtime.writeFileSync(configPath, toToml({ layout: { preset: "preview-custom" } }));
    runtime.writeFileSync(
      presetPath,
      toToml({
        theme: { name: "preview-custom-theme" },
        layout: { lines: [["model", "usage", { type: "git", stats: "both" }, command]] },
      }),
    );
    runtime.writeFileSync(themePath, 'accent = "#ff8800"\n');
    // Both live readings are keyed to the directory preview actually renders in, the payloads'
    // `workspace.current_dir`, so each is exactly the entry a render would read were the store
    // visible to it, and every `LEAK` and `!1` assertion below is one it could fail.
    //
    // They are seeded on preview's own clock: the mock's default is today's wall time, and a
    // reading stamped that far ahead of the render reading it is a miss, so it could not leak.
    const previewRepo = "/agent-statusbar-preview/agent-statusbar";
    runtime.setNow(new Date("2026-08-10T12:00:00.000Z"));
    await seedFencedReading(
      runtime,
      createReadingStore(runtime, runtime.now()),
      commandReading(),
      { shell: invocation.shell, cwd: previewRepo, intervalMs: 10_000 },
      "LEAK\nPRIVATE PREVIEW CACHE IDENTITY\n1% left\n",
    );
    // The mock records only the directories it is asked to create, and a candidate that is not a
    // directory is never searched for a repository.
    runtime.mkdirSync(previewRepo, { recursive: true });
    runtime.mkdirSync(path.join(previewRepo, ".git", "refs", "heads"), { recursive: true });
    runtime.writeFileSync(path.join(previewRepo, ".git", "HEAD"), "ref: refs/heads/main\n");
    runtime.writeFileSync(path.join(previewRepo, ".git", "refs", "heads", "main"), "abc\n");
    runtime.setExecResponse(
      `git -C ${previewRepo} -c core.quotePath=false --no-optional-locks status --porcelain=v2 --branch`,
      "# branch.oid abc\n# branch.head main\n1 .M N... 100644 100644 100644 abc abc file\n",
    );
    expect((await publishGitStatus(previewRepo, runtime))?.isDirty).toBe(true);
    runtime.resetEffects();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", configPath);
    runtime.setEnv("AGENT_STATUSBAR_PRESETS_DIR", presetsDir);
    runtime.setEnv("AGENT_STATUSBAR_THEMES_DIR", themesDir);

    try {
      const render = async (args: Array<string>): Promise<{ code: number; output: string }> => {
        let output = "";
        const code = await createDefaultDispatcher().dispatch(args, {
          runtime,
          stdout: (chunk) => {
            output += chunk;
          },
          stderr: () => {},
        });
        return { code, output };
      };
      const first = await render(["preview", "--width=80"]);
      const second = await render(["preview", "--width=80"]);

      expect(first.code).toBe(0);
      expect(second.code).toBe(0);
      expect(second.output).toBe(first.output);
      expect(first.output).toContain("Antigravity (80 columns)");
      expect(first.output).toContain("\x1b[38;2;255;136;0m");
      expect(first.output).not.toContain("LEAK");
      expect(first.output).not.toContain("PRIVATE PREVIEW CACHE IDENTITY");
      expect(first.output).not.toContain("1% left");
      expect(first.output).not.toContain("!1");
      expect(runtime.configReads).toBeGreaterThanOrEqual(2);
      expect(runtime.presetReads).toBeGreaterThanOrEqual(2);
      expect(runtime.themeReads).toBeGreaterThanOrEqual(2);

      // The Claude row is held to the same contract, and it has to be held separately: it takes a
      // different provider branch, and it is the only row that reaches the transcript scanner,
      // which opens a reading of its own under the store root this runtime counts reads against.
      const claude = await render(["preview", "--agent=claude", "--width=80"]);
      const claudeAgain = await render(["preview", "--agent=claude", "--width=80"]);

      expect(claude.code).toBe(0);
      expect(claudeAgain.output).toBe(claude.output);
      expect(claude.output).toContain("Claude Code (80 columns)");
      expect(claude.output).toContain("\x1b[38;2;255;136;0m");
      expect(claude.output).not.toContain("LEAK");
      expect(claude.output).not.toContain("PRIVATE PREVIEW CACHE IDENTITY");
      expect(claude.output).not.toContain("1% left");
      expect(claude.output).not.toContain("!1");

      // And once more with the custom preset out of the way, so the shared default
      // layout places the session widgets and the render genuinely reaches the scanner.
      runtime.setEnv("AGENT_STATUSBAR_CONFIG", undefined);
      const sharedDefault = await render(["preview", "--agent=claude", "--width=120"]);
      expect(sharedDefault.output).toContain("Serve it through the overlay");
      expect(sharedDefault.output).not.toContain("LEAK");
      expect(sharedDefault.output).not.toContain("PRIVATE PREVIEW CACHE IDENTITY");
      expect(sharedDefault.output).not.toContain("1% left");
      expect(sharedDefault.output).not.toContain("!1");

      // Counted across every render above, Antigravity's and Claude's alike.
      expect(runtime.writeCalls).toBe(0);
      expect(runtime.spawnCalls).toBe(0);
      expect(runtime.execCalls).toBe(0);
      expect(runtime.cacheReads).toBe(0);
    } finally {
      runtime.setEnv("AGENT_STATUSBAR_CONFIG", undefined);
      runtime.setEnv("AGENT_STATUSBAR_PRESETS_DIR", undefined);
      runtime.setEnv("AGENT_STATUSBAR_THEMES_DIR", undefined);
    }
  });

  test("renders a Claude row whose session widgets come from the synthetic transcript", async () => {
    // Width 120, because the default's 80-column layout includes session-backed activity and
    // narrower rows can priority-compress those entries. Every string asserted below is
    // produced by a widget reading `readings.activity` or `readings.session`, and every one is
    // empty when the scanner has no transcript to read (`scanClaudeTranscript` returns empty
    // activity and session parts unless `statSync` reports a file).

    const output = await renderDefault();

    expect(output).toContain("Claude Code (120 columns)");
    // execution_mode: the transcript's permission-mode record, likewise absent from the payload.
    expect(output).toContain("[Accept-Edits]");
    // tools: one running Bash with its command as target, one errored Grep, and the completed
    // tools rolled into counts.
    expect(output).toContain("Bash");
    expect(output).toContain("just verify");
    expect(output).toContain("Grep");
    expect(output).toContain("Read");
    expect(output).toContain("×2");
    // agents: one still running against the pinned clock, one finished with a resolved model.
    expect(output).toContain("code-reviewer");
    expect(output).toContain("Explore");
    expect(output).toContain("Haiku 4.5");
    expect(output).toContain("Trace the collector");
    // todos: the in-progress entry and the completed tally.
    expect(output).toContain("Serve it through the overlay");
    expect(output).toContain("(2/4)");
    // The fixture's timestamps are offsets from the pinned clock, so elapsed times are fixed too.
    expect(await renderDefault()).toBe(output);
  });

  test("defaults to both providers while each explicit --agent selection stays narrow", async () => {
    const both = await renderArgs(["preview", "--agent=both", "--width=80"]);
    expect(both).toContain("Antigravity (80 columns)");
    expect(both).toContain("Claude Code (80 columns)");
    expect(both.indexOf("Antigravity (80 columns)")).toBeLessThan(
      both.indexOf("Claude Code (80 columns)"),
    );

    const antigravityOnly = await renderArgs(["preview", "--agent=antigravity", "--width=80"]);
    expect(antigravityOnly).not.toContain("Claude Code");
    const claudeOnly = await renderArgs(["preview", "--agent=claude", "--width=80"]);
    expect(claudeOnly).not.toContain("Antigravity");
    expect(await renderArgs(["preview", "--width=80"])).toBe(both);
  });

  test("rejects an unknown --agent value without rendering", async () => {
    let output = "";
    let error = "";
    const code = await createDefaultDispatcher().dispatch(["preview", "--agent=bogus"], {
      stdout: (chunk) => {
        output += chunk;
      },
      stderr: (chunk) => {
        error += chunk;
      },
      runtime: new MockPlatformRuntime(),
    });

    expect(code).toBe(1);
    expect(error).toContain("bogus");
    expect(error).toContain("claude");
    expect(error).toContain("antigravity");
    expect(error).toContain("both");
    expect(output).toBe("");
  });

  test("restores process.env.TZ after rendering", async () => {
    const previousTz = process.env.TZ;
    process.env.TZ = "America/Denver";
    try {
      await renderArgs(["preview", "--agent=claude", "--width=80"]);
      expect(process.env.TZ).toBe("America/Denver");
    } finally {
      if (previousTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = previousTz;
      }
    }
  });

  // A render never throws (the registry answers its fallback instead), so the failure that can
  // interrupt a preview is its writer: here stdout takes the heading and fails on the next write,
  // which follows the first render.
  test("restores process.env.TZ when stdout throws partway through a preview", async () => {
    const previousTz = process.env.TZ;
    process.env.TZ = "America/Denver";
    try {
      let written = 0;
      let error = "";
      const code = await createDefaultDispatcher().dispatch(
        ["preview", "--agent=claude", "--width=80"],
        {
          stdout: () => {
            written += 1;
            if (written > 1) {
              throw new Error("stdout closed");
            }
          },
          stderr: (chunk) => {
            error += chunk;
          },
          runtime: new MockPlatformRuntime(),
        },
      );

      expect({ code, error }).toEqual({ code: 1, error: "error: stdout closed\n" });
      expect(process.env.TZ).toBe("America/Denver");
    } finally {
      if (previousTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = previousTz;
      }
    }
  });

  test("rejects a --width value that is not a positive integer without rendering", async () => {
    const tooLongToBeExact = ["9".repeat(400), "9007199254740993"];
    // Spellings `Number` would read as a width: exponent, hex, and trailing whitespace.
    const numberSpellings = ["1e2", "0x50", "80 "];
    for (const width of [
      "-5",
      "0",
      "abc",
      "",
      "80px",
      "8.5",
      "+80",
      " 80",
      ...numberSpellings,
      ...tooLongToBeExact,
    ]) {
      expect({ width, ...(await run(width)) }).toEqual({
        width,
        code: 1,
        stdout: "",
        stderr: `Invalid --width value '${width}'. Expected a positive integer of at least 1.\n`,
      });
    }

    const one = await run("1");
    expect(one.code).toBe(0);
    expect(one.stderr).toBe("");
    expect(one.stdout).toContain("--- Antigravity (1 columns) ---");
    expect(one.stdout).not.toContain("(60 columns)");
  });

  test("names a refused --width value's control code points as visible escapes", async () => {
    let stdout = "";
    let stderr = "";
    const code = await createDefaultDispatcher().dispatch(
      ["preview", "--width=9\x1b]0;PWNED\x07"],
      {
        stdout: (chunk) => (stdout += chunk),
        stderr: (chunk) => (stderr += chunk),
        runtime: new MockPlatformRuntime(),
      },
    );

    expect({ code, stdout, stderr }).toEqual({
      code: 1,
      stdout: "",
      stderr:
        "Invalid --width value '9\\u001b]0;PWNED\\u0007'. Expected a positive integer of at least 1.\n",
    });
  });

  test("rejects a misspelt flag without rendering", async () => {
    let stdout = "";
    let stderr = "";
    const code = await createDefaultDispatcher().dispatch(["preview", "--wdith=40"], {
      stdout: (chunk) => (stdout += chunk),
      stderr: (chunk) => (stderr += chunk),
      runtime: new MockPlatformRuntime(),
    });

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      "error: unknown preview argument '--wdith=40'\n" +
        "usage: agent-statusbar preview [--agent=claude|antigravity|both] [--width=<columns>]\n",
    );
  });

  test("serves exactly one synthetic transcript path, and denial still wins over it", () => {
    const base = new MockPlatformRuntime();
    const preview = createPreviewRuntime(base);

    // The scanner's two entry points see a file; nothing else does.
    const stat = preview.statSync(PREVIEW_CLAUDE_TRANSCRIPT_PATH);
    expect(stat?.isFile()).toBe(true);
    expect(stat?.isDirectory()).toBe(false);
    expect(stat?.size).toBe(PREVIEW_CLAUDE_TRANSCRIPT_BYTES.byteLength);
    expect(preview.readFileRangeBytes(PREVIEW_CLAUDE_TRANSCRIPT_PATH, 0, 9)).toEqual(
      PREVIEW_CLAUDE_TRANSCRIPT_BYTES.slice(0, 9),
    );
    // A read past the end is clipped, exactly as a real range read on that file would be.
    expect(
      preview.readFileRangeBytes(
        PREVIEW_CLAUDE_TRANSCRIPT_PATH,
        PREVIEW_CLAUDE_TRANSCRIPT_BYTES.byteLength - 2,
        4096,
      ).byteLength,
    ).toBe(2);
    // Only the two methods the scanner calls serve the fixture. `statSync` is also the existence
    // door, so an existence check sees it; every other read door answers as if nothing were there.
    expect(() => preview.readFileSync(PREVIEW_CLAUDE_TRANSCRIPT_PATH)).toThrow("ENOENT");
    expect(preview.lstatSync(PREVIEW_CLAUDE_TRANSCRIPT_PATH)).toBeNull();
    expect(preview.realpathSync(PREVIEW_CLAUDE_TRANSCRIPT_PATH)).toBeNull();
    expect(preview.readdirSync(PREVIEW_CLAUDE_TRANSCRIPT_PATH)).toEqual([]);
    expect(preview.readdirSync(path.dirname(PREVIEW_CLAUDE_TRANSCRIPT_PATH))).toEqual([]);
    expect(preview.realpathSync(path.dirname(PREVIEW_CLAUDE_TRANSCRIPT_PATH))).toBeNull();

    // Exact equality, not a prefix: no sibling and no parent routes through the synthetic branch.
    const neighbours = [
      `${PREVIEW_CLAUDE_TRANSCRIPT_PATH}.bak`,
      `${PREVIEW_CLAUDE_TRANSCRIPT_PATH}/nested.jsonl`,
      path.dirname(PREVIEW_CLAUDE_TRANSCRIPT_PATH),
      PREVIEW_CLAUDE_TRANSCRIPT_PATH.slice(0, -1),
    ];
    for (const neighbour of neighbours) {
      expect(preview.statSync(neighbour)).toBeNull();
      expect(preview.readFileRangeBytes(neighbour, 0, 9)).toEqual(new Uint8Array());
    }

    // Hiding is checked first, so a store root relocated on top of the fixture still denies it.
    const relocated = createPreviewRuntime(
      new MockPlatformRuntime({
        env: { AGENT_STATUSBAR_CACHE_DIR: path.dirname(PREVIEW_CLAUDE_TRANSCRIPT_PATH) },
      }),
    );
    expect(relocated.statSync(PREVIEW_CLAUDE_TRANSCRIPT_PATH)).toBeNull();
    expect(relocated.readFileRangeBytes(PREVIEW_CLAUDE_TRANSCRIPT_PATH, 0, 9)).toEqual(
      new Uint8Array(),
    );
  });

  test("renders the Claude row's account from the sample, never the real one", async () => {
    // A real-looking account in each place `getAuthInfo` would look: the home config, a
    // `CLAUDE_CONFIG_DIR` config, and an API key that would win over both.
    const realAccount = JSON.stringify({
      oauthAccount: {
        emailAddress: "realperson@example.com",
        displayName: "Real Person",
        organizationType: "claude_team",
        organizationRateLimitTier: "default_claude_team_20x",
      },
    });
    const realConfigPaths = ["/mock/home/.claude.json", "/mock/claude-alt/.claude.json"];
    const scenarios = {
      "home config": {},
      "CLAUDE_CONFIG_DIR config": { CLAUDE_CONFIG_DIR: "/mock/claude-alt" },
      "API key": { ANTHROPIC_API_KEY: "sk-ant-real-key" },
    } satisfies Record<string, Record<string, string>>;

    const render = async (agent: string, env: Record<string, string>) => {
      const base = new MockPlatformRuntime({
        env: { ...env, AGENT_STATUSBAR_CONFIG: "/mock/config.toml" },
      });
      base.writeFileSync("/mock/config.toml", toToml({ layout: { lines: [["model", "auth"]] } }));
      for (const configPath of realConfigPaths) {
        base.writeFileSync(configPath, realAccount);
      }
      // Any read of a real Claude config is recorded, through every method that could open one.
      const touched: Array<string> = [];
      const record = <Args extends [string, ...Array<unknown>], Result>(
        method: (...args: Args) => Result,
      ) => {
        const bound = method.bind(base);
        return (...args: Args): Result => {
          if (realConfigPaths.includes(args[0])) {
            touched.push(args[0]);
          }
          return bound(...args);
        };
      };
      base.readFileSync = record(base.readFileSync);
      base.statSync = record(base.statSync);
      base.readFileRangeBytes = record(base.readFileRangeBytes);

      let output = "";
      const code = await createDefaultDispatcher().dispatch(
        ["preview", `--agent=${agent}`, "--width=80"],
        {
          stdout: (chunk) => {
            output += chunk;
          },
          stderr: () => {},
          runtime: base,
        },
      );
      expect(code).toBe(0);
      return { output, touched };
    };

    for (const [scenario, env] of Object.entries(scenarios)) {
      const { output, touched } = await render("claude", env);
      // The sample account: plan `Claude Max`, tier `5x`, local part `preview`.
      expect({ scenario, auth: output.includes("Claude Max 5x · preview") }).toEqual({
        scenario,
        auth: true,
      });
      for (const real of ["realperson", "example.com", "Real Person", "Team", "20x", "API Key"]) {
        expect({ scenario, leaked: output.includes(real) ? real : null }).toEqual({
          scenario,
          leaked: null,
        });
      }
      expect({ scenario, touched }).toEqual({ scenario, touched: [] });

      // Antigravity's row keeps mapping its own payload's account.
      const antigravity = await render("antigravity", env);
      // The auth cell itself, after the separator: the model badge prints `Pro` on its own.
      expect(strip(antigravity.output)).toContain("│ Pro");
      expect(antigravity.output).not.toContain("preview@");
      expect(antigravity.output).not.toContain("Claude Max");
      expect(antigravity.output).not.toContain("realperson");
    }
  });

  test("renders the host, load, MCP count and branch the same whatever the machine and session say", async () => {
    // The probe: every widget whose answer describes the machine or the session rather
    // than the configuration, on both rows, at one width wide enough to place them all.

    const first = await renderMachine({
      hostname: "leaky-laptop.corp.example",
      loadAverage: [7.13, 6.02, 5.5],
      mcpSettings: JSON.stringify({ mcpServers: { a: {}, b: {}, c: {} } }),
      branch: "leakybranch",
    });
    const second = await renderMachine({
      hostname: "other-desk",
      loadAverage: [0.01, 0.02, 0.03],
      mcpSettings: null,
      branch: "client-acme-private-merger",
    });

    expect(second).toBe(first);
    const plain = strip(first);
    const rows = plain.split("\n").filter((line) => line.includes("agent-statusbar-preview"));
    // One row per agent, each showing the fixed host and load rather than an empty cell.
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toContain("ld:0.42");
    }
    // The Antigravity row's first counter is the MCP glyph and the fixed count of two, where the
    // first machine's settings list three and the second's list none.
    expect(rows[0]).toMatch(/ld:0\.42 │ \S+ ?2 /);
    for (const leaked of ["leaky", "other-desk", "7.13", "0.01", "acme"]) {
      expect({ leaked: plain.includes(leaked) ? leaked : null }).toEqual({ leaked: null });
    }
  });

  test("serves the fixed Antigravity MCP config at exactly one path, and denial wins", () => {
    const mcpConfigPath = "/mock/home/.gemini/config/mcp_config.json";
    const base = new MockPlatformRuntime();
    base.writeFileSync(mcpConfigPath, '{"mcpServers":{"real":{}}}');
    base.writeFileSync(`${mcpConfigPath}.bak`, "base bytes");

    const preview = createPreviewRuntime(base);
    expect(Object.keys(JSON.parse(preview.readFileSync(mcpConfigPath)).mcpServers)).toHaveLength(2);
    expect(preview.readFileSync(`${mcpConfigPath}.bak`)).toBe("base bytes");

    const relocated = createPreviewRuntime(
      new MockPlatformRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: "/mock/home/.gemini" } }),
    );
    expect(() => relocated.readFileSync(mcpConfigPath)).toThrow("preview cache is hidden");
  });

  test("serves exactly one sample account path, through readFileSync alone, and denial wins", () => {
    const base = new MockPlatformRuntime({
      env: { ANTHROPIC_API_KEY: "sk-ant-real-key", CLAUDE_CONFIG_DIR: "/mock/claude-alt" },
    });
    base.writeFileSync(PREVIEW_CLAUDE_ACCOUNT_PATH, '{"oauthAccount":{"emailAddress":"x@y.z"}}');
    const preview = createPreviewRuntime(base);

    // The key is withheld and the config directory is the synthetic one, whatever the base says.
    expect(preview.env("ANTHROPIC_API_KEY")).toBeUndefined();
    expect(preview.env("CLAUDE_CONFIG_DIR")).toBe(PREVIEW_CLAUDE_CONFIG_DIR);
    expect(createPreviewRuntime(new MockPlatformRuntime()).env("CLAUDE_CONFIG_DIR")).toBe(
      PREVIEW_CLAUDE_CONFIG_DIR,
    );
    expect(PREVIEW_CLAUDE_ACCOUNT_PATH).toBe(`${PREVIEW_CLAUDE_CONFIG_DIR}/.claude.json`);
    // Through the real reader, the seam yields the sample, and neither real config is ever read.
    const realAccount = '{"oauthAccount":{"emailAddress":"realperson@example.com"}}';
    const realConfigPaths = ["/mock/home/.claude.json", "/mock/claude-alt/.claude.json"];
    for (const configPath of realConfigPaths) {
      base.writeFileSync(configPath, realAccount);
    }
    const touched: Array<string> = [];
    const readFileSync = base.readFileSync.bind(base);
    const statSync = base.statSync.bind(base);
    base.readFileSync = (filePath) => {
      if (realConfigPaths.includes(filePath)) {
        touched.push(filePath);
      }
      return readFileSync(filePath);
    };
    base.statSync = (filePath) => {
      if (realConfigPaths.includes(filePath)) {
        touched.push(filePath);
      }
      return statSync(filePath);
    };
    expect(getAuthInfo(preview)).toEqual({
      email: "preview@agent-statusbar.invalid",
      displayEmail: "preview",
      plan: "Claude Max",
      tier: "5x",
    });
    expect(touched).toEqual([]);

    // The synthetic directory is absolute, so the sample resolves even with no home directory.
    const homeless = new MockPlatformRuntime();
    homeless.homedir = () => "";
    expect(getAuthInfo(createPreviewRuntime(homeless))?.email).toBe(
      "preview@agent-statusbar.invalid",
    );

    // The fixture is served even over a file that exists at that path: the branch only withholds.
    expect(preview.readFileSync(PREVIEW_CLAUDE_ACCOUNT_PATH)).toBe(PREVIEW_CLAUDE_ACCOUNT_JSON);

    // Only readFileSync is taught the path; every other method forwards it like any other.
    const empty = createPreviewRuntime(new MockPlatformRuntime());
    expect(empty.statSync(PREVIEW_CLAUDE_ACCOUNT_PATH)).toBeNull();
    expect(empty.readFileRangeBytes(PREVIEW_CLAUDE_ACCOUNT_PATH, 0, 9)).toEqual(new Uint8Array());

    // Exact equality, not a prefix: each neighbour forwards to the base runtime's own file.
    const neighbours = [
      `${PREVIEW_CLAUDE_ACCOUNT_PATH}.bak`,
      `${PREVIEW_CLAUDE_ACCOUNT_PATH}/nested.json`,
      PREVIEW_CLAUDE_CONFIG_DIR,
      // The account file beside the directory, where agent-statusbar once looked for it.
      `${PREVIEW_CLAUDE_CONFIG_DIR}.json`,
      `${PREVIEW_CLAUDE_CONFIG_DIR}/claude.json`,
      PREVIEW_CLAUDE_ACCOUNT_PATH.slice(0, -1),
    ];
    for (const neighbour of neighbours) {
      const neighbourBase = new MockPlatformRuntime();
      neighbourBase.writeFileSync(neighbour, "base bytes");
      expect(createPreviewRuntime(neighbourBase).readFileSync(neighbour)).toBe("base bytes");
      expect(() => empty.readFileSync(neighbour)).toThrow("ENOENT");
    }

    // Hiding is checked first, so a store root relocated onto the synthetic directory, or onto
    // its parent, still denies the account path.
    for (const root of [PREVIEW_CLAUDE_CONFIG_DIR, path.dirname(PREVIEW_CLAUDE_CONFIG_DIR)]) {
      const relocated = createPreviewRuntime(
        new MockPlatformRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: root } }),
      );
      expect(() => relocated.readFileSync(PREVIEW_CLAUDE_ACCOUNT_PATH)).toThrow(
        "preview cache is hidden",
      );
    }
  });

  test("prints preview and config presets chrome without SGR under NO_COLOR", async () => {
    const preview = await runWithEnv(["preview", "--width=80"], { NO_COLOR: "1" });
    expect(preview).not.toContain("\x1b");
    expect(
      preview.startsWith("=== agent-statusbar Preview ===\n\n--- Antigravity (80 columns) ---\n"),
    ).toBe(true);
    expect(preview).toContain("\n--- Claude Code (80 columns) ---\n");

    const presets = await runWithEnv(["config", "presets"], { NO_COLOR: "1" });
    expect(presets).not.toContain("\x1b");
    expect(presets).toStartWith("Available agent-statusbar Presets:\n\n  - ");
    expect(presets).toEndWith("\nApply with: agent-statusbar config init --preset=<name>\n");

    // An empty NO_COLOR is unset, as `defaultColorEnabled` reads it, so the chrome stays coloured.
    const colouredPresets = await runWithEnv(["config", "presets"], { NO_COLOR: "" });
    expect(colouredPresets).toStartWith("\x1b[1mAvailable agent-statusbar Presets:\x1b[0m\n\n");
    expect(colouredPresets).toContain("  - \x1b[36mdefault\x1b[0m\n");
    expect(colouredPresets).toEndWith(
      "\nApply with: \x1b[33magent-statusbar config init --preset=<name>\x1b[0m\n",
    );
  });

  test("leaves a directory in the config path untouched", async () => {
    class ThrowsWritingToDirectoryRuntime extends MockPlatformRuntime {
      override writeFileSync(path: string, data: string, options?: WriteFileSyncOptions): void {
        if (this.statSync(path)?.isDirectory()) {
          throw new Error(`EISDIR: illegal operation on a directory, open '${path}'`);
        }
        super.writeFileSync(path, data, options);
      }
    }

    const runtime = new ThrowsWritingToDirectoryRuntime();
    runtime.setEnv("AGENT_STATUSBAR_CONFIG", "/mock/config-dir");
    runtime.mkdirSync("/mock/config-dir", { recursive: true });

    let error = "";
    const code = await createDefaultDispatcher().dispatch(["config", "init", "--force"], {
      stdout: () => {},
      stderr: (chunk) => {
        error += chunk;
      },
      runtime,
    });

    expect(code).toBe(1);
    expect(error).toContain("Failed to initialize configuration:");
    expect(runtime.statSync("/mock/config-dir")?.isDirectory()).toBe(true);
  });
});

class PreviewTrackingRuntime extends MockPlatformRuntime {
  configReads = 0;
  presetReads = 0;
  themeReads = 0;
  writeCalls = 0;
  spawnCalls = 0;
  execCalls = 0;
  cacheReads = 0;

  resetEffects(): void {
    this.configReads = 0;
    this.presetReads = 0;
    this.themeReads = 0;
    this.writeCalls = 0;
    this.spawnCalls = 0;
    this.execCalls = 0;
    this.cacheReads = 0;
  }

  override readFileSync(path: string): string {
    if (path === "/mock/preview-config.toml") {
      this.configReads++;
    }
    if (path === "/mock/presets/preview-custom.toml") {
      this.presetReads++;
    }
    if (path === "/mock/themes/preview-custom-theme.toml") {
      this.themeReads++;
    }
    if (path.startsWith("/mock/home/.cache/agent-statusbar/")) {
      this.cacheReads++;
    }
    return super.readFileSync(path);
  }

  override writeFileSync(path: string, data: string, options?: WriteFileSyncOptions): void {
    this.writeCalls++;
    super.writeFileSync(path, data, options);
  }

  override spawnSelfBackground(args: ReadonlyArray<string>): boolean {
    this.spawnCalls++;
    return super.spawnSelfBackground(args);
  }

  override execFileSync(
    command: string,
    args: Array<string>,
    options?: ExecFileSyncOptions,
  ): string | null {
    this.execCalls++;
    return super.execFileSync(command, args, options);
  }
}

const AUTHORED_THEME = '[theme]\nname = "nord"\n';

/**
 * A real store root at `<directory>/live-cache` holding a reading at its top and one under
 * `quota`, with an authored file beside it. Returns the root's canonical path.
 */
function seedLiveStore(directory: string): string {
  const store = path.join(directory, "live-cache");
  fs.mkdirSync(path.join(store, "quota"), { recursive: true });
  fs.writeFileSync(path.join(store, "entry.json"), '{"secret":true}');
  fs.writeFileSync(path.join(store, "quota", "entry.json"), '{"secret":true}');
  fs.writeFileSync(path.join(directory, "authored.toml"), AUTHORED_THEME);
  return store;
}

/**
 * The real adapter working in `directory`, with home `<directory>/home` and seeing only
 * `AGENT_STATUSBAR_CACHE_DIR` set to `override`, so the host's own cache root and Claude configuration
 * cannot leak in.
 */
function storeRuntime(directory: string, override: string | undefined): PlatformRuntime {
  return withRuntime(new BunRuntimeAdapter(), {
    env: (name) => (name === "AGENT_STATUSBAR_CACHE_DIR" ? override : undefined),
    homedir: () => path.join(directory, "home"),
    cwd: () => directory,
  });
}

/**
 * Every reading under `store`, spelled from `spelled`, is hidden from all six gated methods while
 * `base` still reads it, and both of the store's directories list as empty.
 */
function expectStoreHidden(
  preview: PlatformRuntime,
  base: PlatformRuntime,
  store: string,
  spelled: string,
): void {
  for (const relative of ["entry.json", "quota/entry.json"]) {
    const filePath = `${spelled}/${relative}`;
    expect(base.readFileSync(path.join(store, relative))).toBe('{"secret":true}');
    expect(base.readFileSync(filePath)).toBe('{"secret":true}');
    expect(() => preview.readFileSync(filePath)).toThrow("preview cache is hidden");
    expect(preview.statSync(filePath)).toBeNull();
    expect(preview.lstatSync(filePath)).toBeNull();
    expect(preview.realpathSync(filePath)).toBeNull();
    expect(preview.readFileRangeBytes(filePath, 0, 4)).toEqual(new Uint8Array());
  }
  for (const directory of [spelled, `${spelled}/quota`]) {
    expect(base.readdirSync(directory).length).toBeGreaterThan(0);
    expect(preview.readdirSync(directory)).toEqual([]);
  }
}
