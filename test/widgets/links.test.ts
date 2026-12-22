import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../../src/config/cascade";
import type { WidgetDescriptor } from "../../src/config/types";
import type { HudSnapshot } from "../../src/providers/snapshot";
import { renderWidget, renderWidgetSpans } from "../../src/widgets/catalog";
import type { WidgetRenderContext } from "../../src/widgets/types";
import { strip } from "../../src/text/ansi";
import { BRANCH_NAME_MAX_COLUMNS } from "../../src/workspace/gitInfo";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { linkTargets, paint, plain } from "../helpers/ansi";
import { makeWidgetCtx } from "../helpers/widgetContext";

const snapshot: HudSnapshot = {
  pr: { number: 42, reviewState: "approved", url: "https://github.com/o/r/pull/42" },
  workspace: {
    repo: { host: "github.com", owner: "o", name: "r" },
    addedDirs: ["/work/one"],
  },
};

function linkContext(
  options: {
    color?: boolean;
    forceHyperlink?: string;
    snapshot?: HudSnapshot;
    branch?: string;
  } = {},
): WidgetRenderContext {
  const config = defaultConfig();
  config.color = options.color ?? true;
  const runtime = new MockPlatformRuntime();
  runtime.setEnv("FORCE_HYPERLINK", options.forceHyperlink);
  return makeWidgetCtx({
    snapshot: options.snapshot ?? snapshot,
    config,
    runtime,
    readings: { gitBranch: options.branch ?? "main" },
    cwd: "/work/project",
  });
}

const linkWidgets: Array<[string, WidgetDescriptor, string]> = [
  ["pr", { type: "pr", format: "hyperlink" }, "https://github.com/o/r/pull/42"],
  ["repo", { type: "repo", hyperlink: true }, "https://github.com/o/r"],
  ["added_dirs", { type: "added_dirs", hyperlink: true }, "file:///work/one"],
  ["cwd", { type: "cwd", format: "hyperlink" }, "file:///work/project"],
];

const forceValues: Array<[string, boolean]> = [
  ["", true],
  ["  ", true],
  ["1", true],
  ["true", true],
  ["0", false],
  ["00", false],
  ["false", false],
  ["no", false],
  ["off", false],
  [" Off ", false],
];

// linksEnabled parses FORCE_HYPERLINK once for every widget: the pr widget takes the whole table,
// and each other widget the numeric disabling spelling, which is what shows it is wired in.
describe("FORCE_HYPERLINK gate", () => {
  for (const [name, widget, target] of linkWidgets) {
    const values = name === "pr" ? forceValues : forceValues.filter(([force]) => force === "0");
    test.each(values)(`${name} with FORCE_HYPERLINK=%p links: %p`, (force, links) => {
      const rendered = renderWidget(widget, linkContext({ forceHyperlink: force }));
      expect(linkTargets(rendered)).toEqual(links ? [target] : []);
      if (!links) {
        expect(rendered).not.toContain("\x1b]8;");
      }
    });
  }

  test("pr stays unlinked with colour off even under FORCE_HYPERLINK=1", () => {
    const rendered = renderWidget(
      { type: "pr", format: "hyperlink" },
      linkContext({ color: false, forceHyperlink: "1" }),
    );
    expect(rendered).not.toContain("\x1b]8;");
  });
});

const repoAt = (host: string): HudSnapshot => ({
  workspace: { repo: { host, owner: "o", name: "r" } },
});

function branchContext(
  repoSnapshot: HudSnapshot,
  branch = "feature/x",
  forceHyperlink?: string,
): WidgetRenderContext {
  return linkContext({ snapshot: repoSnapshot, branch, forceHyperlink });
}

