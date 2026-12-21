import { describe, expect, test } from "bun:test";
import { parseColor } from "../../src/text/color";
import { defaultConfig } from "../../src/config/cascade";
import { claudeProvider } from "../../src/providers/claude";
import type { HudSnapshot } from "../../src/providers/snapshot";
import { emptyActivity, emptySessionInfo } from "../../src/session/types";
import type { Activity, SessionInfo } from "../../src/session/types";
import { renderWidget, renderWidgetSpans } from "../../src/widgets/catalog";
import type { WidgetRenderContext } from "../../src/widgets/types";
import { strip } from "../../src/text/ansi";
import { hudLines } from "../helpers/compose";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { linkTargets, plain, spanStyles } from "../helpers/ansi";
import { renderHud } from "../helpers/providerRegistry";
import { makeWidgetCtx, WIDGET_CTX_NOW, withoutIcons } from "../helpers/widgetContext";
import { ProviderRegistry } from "../../src/providers/registry";
import { executionModeLabel } from "../../src/widgets/catalog/execution_mode";
import { tomlSource } from "../helpers/config";
import { documentedPayload } from "../helpers/fixtures";

function createContext(
  snapshot: HudSnapshot = {},
  sessionInfo?: SessionInfo,
  activity?: Activity,
): WidgetRenderContext {
  const config = withoutIcons(defaultConfig());
  config.color = false;

  return makeWidgetCtx({
    snapshot,
    config,
    readings: { gitBranch: "main", activity, session: sessionInfo, sessionMeta: sessionInfo },
    cwd: snapshot.workspace?.currentDir || snapshot.cwd || "",
  });
}

const populatedPayload: HudSnapshot = {
  pr: {
    number: 42,
    url: "https://github.com/acme/widget/pull/42",
    reviewState: "approved",
  },
  worktree: { name: "hud-fix", branch: "hud-fix", originalBranch: "main" },
  workspace: { repo: { host: "github.com", owner: "acme", name: "widget" } },
  agent: { name: "security-reviewer" },
  fastMode: true,
  thinking: { enabled: true },
  vim: { mode: "insert" },
  exceeds200kTokens: true,
};

