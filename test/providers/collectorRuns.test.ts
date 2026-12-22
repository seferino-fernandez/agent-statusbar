import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { strip } from "../../src/text/ansi";
import { defaultConfig } from "../../src/config/cascade";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { ProviderRegistry } from "../../src/providers/registry";
import { COLLECTORS } from "../../src/providers/collectors";
import type { CollectorTable } from "../../src/providers/collectors";
import type { WidgetDataNeed } from "../../src/widgets/define";
import { WIDGETS, assembleCatalog } from "../../src/widgets/catalog";
import { defineWidget } from "../../src/widgets/define";
import { createWorkingDir, documentedPayload } from "../helpers/fixtures";
import { tomlSource } from "../helpers/config";

/**
 * A log probe over collection.
 *
 * The registry's `collect` swallows every throw, and a widget that renders nothing is indistinguishable
 * from a widget that never ran, so a test that counts cells on the finished line proves nothing
 * about what was collected to draw it. This wraps each real collector (the real `collect` still
 * runs and the real reading still comes back) and writes its name to a shared log. What the log
 * pins is timing: how many times, on whose behalf, and in what order relative to rendering.
 */
function probed(log: Array<string>): CollectorTable {
  const entries = Object.entries(COLLECTORS).map(([need, collector]) => [
    need,
    {
      ...collector,
      collect(context: Parameters<typeof collector.collect>[0]) {
        log.push(`collect:${need}`);
        return collector.collect(context);
      },
    },
  ]);
  return Object.fromEntries(entries) as CollectorTable;
}

/** A catalog whose `text` also writes to the log, so renders and collections interleave. */
function loggingCatalog(log: Array<string>) {
  return assembleCatalog(
    Object.entries(WIDGETS).map(([type, definition]) =>
      type === "text"
        ? defineWidget({
            ...definition,
            render: (widget, ctx) => {
              log.push("render:text");
              return definition.render(widget, ctx);
            },
          })
        : definition,
    ),
  );
}

let tempRoot = "";
let repo = "";

beforeAll(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-collector-runs-"));
  repo = createWorkingDir(tempRoot, "collector-runs");
});