describe("git branch hyperlink", () => {
  // src/workspace/gitInfo.ts cuts the branch reading at this cap, so a branch that wide may be a prefix.
  const atCap = `renovate/${"x".repeat(BRANCH_NAME_MAX_COLUMNS - "renovate/".length)}`;
  // A 2-column cluster the cut stopped before leaves a reading one column under the cap.
  const wideCut = `renovate/${"x".repeat(68)}界`;
  const branchLink: WidgetDescriptor = { type: "git", hyperlink: true, dirty: false };

  test.each([
    ["github.com", "https://github.com/o/r/tree/feature/x"],
    ["GitHub.com", "https://github.com/o/r/tree/feature/x"],
    ["gitlab.com", "https://gitlab.com/o/r/-/tree/feature/x"],
    ["gitlab.example.org", "https://gitlab.example.org/o/r/-/tree/feature/x"],
    ["bitbucket.org", "https://bitbucket.org/o/r/src/feature/x"],
  ])("links the branch on %s to %s", (host, url) => {
    const ctx = branchContext(repoAt(host));
    const rendered = renderWidget(branchLink, ctx);
    expect(linkTargets(rendered)).toEqual([url]);
    expect(rendered).toContain(`\x1b]8;;${url}\x1b\\feature/x\x1b]8;;\x1b\\`);
  });

  test("keeps the glyph, the dirty marker and the stats outside the link", () => {
    const ctx = branchContext(repoAt("github.com"));
    ctx.readings.gitStatus = {
      isDirty: true,
      ahead: 1,
      behind: 0,
      stats: { modified: 0, added: 0, deleted: 0, untracked: 0 },
    };
    const widget: WidgetDescriptor = { type: "git", hyperlink: true, stats: "ahead_behind" };
    const glyph = ctx.config.theme.icons.git;
    const spans = renderWidgetSpans(widget, ctx);
    expect(plain(spans)).toBe(
      `${glyph}\x1b]8;;https://github.com/o/r/tree/feature/x\x1b\\feature/x\x1b]8;;\x1b\\* ↑1 ↓0`,
    );
  });

  test.each([
    ["an unknown host", repoAt("git.example.org"), "feature/x", undefined],
    ["a host that only contains gitlab", repoAt("mygitlab.example.org"), "feature/x", undefined],
    ["a host whose last label is gitlab", repoAt("example.gitlab"), "feature/x", undefined],
    ["a branch at the column cap", repoAt("github.com"), atCap, undefined],
    [
      "a branch one column under the cap ending in a wide cluster",
      repoAt("github.com"),
      wideCut,
      undefined,
    ],
    ["a missing repo", {}, "feature/x", undefined],
    [
      "a repo without an owner",
      { workspace: { repo: { host: "github.com", name: "r" } } },
      "feature/x",
      undefined,
    ],
    ["a `..` segment", repoAt("github.com"), "feature/../main", undefined],
    ["an empty segment", repoAt("github.com"), "feature//x", undefined],
    ["a lone surrogate", repoAt("github.com"), "feat/a\ud800b", undefined],
    ["FORCE_HYPERLINK=0", repoAt("github.com"), "feature/x", "0"],
  ] as Array<[string, HudSnapshot, string, string | undefined]>)(
    "renders exactly the unlinked widget for %s",
    (_, repoSnapshot, branch, force) => {
      const ctx = branchContext(repoSnapshot, branch, force);
      const linked = renderWidget(branchLink, ctx);
      expect(linked).not.toContain("\x1b]8;");
      expect(linked).toBe(renderWidget({ type: "git", dirty: false }, ctx));
    },
  );

  test("renders exactly the unlinked widget with colour off or the option unset", () => {
    const colourless = linkContext({
      color: false,
      snapshot: repoAt("github.com"),
      branch: "feature/x",
    });
    expect(renderWidget(branchLink, colourless)).toBe(
      renderWidget({ type: "git", dirty: false }, colourless),
    );
    const ctx = branchContext(repoAt("github.com"));
    const unset = renderWidget({ type: "git", dirty: false }, ctx);
    expect(unset).not.toContain("\x1b]8;");
    expect(renderWidget({ type: "git", dirty: false, hyperlink: false }, ctx)).toBe(unset);
  });

  test("percent-encodes each branch segment on its own", () => {
    const ctx = branchContext(repoAt("github.com"), "feat/a b#1");
    expect(linkTargets(renderWidget(branchLink, ctx))).toEqual([
      "https://github.com/o/r/tree/feat/a%20b%231",
    ]);
  });

  test("links a branch two columns under the cap", () => {
    const branch = atCap.slice(2);
    const ctx = branchContext(repoAt("github.com"), branch);
    expect(linkTargets(renderWidget(branchLink, ctx))).toEqual([
      `https://github.com/o/r/tree/${branch}`,
    ]);
  });

  test("shows the same cells with linking on and off", () => {
    const ctx = branchContext(repoAt("github.com"), "feat/a b#1");
    const linked = renderWidget(branchLink, ctx);
    const unlinked = renderWidget({ type: "git", dirty: false }, ctx);
    expect(linkTargets(linked)).toHaveLength(1);
    expect(paint(linked)).toEqual(paint(unlinked));
    expect(strip(linked)).toBe(strip(unlinked));
  });
});

describe("cwd hyperlink safety and separators", () => {
  test("does not emit OSC 8 for paths with control characters or lone surrogates", () => {
    const config = defaultConfig();
    config.color = true;
    const withControl = renderWidget(
      { type: "cwd", format: "hyperlink" },
      makeWidgetCtx({ config, cwd: "/work/pro\u0007ject" }),
    );
    expect(withControl).not.toContain("\x1b]8;");
    expect(strip(withControl)).toContain("project");

    const withSurrogate = renderWidget(
      { type: "cwd", format: "hyperlink" },
      makeWidgetCtx({ config, cwd: "/work/a\ud800b" }),
    );
    expect(withSurrogate).not.toContain("\x1b]8;");
  });

  test("keeps a backslash inside the directory name that holds it", () => {
    const config = defaultConfig();
    config.color = false;
    const ctx = makeWidgetCtx({ config, cwd: "/work/a\\b" });
    expect(renderWidget({ type: "cwd" }, ctx)).toEndWith("a\\b");
    expect(renderWidget({ type: "cwd", style: "fish" }, ctx)).toEndWith("w/a\\b");
  });
});