const usage = (inputTokens: number) =>
  createContext({
    contextWindow: {
      currentUsage: { inputTokens, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
    },
  });

describe("payload widgets", () => {
  test("renders every populated payload widget", () => {
    const ctx = createContext(populatedPayload);

    expect(renderWidget({ type: "pr" }, ctx)).toBe("#42 approved");
    expect(renderWidget({ type: "worktree" }, ctx)).toBe("hud-fix");
    expect(renderWidget({ type: "repo" }, ctx)).toBe("acme/widget");
    expect(renderWidget({ type: "agent_name" }, ctx)).toBe("security-reviewer");
    expect(renderWidget({ type: "repo", format: "long" }, ctx)).toBe("github.com/acme/widget");
  });

  // Claude Code 2.1.260: for a gitlab.com project nested in subgroups, `workspace.repo.owner` is
  // the full namespace path with slashes (`"group/subgroup"`), and `repo` is sent for those
  // projects too. The widget joins `owner` whole, so the namespace survives both formats. `repo`
  // has no width option of its own, so the only truncation it meets is the compositor's, which
  // cuts the end of the cell with an ellipsis; one column short, the cut falls in the name.
  // Under `hyperlink` the slash stays a path separator in the link target too; see the repo
  // hyperlink tests below.
  test("2.1.260: a GitLab subgroup owner renders its whole namespace in both formats and under truncation", async () => {
    const fixture = documentedPayload("claude") as Record<string, Record<string, unknown>>;
    const snapshot = claudeProvider.createSnapshot(
      {
        ...fixture,
        workspace: {
          ...fixture.workspace,
          repo: { host: "gitlab.com", owner: "group/subgroup", name: "widget" },
        },
      },
      WIDGET_CTX_NOW,
    );
    if (!snapshot) {
      throw new Error("the fixture did not normalize to a Claude snapshot");
    }
    const ctx = createContext(snapshot);

    expect(renderWidget({ type: "repo" }, ctx)).toBe("group/subgroup/widget");
    expect(renderWidget({ type: "repo", format: "long" }, ctx)).toBe(
      "gitlab.com/group/subgroup/widget",
    );
    expect(hudLines([[{ type: "repo" }]], ctx, 21)).toBe("group/subgroup/widget");
    expect(hudLines([[{ type: "repo" }]], ctx, 20)).toBe("group/subgroup/widg…");
    expect(hudLines([[{ type: "repo", format: "long" }]], ctx, 32)).toBe(
      "gitlab.com/group/subgroup/widget",
    );
    expect(hudLines([[{ type: "repo", format: "long" }]], ctx, 31)).toBe(
      "gitlab.com/group/subgroup/widg…",
    );
  });

  test("returns empty output when the payload fields are absent", () => {
    const ctx = createContext();

    for (const type of ["pr", "worktree", "repo", "agent_name", "cache"]) {
      expect(renderWidget({ type }, ctx), type).toBe("");
    }
    expect(renderWidget({ type: "flags" }, ctx)).toBe("");
  });

  test("rejects a string PR number containing terminal controls and a newline", () => {
    const snapshot = {
      pr: { number: `${String.fromCharCode(27)}[31mEVIL\nX` },
    } as unknown as HudSnapshot;

    expect(renderWidget({ type: "pr" }, createContext(snapshot))).toBe("");
  });

  test("rejects a null PR number", () => {
    const snapshot = { pr: { number: null } } as unknown as HudSnapshot;

    expect(renderWidget({ type: "pr" }, createContext(snapshot))).toBe("");
  });

  test("links PRs only when hyperlink format and color are both enabled", () => {
    const ctx = createContext(populatedPayload);
    ctx.config.color = true;

    const enabled = renderWidgetSpans({ type: "pr", format: "hyperlink" }, ctx);
    const disabled = renderWidgetSpans({ type: "pr" }, ctx);
    const osc = String.fromCharCode(27);

    expect(plain(enabled)).toBe(
      `${osc}]8;;https://github.com/acme/widget/pull/42${osc}\\#42 approved${osc}]8;;${osc}\\`,
    );
    expect(plain(disabled)).toBe("#42 approved");
  });

  test.each(["file:///etc/passwd", "http://github.com/acme/widget/pull/42"])(
    "leaves a PR number unlinked for %p, and links the https: URL beside it",
    (url) => {
      const refused = createContext({ pr: { number: 42, reviewState: "pending", url } });
      refused.config.color = true;
      const linked = createContext({
        pr: { number: 42, reviewState: "pending", url: "https://github.com/acme/widget/pull/42" },
      });
      linked.config.color = true;

      expect(plain(renderWidgetSpans({ type: "pr", format: "hyperlink" }, refused))).toBe(
        "#42 pending",
      );
      expect(linkTargets(renderWidget({ type: "pr", format: "hyperlink" }, linked))).toEqual([
        "https://github.com/acme/widget/pull/42",
      ]);
    },
  );

  // Claude 2.1.234 fills `pr` from a GitLab merge request and sets `pr.kind: "mr"`; Claude shows
  // an MR as `!N`, so the widget does too.
  test("renders a GitLab merge request (kind mr) as !N", () => {
    const ctx = createContext({ pr: { number: 1234, reviewState: "pending", kind: "mr" } });

    expect(renderWidget({ type: "pr" }, ctx)).toBe("!1234 pending");
  });

  test.each([
    ["absent", undefined],
    ["MR (not the exact string)", "MR"],
  ])("keeps the # prefix when kind is %s", (_label, kind) => {
    const ctx = createContext({ pr: { number: 1234, reviewState: "pending", kind } });

    expect(renderWidget({ type: "pr" }, ctx)).toBe("#1234 pending");
  });

  test("links a merge request's !N text to its https: URL", () => {
    const url = "https://gitlab.com/acme/widget/-/merge_requests/1234";
    const ctx = createContext({ pr: { number: 1234, reviewState: "pending", kind: "mr", url } });
    ctx.config.color = true;
    const osc = String.fromCharCode(27);

    expect(plain(renderWidgetSpans({ type: "pr", format: "hyperlink" }, ctx))).toBe(
      `${osc}]8;;${url}${osc}\\!1234 pending${osc}]8;;${osc}\\`,
    );
  });

  test("uses the original branch for long worktree output", () => {
    expect(
      renderWidget({ type: "worktree", format: "long" }, createContext(populatedPayload)),
    ).toBe("hud-fix ← main");
  });

  test("falls back to the documented linked-worktree name", () => {
    expect(
      renderWidget(
        { type: "worktree" },
        createContext({ workspace: { gitWorktree: "linked-feature" } }),
      ),
    ).toBe("linked-feature");
  });

  test("renders request and session cache reuse metrics", () => {
    const sessionInfo = emptySessionInfo();
    sessionInfo.tokens = {
      inputTokens: 50,
      outputTokens: 5,
      cacheCreationTokens: 10,
      cacheReadTokens: 90,
    };
    const ctx = createContext(
      {
        contextWindow: {
          currentUsage: {
            inputTokens: 20,
            cacheCreationInputTokens: 10,
            cacheReadInputTokens: 70,
          },
        },
      },
      sessionInfo,
    );

    // Claude's hit rate: reads over reads + writes + uncached input, 70 / 100 for the request and
    // 90 / 150 for the session. Over reads + writes alone they would be 88% and 90%.
    expect(renderWidget({ type: "cache" }, ctx)).toBe("Cache 70% (r 70, w 10)");
    expect(renderWidget({ type: "cache", format: "hit_rate" }, ctx)).toBe("Cache hit 70%");
    expect(renderWidget({ type: "cache", format: "read" }, ctx)).toBe("Cache read 70");
    expect(renderWidget({ type: "cache", format: "write" }, ctx)).toBe("Cache write 10 (10%)");
    expect(renderWidget({ type: "cache", scope: "session" }, ctx)).toBe("Cache 60% (r 90, w 10)");
    expect(renderWidget({ type: "cache", scope: "session", format: "hit_rate" }, ctx)).toBe(
      "Cache hit 60%",
    );

    const defaults = spanStyles(renderWidgetSpans({ type: "cache" }, ctx));
    const overridden = spanStyles(renderWidgetSpans({ type: "cache", fg: "#ff0000" }, ctx));
    expect(defaults[0]?.fg).toEqual(ctx.config.theme.detail);
    expect(overridden[0]?.fg).toEqual(parseColor("#ff0000"));
  });

  test("session cache shows Claude's stated hit_ratio over the transcript figure", () => {
    const sessionInfo = emptySessionInfo();
    sessionInfo.tokens = {
      inputTokens: 50,
      outputTokens: 5,
      cacheCreationTokens: 10,
      cacheReadTokens: 90,
    };
    const payload: HudSnapshot = {
      contextWindow: {
        currentUsage: { inputTokens: 20, cacheCreationInputTokens: 10, cacheReadInputTokens: 70 },
      },
      promptCache: { hitRatio: 0.91 },
    };
    const ctx = createContext(payload, sessionInfo);

    // Session scope prefers Claude's 91% over the transcript's 60%.
    expect(renderWidget({ type: "cache", scope: "session" }, ctx)).toBe("Cache 91% (r 90, w 10)");
    expect(renderWidget({ type: "cache", scope: "session", format: "hit_rate" }, ctx)).toBe(
      "Cache hit 91%",
    );
    // Request scope never reads the session figure: still 70 / 100.
    expect(renderWidget({ type: "cache" }, ctx)).toBe("Cache 70% (r 70, w 10)");
    expect(renderWidget({ type: "cache", format: "hit_rate" }, ctx)).toBe("Cache hit 70%");

    // Before the transcript scan catches up, hit_rate already has Claude's figure; summary still
    // needs the scan's token counts.
    const unscanned = createContext(payload);
    expect(renderWidget({ type: "cache", scope: "session", format: "hit_rate" }, unscanned)).toBe(
      "Cache hit 91%",
    );
    expect(renderWidget({ type: "cache", scope: "session" }, unscanned)).toBe("");

    // A stated ratio of zero is a reading, not an absence.
    const cold = createContext({ promptCache: { hitRatio: 0 } });
    expect(renderWidget({ type: "cache", scope: "session", format: "hit_rate" }, cold)).toBe(
      "Cache hit 0%",
    );
  });

  test("cache is empty only when there is no input at all", () => {
    const uncachedOnly = usage(20);
    expect(renderWidget({ type: "cache" }, uncachedOnly)).toBe("Cache 0% (r 0, w 0)");
    expect(renderWidget({ type: "cache", format: "hit_rate" }, uncachedOnly)).toBe("Cache hit 0%");

    const none = usage(0);
    for (const format of ["summary", "hit_rate", "read", "write"]) {
      expect(renderWidget({ type: "cache", format }, none), format).toBe("");
    }
  });

  test("cache fails silent when its source is absent or invalid", () => {
    expect(
      renderWidget(
        { type: "cache" },
        createContext({ contextWindow: { currentUsage: undefined } }),
      ),
    ).toBe("");
  });

  test("adds the 200K+ flag only when Claude reports it, and leaves the Vim mode to vim", () => {
    expect(renderWidget({ type: "flags" }, createContext(populatedPayload))).toBe(
      "FAST │ THINKING │ 200K+",
    );
    expect(renderWidget({ type: "flags" }, createContext({ exceeds200kTokens: false }))).toBe("");
    expect(renderWidget({ type: "flags" }, createContext({ vim: { mode: "insert" } }))).toBe("");
  });

  test("vim renders the Vim mode unbracketed, and nothing when the mode is absent", () => {
    expect(renderWidget({ type: "vim" }, createContext(populatedPayload))).toBe("VIM: insert");
    expect(renderWidget({ type: "vim" }, createContext({ vim: { mode: "VISUAL LINE" } }))).toBe(
      "VIM: VISUAL LINE",
    );
    expect(renderWidget({ type: "vim" }, createContext({}))).toBe("");
    expect(renderWidget({ type: "vim" }, createContext({ vim: { mode: "" } }))).toBe("");
  });

  test("vim strips control sequences from the mode", () => {
    expect(
      renderWidget({ type: "vim" }, createContext({ vim: { mode: "NOR\u001b[31mMAL\u0007" } })),
    ).toBe("VIM: NORMAL");
  });

  test("uses a todos icon distinct from the tools icon", () => {
    const activity = emptyActivity();
    activity.tools = [
      {
        id: "read",
        name: "Read",
        status: "running",
        startTime: new Date("2026-08-08T12:00:00.000Z"),
      },
    ];
    activity.todos = [{ content: "Implement payload widgets", status: "in_progress" }];
    const ctx = createContext({}, undefined, activity);
    // This case is about the pack's glyphs, so it puts the default pack back over the empty one
    // the shared context uses.
    ctx.config.theme.icons = defaultConfig().theme.icons;

    expect(ctx.config.theme.icons.todos).not.toBe(ctx.config.theme.icons.tasks);
    expect(renderWidget({ type: "tools" }, ctx)).toStartWith(ctx.config.theme.icons.tasks);
    expect(renderWidget({ type: "todos" }, ctx)).toStartWith(ctx.config.theme.icons.todos);
  });
});

function repoContext(repo: { host?: string; owner?: string; name?: string }): WidgetRenderContext {
  const ctx = createContext({ workspace: { repo } });
  ctx.config.color = true;
  return ctx;
}

describe("repo hyperlink", () => {
  const ESC = "\x1b";
  const link = (url: string, label: string) => `${ESC}]8;;${url}${ESC}\\${label}${ESC}]8;;${ESC}\\`;

  test("links both formats to https://<host>/<owner>/<name>", () => {
    const ctx = repoContext({ host: "github.com", owner: "o", name: "n" });

    expect(plain(renderWidgetSpans({ type: "repo", hyperlink: true }, ctx))).toBe(
      link("https://github.com/o/n", "o/n"),
    );
    expect(plain(renderWidgetSpans({ type: "repo", format: "long", hyperlink: true }, ctx))).toBe(
      link("https://github.com/o/n", "github.com/o/n"),
    );
  });

  test("keeps a GitLab subgroup owner's slashes as path separators in the link", () => {
    const ctx = repoContext({ host: "gitlab.com", owner: "g/sub", name: "n" });

    expect(plain(renderWidgetSpans({ type: "repo", hyperlink: true }, ctx))).toBe(
      link("https://gitlab.com/g/sub/n", "g/sub/n"),
    );
  });

  test("percent-encodes each path segment on its own", () => {
    const ctx = repoContext({ host: "forge.test", owner: "a b/c#d", name: "e?f" });

    expect(linkTargets(renderWidget({ type: "repo", hyperlink: true }, ctx))).toEqual([
      "https://forge.test/a%20b/c%23d/e%3Ff",
    ]);
  });

  test("renders plain text when the host is absent, colour is off, or the option is left out", () => {
    const hostless = repoContext({ owner: "o", name: "n" });
    expect(renderWidgetSpans({ type: "repo", hyperlink: true }, hostless)).toEqual(
      renderWidgetSpans({ type: "repo" }, hostless),
    );
    expect(plain(renderWidgetSpans({ type: "repo", hyperlink: true }, hostless))).toBe("o/n");

    const colourless = repoContext({ host: "github.com", owner: "o", name: "n" });
    colourless.config.color = false;
    expect(plain(renderWidgetSpans({ type: "repo", hyperlink: true }, colourless))).toBe("o/n");

    const linkable = repoContext({ host: "github.com", owner: "o", name: "n" });
    for (const format of [undefined, "long"]) {
      const unset = renderWidget({ type: "repo", format }, linkable);
      expect(renderWidget({ type: "repo", format, hyperlink: false }, linkable)).toBe(unset);
      expect(unset).not.toContain(ESC + "]");
    }
    expect(plain(renderWidgetSpans({ type: "repo" }, linkable))).toBe("o/n");
  });

  test.each([
    [
      "ESC and an OSC 8 payload in host",
      { host: `github.com${ESC}]8;;https://evil.test${ESC}\\`, owner: "o", name: "n" },
    ],
    ["BEL and newline in owner", { host: "github.com", owner: "o\x07\n", name: "n" }],
    ["C1 CSI and OSC in name", { host: "github.com", owner: "o", name: "\x9bn\x9d" }],
  ])("strips %s before either the link or its text sees it", (_, repo) => {
    expect(plain(renderWidgetSpans({ type: "repo", hyperlink: true }, repoContext(repo)))).toBe(
      link("https://github.com/o/n", "o/n"),
    );
  });

  test.each([
    ["a host with a path", { host: "evil.test/x", owner: "o", name: "n" }],
    ["a host with credentials", { host: "user@evil.test", owner: "o", name: "n" }],
    ["a host with a query", { host: "a.test?q", owner: "o", name: "n" }],
    ["a dot-dot owner segment", { host: "github.com", owner: "../evil", name: "n" }],
    ["an empty owner segment", { host: "github.com", owner: "o//p", name: "n" }],
  ])("renders %s as plain text", (_, repo) => {
    const ctx = repoContext(repo);

    expect(renderWidget({ type: "repo", hyperlink: true }, ctx)).toBe(
      renderWidget({ type: "repo" }, ctx),
    );
  });

  // A lone surrogate survives JSON parsing, provider normalization and display sanitization, and
  // `encodeURIComponent` throws on it. The link is refused, so the line still renders.
  test.each([
    ["name", { host: "github.com", owner: "acme", name: "w\ud800" }, "acme/w\ud800"],
    ["owner", { host: "github.com", owner: "a\udc00", name: "widget" }, "a\udc00/widget"],
    ["host", { host: "git\ud800hub.com", owner: "acme", name: "widget" }, "acme/widget"],
  ])(
    "renders a %s holding a lone surrogate as plain text through the provider render",
    async (_, repo, shown) => {
      const fixture = documentedPayload("claude") as Record<string, Record<string, unknown>>;
      const config = {
        ...defaultConfig(),
        color: true,
        lines: [[{ type: "repo", hyperlink: true }]],
      };

      const rendered = await renderHud(
        { ...fixture, workspace: { ...fixture.workspace, repo } },
        config,
        {
          agent: "claude",
          runtime: new MockPlatformRuntime({ env: { AGENT_STATUSBAR_COLUMNS: "120" } }),
        },
      );

      expect(strip(rendered)).toBe(shown);
      expect(linkTargets(rendered)).toEqual([]);
    },
  );
});

function renderModel(planTier: string): Promise<string> {
  return new ProviderRegistry({ runtime: new MockPlatformRuntime() }).render({
    input: JSON.stringify({
      product: "antigravity",
      model: { display_name: "3.7 Flash" },
      plan_tier: planTier,
    }),
    configSource: tomlSource({
      color: false,
      theme: { icons: "none" },
      layout: { lines: [["model"]] },
    }),
  });
}

describe("model badge and execution mode label", () => {
  test("model badge names the plan tier after the one middle-dot separator", async () => {
    expect(await renderModel("Google AI Pro")).toContain("· Pro");
    expect(await renderModel("Enterprise")).toContain("· Enterprise");
    expect(await renderModel("Free")).toContain("· Free");
    expect(await renderModel("")).not.toContain("·");
    expect(await renderModel("")).not.toContain("Plan ?");
    expect(await renderModel("Google AI Pro")).not.toContain("Free");
  });

  test("executionModeLabel names Claude's permission modes and Antigravity's cycle modes", () => {
    expect(executionModeLabel("bypassPermissions")).toBe("Bypass");
    expect(executionModeLabel("auto")).toBe("Auto");
    expect(executionModeLabel("plan")).toBe("Plan");
    expect(executionModeLabel("accept-edits")).toBe("Accept-Edits");
  });

  test("model badge does not echo terminal escapes from the plan tier", async () => {
    const hostile = "\x1b[31mPro\x1b]0;pwned\x07\x1b[2J";

    const output = await renderModel(hostile);
    expect(output).not.toContain("\x1b");
    expect(output).not.toContain("pwned");
    expect(output).toContain("Pro");

    expect(await renderModel("Pro\nFree\r\t")).not.toMatch(/[\n\r\t]/);
    const long = await renderModel("U".repeat(500));
    expect(long).toContain(`· ${"U".repeat(24)}`);
    expect(long).not.toContain("U".repeat(25));
  });
});