afterAll(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

const TRANSCRIPT_PATH = "/transcripts/collector-runs.jsonl";

interface RenderOptions {
  width?: number;
  log?: Array<string>;
  transcript?: boolean;
  agent?: "claude" | "antigravity";
  runtime?: MockPlatformRuntime;
}

async function render(
  lines: Array<Array<unknown>>,
  options: RenderOptions = {},
): Promise<{
  output: string;
  log: Array<string>;
  runs: Array<WidgetDataNeed>;
  runtime: MockPlatformRuntime;
}> {
  // Renders and collections share one log, so the sequence between them is observable.
  const log = options.log ?? [];
  const runtime = options.runtime ?? new MockPlatformRuntime();
  const agent = options.agent ?? "claude";
  const width = options.width ?? 200;
  // Only an Antigravity payload carries its width; `resolveRenderWidth`
  // (`src/platform/terminalWidth.ts`) takes a Claude render's from the runtime.
  if (agent === "claude") {
    runtime.setEnv("AGENT_STATUSBAR_COLUMNS", String(width));
  }
  if (options.transcript) {
    runtime.writeFileSync(
      TRANSCRIPT_PATH,
      `${JSON.stringify({ type: "user", message: { role: "user", content: "hi" } })}\n`,
    );
  }

  const output = await new ProviderRegistry({
    runtime,
    collectors: probed(log),
    catalog: loggingCatalog(log),
  }).render({
    agent,
    input: JSON.stringify({
      ...(agent === "antigravity"
        ? { product: "antigravity", model: { display_name: "Gemini 2.5 Pro" } }
        : { cost: { total_cost_usd: 1 }, model: { display_name: "Claude Sonnet 4.6" } }),
      workspace: { current_dir: repo },
      ...(options.transcript ? { transcript_path: TRANSCRIPT_PATH } : {}),
      ...(agent === "antigravity" ? { terminal_width: width } : {}),
    }),
    configSource: tomlSource({ color: false, layout: { lines } }, "/collector-runs.toml"),
  });

  const runs = log
    .filter((entry) => entry.startsWith("collect:"))
    .map((entry) => entry.slice("collect:".length) as WidgetDataNeed);
  return { output, log, runs, runtime };
}

/**
 * A runtime that counts every call a render could make, so a gate is proved by cost rather than
 * by output. A widget that renders nothing and a widget that never ran print identically; a
 * `spawnSelfBackground` that never happened is unambiguous.
 */
class CountingRuntime extends MockPlatformRuntime {
  calls = 0;
  paths: Array<string> = [];

  override readFileSync(filePath: string): string {
    this.record(filePath);
    return super.readFileSync(filePath);
  }
  override statSync(filePath: string): ReturnType<MockPlatformRuntime["statSync"]> {
    this.record(filePath);
    return super.statSync(filePath);
  }
  override readdirSync(directory: string): Array<string> {
    this.record(directory);
    return super.readdirSync(directory);
  }
  override writeFileSync(
    filePath: string,
    data: string,
    options?: Parameters<MockPlatformRuntime["writeFileSync"]>[2],
  ): void {
    this.record(filePath);
    super.writeFileSync(filePath, data, options);
  }
  override mkdirSync(
    directory: string,
    options?: Parameters<MockPlatformRuntime["mkdirSync"]>[1],
  ): void {
    this.record(directory);
    super.mkdirSync(directory, options);
  }
  override renameSync(from: string, to: string): void {
    this.record(to);
    super.renameSync(from, to);
  }
  override spawnSelfBackground(command: ReadonlyArray<string>): boolean {
    this.calls++;
    this.paths.push(`spawn:${command.join(" ")}`);
    return super.spawnSelfBackground(command);
  }

  private record(target: string): void {
    this.calls++;
    this.paths.push(target);
  }
}

describe("collection is taken once, on demand, and deferred last", () => {
  test("git branch and status share one repository discovery per render", async () => {
    class RepositoryWalkRuntime extends MockPlatformRuntime {
      repositoryEntryStats = 0;

      override statSync(filePath: string): ReturnType<MockPlatformRuntime["statSync"]> {
        if (filePath === path.join(repo, ".git")) {
          this.repositoryEntryStats++;
        }
        return super.statSync(filePath);
      }
    }

    const runtime = new RepositoryWalkRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: "/cache" } });
    runtime.mkdirSync(repo);
    runtime.mkdirSync(path.join(repo, ".git"), { recursive: true });
    runtime.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    runtime.repositoryEntryStats = 0;

    const result = await render([[{ type: "git" }]], { runtime });

    expect(result.runs).toEqual(["gitBranch", "gitStatus"]);
    expect(result.output).toContain("main");
    // One discovery, and one stat for the fingerprint of the status collected inline.
    expect(runtime.repositoryEntryStats).toBe(2);
  });

  test("each collector runs at most once however many widgets ask for it", async () => {
    // Plain `git` and `git` with `stats` both declare gitStatus; each also declares gitBranch;
    // two `counters` both declare workspace. Six declarations, three readings.
    const { runs } = await render([
      [{ type: "git" }, { type: "git", stats: "both" }],
      [{ type: "counters" }, { type: "counters" }],
    ]);

    const counts = new Map<string, number>();
    for (const need of runs) {
      counts.set(need, (counts.get(need) ?? 0) + 1);
    }

    expect([...counts.keys()].sort()).toEqual(["gitBranch", "gitStatus", "workspace"]);
    for (const [need, count] of counts) {
      expect(count, `${need} was collected ${count} times; readings are taken once`).toBe(1);
    }
  });

  test("the activity and session readings share one transcript scan per render", async () => {
    // `tools` needs activity and `cache` at session scope needs session: both Claude collectors
    // run in one pass. The scanner stats its transcript exactly once per scan, so one stat on the
    // transcript path is one scan.
    class TranscriptScanRuntime extends MockPlatformRuntime {
      transcriptStats = 0;

      override statSync(filePath: string): ReturnType<MockPlatformRuntime["statSync"]> {
        if (filePath === TRANSCRIPT_PATH) {
          this.transcriptStats++;
        }
        return super.statSync(filePath);
      }
    }

    const runtime = new TranscriptScanRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: "/cache" } });
    const result = await render([[{ type: "tools" }, { type: "cache", scope: "session" }]], {
      transcript: true,
      runtime,
    });

    expect([...result.runs].sort()).toEqual(["activity", "session"]);
    expect(runtime.transcriptStats, "the Claude readings must share one scan").toBe(1);
  });

  test("a collector runs only when a placed widget declares its need", async () => {
    // `cwd` reads the payload and nothing else. Nothing at all should be collected for it.
    expect((await render([[{ type: "cwd" }]])).runs).toEqual([]);

    // `counters` asks for the workspace scan, and for nothing else.
    expect((await render([[{ type: "counters" }]])).runs).toEqual(["workspace"]);

    // A descriptor option can retire a collector. With a transcript in reach (so the session
    // collector is genuinely available), `cache` at its default request scope still asks for
    // nothing, and only `scope = "session"` reaches past the payload and pays for the scan.
    expect((await render([[{ type: "cache" }]], { transcript: true })).runs).toEqual([]);
    expect(
      (await render([[{ type: "cache", scope: "session" }]], { transcript: true })).runs,
    ).toEqual(["session"]);

    // And availability is the collector's own call, not the descriptor's: the same session-scoped
    // descriptor collects nothing when the payload carries no transcript to scan.
    expect((await render([[{ type: "cache", scope: "session" }]])).runs).toEqual([]);

    // `format = "state"` retires the reading outright: with a transcript in reach, this grid
    // collects nothing, and it stays nothing even when the descriptor also names the session
    // scope, because no format that reads the snapshot reads the scan.
    expect(
      (await render([[{ type: "cache", format: "state" }]], { transcript: true })).runs,
    ).toEqual([]);
    expect(
      (await render([[{ type: "cache", format: "state", scope: "session" }]], { transcript: true }))
        .runs,
    ).toEqual([]);
  });

  test("the deferred collector runs only after conservative planning", async () => {
    const log: Array<string> = [];
    await render(
      [
        [
          { type: "text", template: "A" },
          { type: "git", stats: "both" },
        ],
      ],
      { log },
    );

    const staged = log.indexOf("render:text");
    const deferred = log.indexOf("collect:gitStatus");
    expect(staged, "the non-deferred widget should have been staged").toBeGreaterThanOrEqual(0);
    expect(deferred, "gitStatus should have been collected").toBeGreaterThan(staged);
    // Nothing else waits: the non-deferred readings are all taken before the first render.
    expect(log.filter((entry) => entry.startsWith("collect:")).at(-1)).toBe("collect:gitStatus");
  });

  /**
   * The cold-render runtime-call count, asserted rather than described.
   *
   * This is the number the reading store exists to keep down: one cache root, one envelope and
   * one claim protocol. It is pinned so that a change which quietly adds a stat per render has to
   * come and edit it.
   */
  test("a cold Antigravity render with payload usage makes no runtime calls", async () => {
    const runtime = new CountingRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/cache", COLUMNS: "200" },
      argv: ["bun", "/app/src/main.ts", "statusline"],
    });
    await render([[{ type: "usage" }, { type: "model" }, { type: "context" }]], {
      agent: "antigravity",
      runtime,
    });

    // The payload seals the width and supplies every fact; usage does not open a reading.
    expect(runtime.calls).toBe(0);
  });

  test("a widget conservative planning drops never pays for its deferred reading", async () => {
    const lines = [
      [
        { type: "text", template: "AAAAAA", priority: 100 },
        { type: "git", stats: "both", priority: 70 },
      ],
    ];

    // Wide: `git` with `stats` survives planning, so the deferred reading is worth taking.
    expect((await render(lines, { width: 200 })).runs).toContain("gitStatus");

    // At 6 columns the higher-priority `text` fills the row and `git` (70 against its 100) is
    // dropped during conservative planning, so the working-tree read is never taken.
    // This is the pair that proves deferral is doing work: same layout, same collectors, and the
    // only difference is whether a surviving widget still wants the reading.
    expect((await render(lines, { width: 6 })).runs).not.toContain("gitStatus");
  });
});

