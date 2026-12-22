import { describe, expect, test } from "bun:test";
import path from "node:path";
import { parseColor } from "../../src/text/color";
import { defaultConfig } from "../../src/config/cascade";
import type { HudSnapshot } from "../../src/providers/snapshot";
import { getWidgetRenderer, renderWidget, renderWidgetSpans } from "../../src/widgets/catalog";
import type { WidgetRenderContext } from "../../src/widgets/types";
import { ICON_PACKS } from "../../src/themes/icons";
import { validateRows } from "../helpers/config";
import { makeWidgetCtx, withoutIcons } from "../helpers/widgetContext";
import { plain, spanStyles } from "../helpers/ansi";
import { publishGitStatus } from "../helpers/readings";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { renderHud } from "../helpers/providerRegistry";

const gitStatusOf = (
  counts: { ahead?: number; behind?: number } = {},
  stats: { modified?: number; added?: number; deleted?: number } = {},
) => ({
  isDirty: false,
  ahead: counts.ahead ?? 0,
  behind: counts.behind ?? 0,
  stats: { modified: 0, added: 0, deleted: 0, untracked: 0, ...stats },
});

describe("WidgetRegistry and renderWidget", () => {
  const mockPayload: HudSnapshot = {
    cwd: "/Users/dev/my-project",
    model: {
      id: "gemini-3.5-flash-medium",
      displayName: "Gemini 3.5 Flash",
    },
    workspace: {
      currentDir: "/Users/dev/my-project",
      projectDir: "/Users/dev/my-project",
    },
    contextWindow: {
      totalInputTokens: 250_000,
      contextWindowSize: 1_000_000,
      usedPercentage: 25.5,
      remainingPercentage: 74.5,
    },
    modelLabel: "Gemini 3.5 Flash",
    modelQualifier: { kind: "tier", value: "Google AI Pro" },
    stateLabel: "Idle",
    contextPercent: 25.5,
    account: { planTier: "Google AI Pro" },
  };

  const mockContext: WidgetRenderContext = makeWidgetCtx({
    snapshot: mockPayload,
    config: defaultConfig(),
    readings: {
      gitBranch: "main",
      gitStatus: {
        isDirty: true,
        ahead: 0,
        behind: 0,
        stats: { modified: 1, added: 0, deleted: 0, untracked: 0 },
      },
    },
    cwd: "/Users/dev/my-project",
    now: new Date(),
  });

  test("renders model widget with custom style", () => {
    const spans = renderWidgetSpans({ type: "model", fg: "cyan", bold: true }, mockContext);
    // The badge is built from the snapshot, so this is the spelling the mock payload's `tier`
    // qualifier asks for.
    expect(plain(spans)).toContain("3.5 Flash");
    expect(spanStyles(spans)[0]).toEqual({ fg: parseColor("cyan"), bold: true });
    expect(spans[1]?.text).toBe(`${mockContext.config.theme.icons.pro}Pro`);
    expect(spanStyles(spans)[1]).toEqual({ fg: mockContext.config.theme.detail, bold: true });
  });

  test("renders both providers' model badges with and without one optional qualifier", () => {
    const config = { ...defaultConfig(), color: false };
    const antigravity = makeWidgetCtx({ ...mockContext, config });
    const claude = makeWidgetCtx({
      ...mockContext,
      config,
      snapshot: {
        ...mockPayload,
        modelLabel: "Claude Opus 4.6",
        modelQualifier: { kind: "effort", value: "high" },
      },
    });

    const gemini = "3.5 Flash";
    const opus = "Opus 4.6";
    expect(renderWidget({ type: "model" }, antigravity)).toBe(
      `${config.theme.icons.model}${gemini} · ${config.theme.icons.pro}Pro`,
    );
    expect(
      renderWidget(
        { type: "model" },
        { ...antigravity, snapshot: { ...mockPayload, modelQualifier: undefined } },
      ),
    ).toBe(`${config.theme.icons.model}${gemini}`);
    expect(renderWidget({ type: "model" }, claude)).toBe(
      `${config.theme.icons.model}${opus} · high`,
    );
    expect(
      renderWidget(
        { type: "model" },
        { ...claude, snapshot: { ...claude.snapshot, modelQualifier: undefined } },
      ),
    ).toBe(`${config.theme.icons.model}${opus}`);
  });

  test('prints the raw model id under `format = "full"`, and the display name without one', () => {
    const config = withoutIcons({ ...defaultConfig(), color: false });
    const snapshot: HudSnapshot = {
      ...mockPayload,
      model: { id: "claude-opus-4-6[1m]", displayName: "Claude Opus 4.6" },
      modelLabel: "Claude Opus 4.6",
      modelQualifier: { kind: "effort", value: "high" },
    };
    const ctx = makeWidgetCtx({ ...mockContext, config, snapshot });

    expect(renderWidget({ type: "model", format: "full" }, ctx)).toBe("claude-opus-4-6[1m] · high");
    expect(renderWidget({ type: "model" }, ctx)).toBe("Opus 4.6 · high");
    expect(
      renderWidget(
        { type: "model", format: "full" },
        { ...ctx, snapshot: { ...snapshot, model: undefined } },
      ),
    ).toBe("Claude Opus 4.6 · high");
  });

  test('falls back to the label under `format = "full"` when the id is blank or only control characters', () => {
    const config = withoutIcons({ ...defaultConfig(), color: false });
    const snapshot: HudSnapshot = {
      ...mockPayload,
      model: { id: "claude-opus-4-6", displayName: "Claude Opus 4.6" },
      modelLabel: "Claude Opus 4.6",
      modelQualifier: undefined,
    };
    const ctx = makeWidgetCtx({ ...mockContext, config, snapshot });
    const fullWithId = (id: string) =>
      renderWidget(
        { type: "model", format: "full" },
        { ...ctx, snapshot: { ...snapshot, model: { ...snapshot.model, id } } },
      );

    expect(fullWithId("claude-opus-4-6")).toBe("claude-opus-4-6");
    expect(fullWithId("  ")).toBe("Claude Opus 4.6");
    expect(fullWithId("\u001b[0m")).toBe("Claude Opus 4.6");
  });

  test("accepts only `full` as the model badge's `format`", () => {
    const full = validateRows([[{ type: "model", format: "full" }]]);
    expect(full.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);

    const short = validateRows([[{ type: "model", format: "short" }]]);
    expect(short.value).toBeNull();
    expect(short.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "presentation.widget.value.enum",
        path: "$.layout.lines[0][0].format",
      }),
    );
  });

  test("renders cwd widget with depth options", () => {
    expect(plain(renderWidgetSpans({ type: "cwd", depth: 1, icon: false }, mockContext))).toBe(
      "my-project",
    );
    expect(plain(renderWidgetSpans({ type: "cwd", depth: 2, icon: false }, mockContext))).toBe(
      "dev/my-project",
    );
  });

  // `style = "fish"` took one UTF-16 code unit of each parent segment, so a
  // dot-directory read as `.` and an emoji-led segment reached the terminal as half a surrogate.
  const fishCwd = (cwd: string) =>
    plain(
      renderWidgetSpans(
        { type: "cwd", style: "fish", icon: false },
        makeWidgetCtx({ ...mockContext, cwd }),
      ),
    );

  test("abbreviates a fish dot-directory parent to its dot and next grapheme", () => {
    expect(fishCwd("/Users/me/.config/nvim")).toBe("U/m/.c/nvim");
    expect(fishCwd("/Users/me/.🚀/src")).toBe("U/m/.🚀/src");
  });

  test("abbreviates a fish parent to its whole first grapheme cluster", () => {
    expect(fishCwd("/Users/me/🚀app/src")).toBe("U/m/🚀/src");
    expect(fishCwd("/Users/me/👩‍💻work/src")).toBe("U/m/👩‍💻/src");
    expect(fishCwd("/Users/me/🇯🇵docs/src")).toBe("U/m/🇯🇵/src");
  });

  test("abbreviates ASCII fish parents to their first character", () => {
    expect(fishCwd("/Users/dev/my-project")).toBe("U/d/my-project");
  });

  // The filesystem root has no segments and no basename, so an empty name from `cwdSegment`
  // would leave the cell drawing its glyph and nothing else.
  test("names the filesystem root as / with icons on and off, whatever the style or depth", () => {
    const snapshot: HudSnapshot = {
      ...mockPayload,
      cwd: "/",
      workspace: { currentDir: "/", projectDir: "/" },
    };
    const config = { ...defaultConfig(), color: false };
    const iconsOn = makeWidgetCtx({ ...mockContext, config, snapshot, cwd: "/" });
    const iconsOff = makeWidgetCtx({ ...iconsOn, config: withoutIcons(config) });
    const glyph = config.theme.icons.cwd;
    expect(glyph).not.toBe("");

    const widgets = [
      { type: "cwd" },
      { type: "cwd", style: "fish" },
      { type: "cwd", depth: 1 },
      { type: "cwd", depth: 3 },
      { type: "cwd", style: "fish", depth: 2 },
    ];
    for (const widget of widgets) {
      expect(renderWidget(widget, iconsOn)).toBe(`${glyph}/`);
      expect(renderWidget(widget, iconsOff)).toBe("/");
      expect(renderWidget({ ...widget, icon: false }, iconsOn)).toBe("/");
    }
  });

  // `dirty` decides per descriptor whether the marker is drawn. The needs
  // resolver reads it too, but only the renderer decides whether the marker is printed, so both
  // directions are asserted on rendered text: `true` and default agree, `false` is the only
  // spelling that drops the marker.
  test("prints the dirty marker unless the descriptor says not to", () => {
    expect(renderWidget({ type: "git" }, mockContext)).toContain("main*");
    expect(renderWidget({ type: "git", dirty: true }, mockContext)).toContain("main*");

    const suppressed = renderWidget({ type: "git", dirty: false }, mockContext);
    expect(suppressed).toContain("main");
    expect(suppressed).not.toContain("main*");
  });

  // Neither provider documents a payload dirty flag (Antigravity's `vcs` has only `type`), so the
  // marker follows the published `git status` reading alone. The payload below still carries `vcs.dirty: true`; the clean
  // reading wins because the payload's flag is never read. The dirty counterpart proves the
  // published reading is what the render consumed, not an absence that happens to read clean.
  test("takes the dirty marker from the published gitStatus reading, never from a payload vcs.dirty", async () => {
    const repo = "/repo";
    const statusCommand = `git -C ${repo} -c core.quotePath=false --no-optional-locks status --porcelain=v2 --branch`;
    const headers = "# branch.oid 0123456789012345678901234567890123456789\n# branch.head main\n";
    const config = {
      ...withoutIcons(defaultConfig()),
      color: false,
      lines: [[{ type: "git" }]],
    };
    const payload = { cwd: repo, vcs: { type: "git", branch: "main", dirty: true } };

    const renderWith = async (porcelain: string): Promise<string> => {
      const runtime = new MockPlatformRuntime();
      runtime.mkdirSync(repo);
      runtime.mkdirSync(path.join(repo, ".git"));
      runtime.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
      runtime.setExecResponse(statusCommand, porcelain);
      await publishGitStatus(repo, runtime);
      return renderHud(payload, config, { runtime, agent: "antigravity" });
    };

    const clean = await renderWith(headers);
    expect(clean).toContain("main");
    expect(clean).not.toContain("main*");

    const dirty = await renderWith(`${headers}1 .M N... 100644 100644 100644 abc abc src/a.ts\n`);
    expect(dirty).toContain("main*");
  });

  // `statsText` (src/widgets/catalog/git.ts) is module-private, so every case below
  // reaches it through the "git" widget's `stats` option and `ctx.readings.gitStatus`. Icons are
  // off and the dirty marker is off throughout so the asserted strings are exactly the branch plus
  // whatever `statsText` appended, with nothing else in play.
  const gitStatsCtx = (readings: Partial<WidgetRenderContext["readings"]>) =>
    makeWidgetCtx({
      ...mockContext,
      config: withoutIcons({ ...defaultConfig(), color: false }),
      readings: { gitBranch: "main", ...readings },
    });

  test.each([
    ["clean", {}, undefined],
    ["ahead only", { ahead: 2 }, "↑2 ↓0"],
    ["behind only", { behind: 3 }, "↑0 ↓3"],
    ["ahead and behind", { ahead: 1, behind: 4 }, "↑1 ↓4"],
  ] as const)(
    "shows ahead/behind as '↑a ↓b' only once a count is positive, never for format 'stats' (%s)",
    (_name, counts, expected) => {
      const gitStatus = gitStatusOf(counts);

      const aheadBehind = renderWidget(
        { type: "git", stats: "ahead_behind", dirty: false },
        gitStatsCtx({ gitStatus }),
      );
      expect(aheadBehind).toBe(expected ? `main ${expected}` : "main");

      // `stats` never draws the ahead/behind half, whatever the counts say.
      expect(
        renderWidget({ type: "git", stats: "stats", dirty: false }, gitStatsCtx({ gitStatus })),
      ).toBe("main");
    },
  );

  test.each([
    ["clean", {}, undefined],
    ["modified only", { modified: 2 }, "!2"],
    ["added only", { added: 3 }, "+3"],
    ["deleted only", { deleted: 1 }, "-1"],
    ["all three", { modified: 2, added: 3, deleted: 1 }, "!2 +3 -1"],
  ] as const)(
    "shows the changed-file half as '!m +a -d' in that order, omitting zero counts (%s)",
    (_name, counts, expected) => {
      const gitStatus = gitStatusOf({}, counts);
      const rendered = renderWidget(
        { type: "git", stats: "stats", dirty: false },
        gitStatsCtx({ gitStatus }),
      );
      expect(rendered).toBe(expected ? `main ${expected}` : "main");
    },
  );

  test("keeps each stats format to its own half, and joins both halves with one space", () => {
    const gitStatus = gitStatusOf({ ahead: 1, behind: 2 }, { modified: 1 });

    // `stats = "off"` would pass both of statsText's `!==` guards, so the renderer never hands it
    // to statsText: a non-empty reading contributes neither half and the widget stays branch-only.
    expect(
      renderWidget({ type: "git", stats: "off", dirty: false }, gitStatsCtx({ gitStatus })),
    ).toBe("main");
    expect(
      renderWidget(
        { type: "git", stats: "ahead_behind", dirty: false },
        gitStatsCtx({ gitStatus }),
      ),
    ).toBe("main ↑1 ↓2");
    expect(
      renderWidget({ type: "git", stats: "stats", dirty: false }, gitStatsCtx({ gitStatus })),
    ).toBe("main !1");
    expect(
      renderWidget({ type: "git", stats: "both", dirty: false }, gitStatsCtx({ gitStatus })),
    ).toBe("main ↑1 ↓2 !1");
  });

  // `status?.ahead ?? 0`, `status?.behind ?? 0` and `status?.stats` all default away a missing
  // reading, so a widget that asks for stats before the collector has answered prints only the
  // branch rather than throwing or appending an empty tail.
  test.each([["null", null]] as const)(
    "renders only the branch when gitStatus is %s and stats are requested",
    (_name, gitStatus) => {
      const rendered = renderWidget(
        { type: "git", stats: "both", dirty: false },
        gitStatsCtx({ gitStatus }),
      );
      expect(rendered).toBe("main");
    },
  );

  test("renders nothing when the branch reading is empty", () => {
    const rendered = renderWidget({ type: "git" }, gitStatsCtx({ gitBranch: "" }));
    expect(rendered).toBe("");
  });

  test("renders nothing for the context widget when the snapshot carries no reading", () => {
    const { contextPercent: _reading, ...withoutReading } = mockPayload;
    const noReading: WidgetRenderContext = {
      ...mockContext,
      snapshot: { ...withoutReading, contextWindow: { contextWindowSize: 1_000_000 } },
    };
    for (const style of [undefined, "bar", "compact", "percent", "tokens"]) {
      for (const format of [undefined, "percent", "tokens", "both"]) {
        const widget = { type: "context", ...(style && { style }), ...(format && { format }) };
        expect(renderWidgetSpans(widget, noReading)).toEqual([]);
      }
    }
    // A genuine zero is still a reading.
    const zero: WidgetRenderContext = {
      ...noReading,
      snapshot: { ...noReading.snapshot, contextPercent: 0 },
    };
    expect(plain(renderWidgetSpans({ type: "context", style: "compact" }, zero))).toBe(
      "Context 0%",
    );
  });

  // `stateColor` is module-private in
  // src/widgets/catalog/agent_state.ts, reached here through the "agent_state" widget.
  test("colors busy agent state labels with state_busy", () => {
    const BUSY_COLOUR = parseColor("#010203");
    const theme = { ...mockContext.config.theme, state_busy: BUSY_COLOUR };
    const config = { ...mockContext.config, color: true, theme };

    for (const stateLabel of ["Working", "Tool Use", "Init", "Reviewing"] as const) {
      const spans = renderWidgetSpans(
        { type: "agent_state" },
        { ...mockContext, config, snapshot: { ...mockPayload, stateLabel } },
      );
      expect(spanStyles(spans)[0]?.fg).toEqual(BUSY_COLOUR);
    }
  });

  test("renders the sandbox glyph followed by SB with the unicode icon pack", () => {
    const config = {
      ...mockContext.config,
      theme: { ...mockContext.config.theme, icons: { ...ICON_PACKS.unicode } },
    };
    const ctx = {
      ...mockContext,
      config,
      snapshot: { ...mockPayload, sandbox: { enabled: true } },
    };

    expect(plain(renderWidgetSpans({ type: "sandbox" }, ctx))).toBe("⛨ SB");
  });

  test.each([
    ["Claude tool confirmation", { stateLabel: "Auth", toolConfirmationPending: true }],
    ["Antigravity pending input", { stateLabel: "Working", pendingInputCount: 1 }],
  ] as const)(
    "renders Needs input from %s ahead of the ordinary state label",
    (_name, snapshot) => {
      const NEEDS_INPUT_COLOUR = parseColor("#0a0b0c");
      const config = {
        ...mockContext.config,
        color: true,
        theme: { ...mockContext.config.theme, state_needs_input: NEEDS_INPUT_COLOUR },
      };

      const spans = renderWidgetSpans(
        { type: "agent_state" },
        { ...mockContext, config, snapshot: { ...mockPayload, ...snapshot } },
      );

      expect(plain(spans)).toBe("Needs input");
      expect(spanStyles(spans)[0]?.fg).toEqual(NEEDS_INPUT_COLOUR);
    },
  );

  // The counters row is private to
  // src/widgets/catalog/counters.ts, reached here through the "counters" widget.
  test("renders counters widget with payload counts, toggles, and icons off", () => {
    const snapshot = {
      subagents: [{ name: "one" }, { name: "two" }],
      taskCount: 3,
      pendingInputCount: 2,
      artifactCount: 4,
    };
    const config = { ...defaultConfig(), color: false };
    const ctx = (snap: unknown, cfg = config): WidgetRenderContext => ({
      ...mockContext,
      snapshot: snap as HudSnapshot,
      config: cfg,
    });

    const withIcons = renderWidget({ type: "counters" }, ctx(snapshot));
    expect(withIcons).toContain(`${config.theme.icons.subagents}2`);
    expect(withIcons).toContain(`${config.theme.icons.tasks}3`);
    expect(withIcons).toContain(`${config.theme.icons.pending_input}2`);
    expect(withIcons).toContain(`${config.theme.icons.artifacts}4`);

    const noIcons = withoutIcons({ ...config });
    expect(renderWidget({ type: "counters" }, ctx(snapshot, noIcons))).toBe(
      "Subs:2  Tasks:3  Inbox:2  Arts:4",
    );

    // `include` narrows; there is no way to ask for the widget and then switch every
    // counter off, because an empty list is the same statement as leaving the widget out.
    expect(renderWidget({ type: "counters", include: [] }, ctx(snapshot, noIcons))).toBe("");

    // Completed, failed, and stopped subagents do not count as active in `counters`.
    const mixedSubagents = {
      subagents: [
        { name: "a", status: "running" },
        { name: "b", status: "waiting" },
        { name: "c", status: "completed" },
        { name: "d", status: "failed" },
        { name: "e", status: "stopped" },
      ],
    };
    expect(
      renderWidget({ type: "counters", include: ["subagents"] }, ctx(mixedSubagents, noIcons)),
    ).toBe("Subs:2");
    expect(
      renderWidget(
        { type: "counters", include: ["subagents"] },
        ctx({ subagents: [{ name: "done", status: "completed" }] }, noIcons),
      ),
    ).toBe("");

    expect(
      renderWidget(
        { type: "counters", include: ["tasks", "artifacts"] },
        ctx({ taskCount: 2, artifactCount: 1 }, noIcons),
      ),
    ).toBe("Tasks:2  Arts:1");

    const coloured = renderWidgetSpans(
      { type: "counters", fg: "#fefefe", include: ["tasks", "artifacts"] },
      ctx({ taskCount: 2, artifactCount: 1 }, noIcons),
    );
    expect(plain(coloured)).toBe("Tasks:2  Arts:1");
    // Each counter's own colour is a state tone, so an authored `fg` flattens the
    // whole row (both counters and the gap between them) to the one colour.
    const authored = parseColor("#fefefe");
    expect(spanStyles(coloured)).toEqual([{ fg: authored }, { fg: authored }, { fg: authored }]);
  });

  /*
   * `cache` with `format = "state"` reads warmth off the payload rather than inferring it from
   * the transcript. Claude states `warm` and `expires_at`, so the reading is the provider's and
   * the widget's whole job is the countdown. Each case here names a payload shape rather than a
   * session shape.
   */
  test("reads prompt-cache warmth off the payload with format = 'state'", () => {
    const now = new Date("2026-08-08T12:00:00.000Z");
    const at = (promptCache: HudSnapshot["promptCache"]): string =>
      renderWidget(
        { type: "cache", format: "state" },
        makeWidgetCtx({
          ...mockContext,
          now,
          config: { ...mockContext.config, color: false },
          snapshot: { ...mockPayload, promptCache },
        }),
      );

    expect(at({ warm: true, expiresAt: now.getTime() + 180_000 })).toBe("HOT (3m)");
    expect(at({ warm: true, expiresAt: now.getTime() + 3 * 3_600_000 })).toBe("HOT (3h)");
    // A cache with no reported expiry, and one whose expiry has already passed, are both still
    // warm; an empty countdown leaves the badge bare rather than printing `HOT ()`.
    expect(at({ warm: true })).toBe("HOT");
    expect(at({ warm: true, expiresAt: now.getTime() - 1 })).toBe("HOT");
    expect(at({ warm: false, expiresAt: now.getTime() + 180_000 })).toBe("COLD");
    // Nothing to report is rendered as nothing, not as COLD.
    expect(at(undefined)).toBe("");
    expect(at({ ttl: "5m" })).toBe("");
  });

  test("styles the state badge from progress_low when warm and detail when cold", () => {
    const now = new Date("2026-08-08T12:00:00.000Z");
    const config = { ...defaultConfig(), color: true };
    const at = (promptCache: HudSnapshot["promptCache"], fg?: string) =>
      renderWidgetSpans(
        { type: "cache", format: "state", ...(fg === undefined ? {} : { fg }) },
        makeWidgetCtx({ ...mockContext, now, config, snapshot: { ...mockPayload, promptCache } }),
      );

    expect(spanStyles(at({ warm: true }))[0]?.fg).toEqual(config.theme.progress_low);
    expect(spanStyles(at({ warm: false }))[0]?.fg).toEqual(config.theme.detail);
    // An explicit `fg` still wins over both, the way it does for every other cache format.
    expect(spanStyles(at({ warm: true }, "#ff0000"))[0]?.fg).toEqual(parseColor("#ff0000"));
  });

  /*
   * The ` miss: ...` suffix shows while the last cache event was the miss. That is
   * inferred, not stated: any response with cache tokens restarts the TTL, so `expiresAt - ttl` is
   * when the last one arrived, and the miss is the last event when `lastMissAt` is that instant
   * (within two seconds, since both are whole epoch seconds on the wire). Every timestamp here is
   * explicit so each case says which side of that line it stands on.
   */
  test("appends the last miss cause to the state badge while that miss is the latest event", () => {
    const now = Date.parse("2026-08-08T12:00:00.000Z");
    // A 5m TTL that expires in 3m was last refreshed 2m ago, at 11:58:00.
    const expiresAt = now + 180_000;
    const refreshedAt = expiresAt - 300_000;
    const base = {
      warm: true,
      ttl: "5m",
      expiresAt,
      lastMissAt: refreshedAt,
      lastMissCauses: ["tools_changed"],
    } as const;
    const at = (promptCache: HudSnapshot["promptCache"]): string =>
      renderWidget(
        { type: "cache", format: "state" },
        makeWidgetCtx({
          ...mockContext,
          now: new Date(now),
          config: { ...mockContext.config, color: false },
          snapshot: { ...mockPayload, promptCache },
        }),
      );

    expect(at(base)).toBe("HOT (3m) miss: tools");
    // Whole-second truncation on either stamp stays inside the two-second tolerance.
    expect(at({ ...base, lastMissAt: refreshedAt - 2000 })).toBe("HOT (3m) miss: tools");
    // A hit after the miss refreshed the TTL: the miss is now older than the last refresh.
    expect(at({ ...base, lastMissAt: refreshedAt - 2001 })).toBe("HOT (3m)");
    expect(at({ ...base, lastMissAt: refreshedAt - 60_000 })).toBe("HOT (3m)");

    // Several known causes join in the order received, each label once.
    expect(
      at({
        ...base,
        lastMissCauses: ["tools_changed", "system_prompt_changed", "tools_changed"],
      }),
    ).toBe("HOT (3m) miss: tools+system");
    expect(at({ ...base, lastMissCauses: ["ttl_expired_5m"] })).toBe("HOT (3m) miss: ttl");
    expect(at({ ...base, lastMissCauses: ["ttl_expired_1h"] })).toBe("HOT (3m) miss: ttl");
    expect(at({ ...base, lastMissCauses: ["likely_server_side"] })).toBe("HOT (3m) miss: server");
    expect(at({ ...base, lastMissCauses: ["model_changed", "effort_changed"] })).toBe(
      "HOT (3m) miss: model+effort",
    );
    expect(at({ ...base, lastMissCauses: ["fast_mode_changed"] })).toBe("HOT (3m) miss: fast mode");
    expect(at({ ...base, lastMissCauses: ["messages_rewritten"] })).toBe("HOT (3m) miss: history");
    // A cause name agent-statusbar has no label for is not shown, alone or beside a known one.
    expect(at({ ...base, lastMissCauses: ["betas_changed"] })).toBe("HOT (3m)");
    expect(at({ ...base, lastMissCauses: ["betas_changed", "tools_changed"] })).toBe(
      "HOT (3m) miss: tools",
    );

    // No cause reported, or any of the three inference inputs missing: no suffix at all.
    expect(at({ ...base, lastMissCauses: undefined })).toBe("HOT (3m)");
    expect(at({ ...base, lastMissAt: undefined })).toBe("HOT (3m)");
    expect(at({ ...base, ttl: undefined })).toBe("HOT (3m)");
    expect(at({ ...base, expiresAt: undefined })).toBe("HOT");

    // The 1h lifetime measures the refresh from its own TTL.
    expect(at({ ...base, ttl: "1h", lastMissAt: expiresAt - 3_600_000 })).toBe(
      "HOT (3m) miss: tools",
    );
    expect(at({ ...base, ttl: "1h", lastMissAt: expiresAt - 3_660_000 })).toBe("HOT (3m)");
    // The suffix follows COLD the same way it follows HOT.
    expect(at({ ...base, warm: false })).toBe("COLD miss: tools");
  });

  test("styles the miss cause in the detail colour, whatever fg the widget sets", () => {
    const now = Date.parse("2026-08-08T12:00:00.000Z");
    const config = { ...defaultConfig(), color: true };
    const promptCache = {
      warm: true,
      ttl: "5m",
      expiresAt: now + 180_000,
      lastMissAt: now - 120_000,
      lastMissCauses: ["system_prompt_changed"],
    } as const;
    const at = (fg?: string, tier: { detail?: boolean; detail_fg?: string } = {}) =>
      renderWidgetSpans(
        { type: "cache", format: "state", ...tier, ...(fg === undefined ? {} : { fg }) },
        makeWidgetCtx({
          ...mockContext,
          now: new Date(now),
          config,
          snapshot: { ...mockPayload, promptCache },
        }),
      );

    expect(plain(at())).toBe("HOT (3m) miss: system");
    expect(spanStyles(at())).toEqual([
      { fg: config.theme.progress_low },
      { fg: config.theme.detail },
    ]);
    // An explicit `fg` replaces the HOT tone, and the cause, being the detail tier,
    // keeps answering to `detail_fg` and the theme's detail colour.
    expect(spanStyles(at("#ff0000")).map((style) => style?.fg)).toEqual([
      parseColor("#ff0000"),
      config.theme.detail,
    ]);
    // It is the detail tier, so the descriptor's tier options reach it as they do every qualifier.
    expect(spanStyles(at(undefined, { detail_fg: "#00ff00" }))[1]).toEqual({
      fg: parseColor("#00ff00"),
    });
    // Collapsed to one tier, the cause draws in the widget's declared colour (`detail`).
    expect(spanStyles(at(undefined, { detail: false }))[1]).toEqual({ fg: config.theme.detail });
  });
});

describe("Command & Workspace Widget Edge Cases", () => {
  test("renderTimeWidget and renderSpacerWidget format time and empty spacer", () => {
    const config = defaultConfig();
    const ctx = makeWidgetCtx({ config, snapshot: {}, now: new Date(2026, 7, 4, 14, 30) });

    const timeOut = renderWidget({ type: "time" }, ctx);
    expect(timeOut).toContain("14:30");

    const sepOut = renderWidget({ type: "separator", text: " | " }, ctx);
    expect(sepOut).toContain("|");

    const spacerOut = renderWidget({ type: "spacer" }, ctx);
    expect(spacerOut).toBe("");
  });

  test("getWidgetRenderer and renderWidget return empty string for unknown widget types", () => {
    expect(getWidgetRenderer("non_existent_widget")).toBeUndefined();
    expect(
      renderWidget(
        { type: "non_existent_widget" } as any,
        makeWidgetCtx({ config: defaultConfig() }),
      ),
    ).toBe("");
  });
});
