import { expect, test } from "bun:test";
import { defaultConfig } from "../../src/config/cascade";
import type { GitStatus } from "../../src/workspace/gitStatus";
import type { HudSnapshot } from "../../src/providers/snapshot";
import { emptySessionInfo } from "../../src/session/types";
import type { SessionInfo } from "../../src/session/types";
import { renderWidget } from "../../src/widgets/catalog";
import type { WidgetRenderContext } from "../../src/widgets/types";
import { makeWidgetCtx } from "../helpers/widgetContext";

// Nothing to enable: token_speed and compactions render because the grid asks for them. All
// this fixture has to say is that it wants plain text.
const config = { ...defaultConfig(), color: false };

function sessionInfo(overrides: Partial<SessionInfo>): SessionInfo {
  return { ...emptySessionInfo(), ...overrides };
}

function createContext({
  snapshot = {},
  session,
  gitStatus,
  now,
  width,
}: {
  snapshot?: HudSnapshot;
  session?: SessionInfo;
  gitStatus?: GitStatus | null;
  now?: Date;
  width?: number;
} = {}): WidgetRenderContext {
  return makeWidgetCtx({
    snapshot,
    config,
    readings: { gitBranch: "main", session, sessionMeta: session, gitStatus },
    cwd: snapshot.workspace?.currentDir || snapshot.cwd || "",
    ...(now === undefined ? {} : { now }),
    ...(width === undefined ? {} : { width }),
  });
}

test("Claude session widgets source speed and compactions from SessionInfo", () => {
  expect(
    renderWidget(
      { type: "token_speed" },
      createContext({ session: sessionInfo({ outputTokensPerSec: 42.5 }) }),
    ),
  ).toBe("42.5 tok/s");
  expect(
    renderWidget(
      { type: "token_speed" },
      createContext({ session: sessionInfo({ outputTokensPerSec: 21 }) }),
    ),
  ).toBe("21.0 tok/s");

  expect(
    renderWidget(
      { type: "compactions" },
      createContext({ session: sessionInfo({ compactions: 3 }) }),
    ),
  ).toBe("Compactions: 3");
  expect(
    renderWidget(
      { type: "compactions" },
      createContext({ session: sessionInfo({ compactions: 2 }) }),
    ),
  ).toBe("Compactions: 2");
});

test("Claude cost widget splits spend from elapsed time by format", () => {
  const payload = { cost: { totalCostUsd: 12.4831, totalDurationMs: 56_946_000 } };
  const ctx = createContext({ snapshot: payload });

  expect(renderWidget({ type: "cost" }, ctx)).toBe("$12.48 │ 15h 49m");
  expect(renderWidget({ type: "cost", format: "duration" }, ctx)).toBe("15h 49m");
  expect(renderWidget({ type: "cost", format: "money" }, ctx)).toBe("$12.48");
  expect(renderWidget({ type: "cost", format: "cost" }, ctx)).toBe("$12.48");

  // Each half stays absent when the payload omits its field, rather than rendering an empty one.
  const timeOnly = createContext({ snapshot: { cost: { totalDurationMs: 45_000 } } });
  expect(renderWidget({ type: "cost", format: "money" }, timeOnly)).toBe("");
  expect(renderWidget({ type: "cost", format: "duration" }, timeOnly)).toBe("45s");
});