/** A home whose Claude config holds an OAuth account, so a leak of it would be visible. */
function claudeHome(
  env: Record<string, string> = {},
  runtime = new CountingRuntime({
    env: { AGENT_STATUSBAR_CACHE_DIR: "/cache", NO_COLOR: "1", ...env },
  }),
): CountingRuntime {
  runtime.writeFileSync(
    path.join(runtime.homedir(), ".claude.json"),
    JSON.stringify({
      oauthAccount: {
        emailAddress: "claude-user@example.com",
        displayName: "Claude User",
        organizationType: "claude_max",
        organizationRateLimitTier: "default_claude_max_20x",
      },
    }),
  );
  runtime.calls = 0;
  runtime.paths = [];
  return runtime;
}

async function renderPayload(
  agent: "claude" | "antigravity",
  payload: Record<string, unknown>,
  runtime: MockPlatformRuntime,
  lines: Array<Array<unknown>> | null = [[{ type: "auth" }]],
): Promise<string> {
  // Only an Antigravity payload carries its width; `resolveRenderWidth`
  // (`src/platform/terminalWidth.ts`) takes a Claude render's from the runtime.
  if (agent === "claude") {
    runtime.setEnv("AGENT_STATUSBAR_COLUMNS", "200");
  }
  const output = await new ProviderRegistry({ runtime }).render({
    agent,
    input: JSON.stringify(agent === "antigravity" ? { ...payload, terminal_width: 200 } : payload),
    ...(lines
      ? {
          configSource: tomlSource({ color: false, layout: { lines } }, "/account.toml"),
        }
      : {}),
  });
  return strip(output);
}

