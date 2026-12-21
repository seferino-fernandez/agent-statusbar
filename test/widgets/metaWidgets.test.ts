import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "bun:test";
import type { AuthInfo } from "../../src/providers/auth";
import { strip } from "../../src/text/ansi";
import { parseColor } from "../../src/text/color";
import type { Color } from "../../src/text/color";
import { defaultConfig } from "../../src/config/cascade";
import type { HudSnapshot } from "../../src/providers/snapshot";
import { emptySessionInfo } from "../../src/session/types";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { renderWidget, renderWidgetSpans } from "../../src/widgets/catalog";
import type { WidgetRenderContext } from "../../src/widgets/types";
import type { WidgetDescriptor } from "../../src/config/types";
import { formatAuthSegment } from "../../src/widgets/catalog/auth";
import { serialize, truncateSpans } from "../../src/text/styled";
import type { StyledText } from "../../src/text/styled";
import { hudLine } from "../helpers/compose";
import { linkTargets, plain, spanStyles } from "../helpers/ansi";
import { makeWidgetCtx } from "../helpers/widgetContext";

function createContext(snapshot: HudSnapshot): WidgetRenderContext {
  const config = defaultConfig();
  config.color = false;
  return makeWidgetCtx({
    snapshot,
    config,
    readings: { gitBranch: "main" },
    cwd: snapshot.workspace?.currentDir || snapshot.cwd || "",
  });
}

describe("meta widget rendering", () => {
  test("renders payload-backed metadata on one line", () => {
    const payload = {
      version: "v2.1.225",
      outputStyle: { name: "verbose" },
      workspace: {
        addedDirs: ["/workspace/packages/one", "C:\\workspace\\packages\\two"],
      },
    } as HudSnapshot;
    const ctx = createContext(payload);

    expect(renderWidget({ type: "version" }, ctx)).toBe("v2.1.225");
    expect(renderWidget({ type: "output_style" }, ctx)).toBe("verbose");
    expect(renderWidget({ type: "added_dirs" }, ctx)).toBe("Added dirs: one, two");
    expect(renderWidget({ type: "added_dirs" }, ctx)).not.toContain("\n");
  });

  test("renders added-dir overflow as a count", () => {
    const payload = {
      workspace: {
        addedDirs: ["/one", "/two", "/three", "/four", "/five", "/six"],
      },
    } as HudSnapshot;

    expect(renderWidget({ type: "added_dirs" }, createContext(payload))).toBe(
      "Added dirs: one, two, three, four, five, +1 more",
    );
  });

  test("caps a long added-dir name at 24 columns without splitting a grapheme cluster", () => {
    const payload = {
      workspace: { addedDirs: [`/w/${"项".repeat(20)}`, `/w/${"👍🏽".repeat(20)}`] },
    } as HudSnapshot;

    expect(renderWidget({ type: "added_dirs" }, createContext(payload))).toBe(
      `Added dirs: ${"项".repeat(11)}…, ${"👍🏽".repeat(11)}…`,
    );
  });

  test("returns empty for absent metadata and the default output style", () => {
    const ctx = createContext({});
    expect(renderWidget({ type: "version" }, ctx)).toBe("");
    expect(renderWidget({ type: "output_style" }, ctx)).toBe("");
    expect(renderWidget({ type: "added_dirs" }, ctx)).toBe("");
    expect(
      renderWidget(
        { type: "output_style" },
        createContext({
          outputStyle: { name: "default" },
        }),
      ),
    ).toBe("");
  });
});

function linkingContext(addedDirs: Array<string>): WidgetRenderContext {
  const ctx = createContext({ workspace: { addedDirs } });
  ctx.config.color = true;
  return ctx;
}

describe("added_dirs hyperlink", () => {
  const ESC = "\x1b";
  const link = (dir: string, label: string) =>
    `${ESC}]8;;${pathToFileURL(path.resolve(dir)).href}${ESC}\\${label}${ESC}]8;;${ESC}\\`;

  test("wraps each entry in its own file:// link, leaving the title, separators and count outside", () => {
    const dirs = ["/one", "/work/a space/two", "/tmp/#hash%/three", "/four", "/five", "/six"];
    const rendered = plain(
      renderWidgetSpans({ type: "added_dirs", hyperlink: true }, linkingContext(dirs)),
    );

    expect(rendered).toBe(
      `Added dirs: ${link("/one", "one")}, ${link("/work/a space/two", "two")}, ${link("/tmp/#hash%/three", "three")}, ${link("/four", "four")}, ${link("/five", "five")}, +1 more`,
    );
    expect(linkTargets(rendered)).toContain("file:///work/a%20space/two");
    expect(linkTargets(rendered)).toContain("file:///tmp/%23hash%25/three");
  });

  test("renders unchanged when colour is off or the option is left out", () => {
    const dirs = ["/workspace/packages/one", "/workspace/packages/two"];
    const ctx = linkingContext(dirs);
    const unset = renderWidget({ type: "added_dirs" }, ctx);

    expect(unset).not.toContain(`${ESC}]`);
    expect(plain(renderWidgetSpans({ type: "added_dirs" }, ctx))).toBe("Added dirs: one, two");
    expect(renderWidget({ type: "added_dirs", hyperlink: false }, ctx)).toBe(unset);

    ctx.config.color = false;
    expect(renderWidget({ type: "added_dirs", hyperlink: true }, ctx)).toBe("Added dirs: one, two");
  });

  test("leaves a relative or Windows path unlinked", () => {
    const rendered = plain(
      renderWidgetSpans(
        { type: "added_dirs", hyperlink: true },
        linkingContext(["relative/one", "C:\\work\\two", "/three"]),
      ),
    );

    expect(rendered).toBe(`Added dirs: one, two, ${link("/three", "three")}`);
  });

  test.each([
    // The basename split treats the ST's backslash as a separator, so only "il" survives.
    ["an OSC 8 payload", `/work/ev${ESC}]8;;https://evil.test${ESC}\\il`, "il"],
    ["BEL", "/work/b\x07ell", "bell"],
    // `pathToFileURL` would encode the surrogate as U+FFFD, a different path from the label's.
    ["a lone surrogate", "/tmp/a\ud800b", "a\ud800b"],
  ])("shows a path carrying %s sanitized and unlinked", (_, dir, shown) => {
    const rendered = plain(
      renderWidgetSpans({ type: "added_dirs", hyperlink: true }, linkingContext([dir, "/safe"])),
    );

    expect(rendered).toBe(`Added dirs: ${shown}, ${link("/safe", "safe")}`);
  });

  test("closes every link it opens when cut by truncateSpans or truncated by the compositor", () => {
    const ctx = linkingContext(["/a/one", "/b/two"]);
    const spans = renderWidgetSpans({ type: "added_dirs", hyperlink: true }, ctx);
    const label = "Added dirs: one, two";

    for (let columns = 1; columns < label.length; columns++) {
      const cut = serialize(truncateSpans(spans, columns), true);
      expect(linkTargets(cut), `cut to ${columns}`).toEqual([]);
      expect(cut).toContain(label.slice(0, columns));
    }
    expect(
      linkTargets(hudLine([{ type: "added_dirs", hyperlink: true }], ctx, label.length)),
    ).toEqual(["file:///a/one", "file:///b/two"]);
    // The last surviving cell is cut to the budget and ends with an ellipsis; no link stays open.
    const cutLine = hudLine([{ type: "added_dirs", hyperlink: true }], ctx, label.length - 1);
    expect(linkTargets(cutLine)).toEqual([]);
    expect(strip(cutLine)).toBe("Added dirs: one, t…");
  });
});

// A join between two facts is the detail tier's, not the widget's foreground,
// so `cost` and `flags` are judged by the facts they draw.
const facts = (spans: StyledText): StyledText => spans.filter((span) => span.kind !== "join");