test("an eager Antigravity MCP call names a server only the workspace's config holds", async () => {
  const runtime = new CountingRuntime({
    env: { AGENT_STATUSBAR_CACHE_DIR: "/cache", NO_COLOR: "1" },
  });
  runtime.writeFileSync("/work/.agents/mcp_config.json", '{"mcpServers":{"search":{}}}');
  runtime.writeFileSync(
    "/transcript.jsonl",
    `${JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-01-01T00:00:00Z",
      tool_calls: [{ name: "mcp_search_query", args: {} }],
    })}\n`,
  );
  const payload = {
    ...documentedPayload("antigravity"),
    transcript_path: "/transcript.jsonl",
    cwd: "/work",
    workspace: { current_dir: "/work", project_dir: "/work" },
  };
  expect(await renderPayload("antigravity", payload, runtime, [[{ type: "mcp" }]])).toContain(
    "search",
  );
});

describe("the account reading follows the rendering provider", () => {
  /** The documented payload carries `email: developer@example.com` and `plan_tier: Pro`. */
  const antigravityPayload = documentedPayload("antigravity");
  const claudePayload = documentedPayload("claude");

  test("Antigravity's auth shows its own account, never Claude's config or API key", async () => {
    const runtime = claudeHome();
    expect(await renderPayload("antigravity", antigravityPayload, runtime)).toBe("Pro · developer");
    expect(runtime.paths).not.toContain(path.join(runtime.homedir(), ".claude.json"));

    const withApiKey = claudeHome({ ANTHROPIC_API_KEY: "sk-test" });
    expect(await renderPayload("antigravity", antigravityPayload, withApiKey)).toBe(
      "Pro · developer",
    );
  });

  test("Antigravity's auth draws whichever account fact the payload states, and none without one", async () => {
    const { email, plan_tier, ...bare } = antigravityPayload;
    const runtime = claudeHome({ ANTHROPIC_API_KEY: "sk-test" });
    const longEmail = "1234567890@long-domain.example";

    expect(await renderPayload("antigravity", { ...bare, email: longEmail }, runtime)).toBe(
      "12345678…",
    );
    expect(await renderPayload("antigravity", { ...bare, plan_tier }, runtime)).toBe("Pro");
    expect(await renderPayload("antigravity", bare, runtime)).toBe("");
    expect(email).toBe("developer@example.com");
  });

  test("Claude's auth still reads Claude's config, with API-key precedence", async () => {
    expect(await renderPayload("claude", claudePayload, claudeHome())).toBe(
      "Claude Max 20x · claude-u…",
    );
    expect(
      await renderPayload("claude", claudePayload, claudeHome({ ANTHROPIC_API_KEY: "sk-test" })),
    ).toBe("API Key");
  });

  test("a Claude render with no auth widget never reads Claude's config", async () => {
    const runtime = claudeHome();
    const configPath = path.join(runtime.homedir(), ".claude.json");

    // The default HUD places no `auth` widget; neither does this explicit grid.
    await renderPayload("claude", claudePayload, runtime, null);
    await renderPayload("claude", claudePayload, runtime, [[{ type: "model" }, { type: "cwd" }]]);
    expect(runtime.paths).not.toContain(configPath);

    // The same runtime does record the read once an `auth` widget is placed.
    await renderPayload("claude", claudePayload, runtime);
    expect(runtime.paths).toContain(configPath);
  });

  test("the badge spells the tier its adapter supplies, and {agent.plan} spells the account fact the same way", async () => {
    const runtime = new MockPlatformRuntime({ env: { AGENT_STATUSBAR_CACHE_DIR: "/cache" } });
    const modelIcon = defaultConfig().theme.icons.model;
    const proIcon = defaultConfig().theme.icons.pro;
    // The documented tier is `Pro`, which `formatPlanTier` in `src/text/format.ts` returns as it
    // is; this one it strips of its `Google AI ` prefix.
    const tiered = { ...antigravityPayload, plan_tier: "Google AI Pro" };
    expect(await renderPayload("antigravity", tiered, runtime, [[{ type: "model" }]])).toBe(
      `${modelIcon}Neon Med · ${proIcon}Pro`,
    );
    expect(
      await renderPayload("antigravity", tiered, runtime, [
        [{ type: "text", template: "{agent.plan}" }],
      ]),
    ).toBe("Pro");
  });
});