describe("plain-widget span defaults", () => {
  test("lets descriptor foreground override every fixed or state-dependent default", () => {
    const runtime = new MockPlatformRuntime();
    const session = {
      ...emptySessionInfo(),
      sessionName: "transcript-session",
      compactions: 2,
      outputTokensPerSec: 42.5,
    };
    const config = defaultConfig();
    const ctx = makeWidgetCtx({
      runtime,
      config,
      cwd: "/workspace/project",
      now: new Date("2026-08-08T12:34:00.000Z"),
      snapshot: {
        version: "v2.1.225",
        outputStyle: { name: "verbose" },
        workspace: {
          addedDirs: ["/workspace/extra"],
          repo: { host: "forge.example", owner: "acme", name: "widget" },
        },
        agent: { name: "reviewer" },
        worktree: { name: "feature", originalBranch: "main" },
        sessionName: "payload-session",
        cost: { totalCostUsd: 1.25, totalDurationMs: 1000 },
        fastMode: true,
        vim: { mode: "NORMAL" },
        pr: { number: 42, reviewState: "approved" },
      },
      readings: {
        gitBranch: "main",
        session,
        sessionMeta: session,
        account: { method: "API Key" },
      },
    });

    const cases: ReadonlyArray<[WidgetDescriptor, Color]> = [
      [{ type: "added_dirs" }, config.theme.detail],
      [{ type: "agent_name" }, config.theme.detail],
      [{ type: "auth" }, config.theme.detail],
      [{ type: "output_style" }, config.theme.detail],
      [{ type: "repo" }, config.theme.detail],
      [{ type: "version" }, config.theme.detail],
      [{ type: "worktree" }, config.theme.git_branch],
      [{ type: "session_name" }, config.theme.detail],
      [{ type: "compactions" }, config.theme.detail],
      [{ type: "cost" }, config.theme.detail],
      [{ type: "cwd", icon: false }, config.theme.cwd],
      [{ type: "flags" }, config.theme.execution_mode],
      [{ type: "git" }, config.theme.git_branch],
      [{ type: "text", template: "hello" }, config.theme.detail],
      [{ type: "time" }, config.theme.detail],
      [{ type: "token_speed" }, config.theme.detail],
      [{ type: "pr" }, config.palette.success],
      [{ type: "vim" }, config.theme.execution_mode],
    ];

    for (const [descriptor, expectedDefault] of cases) {
      const defaultSpans = facts(renderWidgetSpans(descriptor, ctx));
      expect(plain(defaultSpans), descriptor.type).not.toBe("");
      expect(spanStyles(defaultSpans), descriptor.type).toEqual(
        defaultSpans.map(() => ({ fg: expectedDefault })),
      );

      const overrideSpans = facts(renderWidgetSpans({ ...descriptor, fg: "#010203" }, ctx));
      expect(spanStyles(overrideSpans), descriptor.type).toEqual(
        overrideSpans.map(() => ({ fg: parseColor("#010203") })),
      );
    }
  });
});

describe("auth widget formatting", () => {
  test("formats plan, tier, and the already-truncated email in reference order", () => {
    const info: AuthInfo = {
      plan: "Claude Max",
      tier: "20x",
      displayEmail: "sefe…",
    };
    expect(formatAuthSegment(info)).toBe("Claude Max 20x · sefe…");
  });

  test("includes API-key authentication without an identity", () => {
    expect(formatAuthSegment({ method: "API Key" })).toBe("API Key");
  });

  test("truncates a display-name fallback and guards empty auth data", () => {
    expect(formatAuthSegment({ displayName: "123456789" })).toBe("123456789");
    expect(formatAuthSegment({ displayName: "1234567890" })).toBe("12345678…");
    expect(formatAuthSegment(null)).toBe("");
    expect(formatAuthSegment({})).toBe("");
  });

  test("caps a display name at nine columns without splitting a wide character or a ZWJ emoji", () => {
    // Eight CJK characters are sixteen columns; four of them and the ellipsis are nine.
    expect(formatAuthSegment({ displayName: "项目目录测试文件" })).toBe("项目目录…");
    expect(formatAuthSegment({ displayName: "abcdefg👨‍👩‍👧‍👦xyz" })).toBe("abcdefg…");
    expect(formatAuthSegment({ displayName: "abcdefg👨‍👩‍👧‍👦" })).toBe("abcdefg👨‍👩‍👧‍👦");
  });
});

describe("auth widget reading", () => {
  test("draws only the account reading (its declared need is pinned in widgetNeeds.test.ts)", () => {
    // The runtime holds a Claude account and an API key. The widget reads neither: on Antigravity
    // that would be another agent's identity, so the account reading is its only source.
    const runtime = new MockPlatformRuntime({ env: { ANTHROPIC_API_KEY: "test-key" } });
    runtime.writeFileSync(
      `${runtime.homedir()}/.claude.json`,
      JSON.stringify({
        oauthAccount: {
          emailAddress: "yukinoshita@example.com",
          organizationType: "claude_max",
          organizationRateLimitTier: "default_claude_max_20x",
        },
      }),
    );
    const config = defaultConfig();
    config.color = false;

    expect(renderWidget({ type: "auth" }, makeWidgetCtx({ runtime, config }))).toBe("");
    const account: AuthInfo = { plan: "Pro", email: "user@example.test", displayEmail: "user" };
    expect(
      renderWidget({ type: "auth" }, makeWidgetCtx({ runtime, config, readings: { account } })),
    ).toBe("Pro · user");
    expect(
      renderWidget(
        { type: "auth" },
        makeWidgetCtx({ runtime, config, readings: { account: { method: "API Key" } } }),
      ),
    ).toBe("API Key");
  });
});
