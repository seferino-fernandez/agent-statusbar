import { expect, test } from "bun:test";
import type { WidgetDescriptor } from "../../src/config/types";
import { defaultPreset, minimalPreset } from "../../src/presets/data";
import {
  WIDGETS,
  getWidgetRenderer,
  layoutDataNeeds,
  widgetDataNeeds,
} from "../../src/widgets/catalog";
import type { WidgetDataNeed } from "../../src/widgets/define";
import { normalizeSharedSnapshot } from "../../src/providers/wireNormalization";
import type { HudSnapshot } from "../../src/providers/snapshot";

function sortedNeeds(needs: Set<WidgetDataNeed>): Array<WidgetDataNeed> {
  return [...needs].sort();
}

/**
 * Every widget's needs, pinned.
 *
 * This is a hand-kept table, and that is deliberate. Production reads each widget's needs from its
 * definition alone, and only this gate reads the table: it pins each need, so changing one is a
 * decision somebody makes on purpose. Structural checks cannot do that job: a widget nothing in a
 * preset places has needs no layout assertion ever exercises.
 *
 * Each entry is what `layoutDataNeeds` resolves for a bare `{ type }` descriptor, so the four
 * resolvers are pinned at their default answer; the descriptor-driven branches are pinned
 * separately below.
 */
const EXPECTED_WIDGETS = {
  model: [],
  cwd: [],
  git: ["gitBranch", "gitStatus"],
  context: [],
  usage: [],
  agent_state: [],
  execution_mode: ["sessionMeta"],
  sandbox: [],
  tool_confirmation: [],
  counters: ["workspace"],
  time: [],
  tools: ["activity"],
  agents: ["activity"],
  todos: ["activity"],
  skills: ["session"],
  mcp: ["session"],
  session_name: ["sessionMeta"],
  auth: ["account"],
  version: [],
  output_style: [],
  added_dirs: [],
  pr: [],
  worktree: [],
  repo: [],
  agent_name: [],
  cache: [],
  cost: [],
  lines_changed: [],
  flags: [],
  vim: [],
  token_speed: ["sessionMeta"],
  compactions: ["session"],
  // A template naming no field costs no reading, which is what a bare descriptor names.
  text: [],
  // The runner reads its own cache and spawns its own refresh, so it needs nothing collected.
  command: [],
  script: [],
  battery: [],
  system_load: [],
  host_info: [],
  separator: [],
  spacer: [],
} satisfies Record<string, Array<WidgetDataNeed>>;

test("the catalog carries exactly the pinned names and needs", () => {
  // Both directions, exactly: "catalog implies golden" alone would let a widget be deleted, and
  // "golden implies catalog" alone would let a synonym in under a second name.
  expect(Object.keys(WIDGETS).sort()).toEqual(Object.keys(EXPECTED_WIDGETS).sort());

  for (const [type, needs] of Object.entries(EXPECTED_WIDGETS)) {
    expect(sortedNeeds(layoutDataNeeds([[{ type }]])), `${type} needs`).toEqual([...needs].sort());
    expect(getWidgetRenderer(type), `${type} renderer`).toBeDefined();
  }
});

test("preset layouts declare the data their widgets need", () => {
  const defaultLines = defaultPreset.layout?.lines as Array<Array<WidgetDescriptor>>;
  const defaultWideLines = defaultPreset.layout?.breakpoints?.[0]?.lines as Array<
    Array<WidgetDescriptor>
  >;
  const minimalLines = minimalPreset.layout?.lines as Array<Array<WidgetDescriptor>>;

  expect(sortedNeeds(layoutDataNeeds(defaultLines))).toEqual([]);
  expect(sortedNeeds(layoutDataNeeds(defaultWideLines))).toEqual([
    "activity",
    "gitBranch",
    "gitStatus",
    "sessionMeta",
  ]);
  expect(sortedNeeds(layoutDataNeeds(minimalLines))).toEqual(["gitBranch", "gitStatus"]);
});

test("session_name resolves transcript collection from the normalized snapshot", () => {
  const namedSnapshot: HudSnapshot = { sessionName: "Payload session" };
  const unnamedSnapshot: HudSnapshot = { sessionName: " \t " };

  expect(sortedNeeds(layoutDataNeeds([[{ type: "session_name" }]], namedSnapshot))).toEqual([]);
  expect(sortedNeeds(layoutDataNeeds([[{ type: "session_name" }]], unnamedSnapshot))).toEqual([
    "sessionMeta",
  ]);
});

test("execution_mode falls back to the transcript only when the payload has no mode", () => {
  // Antigravity supplies cycle_mode in the payload; Claude Code supplies nothing, so only the
  // Claude case should pay for a transcript scan.
  const antigravity: HudSnapshot = { executionMode: "accept-edits" };
  const claude: HudSnapshot = {};

  expect(sortedNeeds(layoutDataNeeds([[{ type: "execution_mode" }]], antigravity))).toEqual([]);
  expect(sortedNeeds(layoutDataNeeds([[{ type: "execution_mode" }]], claude))).toEqual([
    "sessionMeta",
  ]);
});

test("cache collects the transcript only for explicit session scope", () => {
  expect(sortedNeeds(layoutDataNeeds([[{ type: "cache" }]]))).toEqual([]);
  expect(sortedNeeds(layoutDataNeeds([[{ type: "cache", scope: "session" }]]))).toEqual([
    "session",
  ]);
});

test("cache with format = 'state' asks for nothing, whatever its scope says", () => {
  // Warmth is a payload fact, so `state` takes no reading, including for a descriptor that names
  // `scope = "session"` as well, where the scan's result would be read by nothing.
  expect(sortedNeeds(layoutDataNeeds([[{ type: "cache", format: "state" }]]))).toEqual([]);
  expect(
    sortedNeeds(layoutDataNeeds([[{ type: "cache", format: "state", scope: "session" }]])),
  ).toEqual([]);

  // Every other format keeps the session scope's reading.
  for (const format of ["summary", "hit_rate", "read", "write"]) {
    expect(
      sortedNeeds(layoutDataNeeds([[{ type: "cache", format, scope: "session" }]])),
      `cache format '${format}' at session scope`,
    ).toEqual(["session"]);
  }
});

function sessionCacheNeeds(format: string, snapshot: HudSnapshot) {
  return sortedNeeds(layoutDataNeeds([[{ type: "cache", format, scope: "session" }]], snapshot));
}

test("cache hit_rate at session scope scans the transcript only when the payload states no ratio", () => {
  const stated: HudSnapshot = { promptCache: { hitRatio: 0 } };

  expect(sessionCacheNeeds("hit_rate", stated)).toEqual([]);
  expect(sessionCacheNeeds("hit_rate", { promptCache: {} })).toEqual(["session"]);
  // These also draw token counts, which only the transcript has.
  for (const format of ["summary", "read", "write"]) {
    expect(sessionCacheNeeds(format, stated), format).toEqual(["session"]);
  }
});

test("git and {git.dirty} declare gitStatus whatever the payload carries", () => {
  // Dirty state is the collected working-tree status alone: a payload `vcs` block,
  // dirty flag included, is never read, so it can never retire the reading.
  const snapshots: Array<HudSnapshot | undefined> = [
    undefined,
    {},
    normalizeSharedSnapshot({ vcs: { type: "git", branch: "main", dirty: true } }),
    normalizeSharedSnapshot({ vcs: { type: "git", dirty: false } }),
  ];
  for (const snapshot of snapshots) {
    expect([...widgetDataNeeds({ type: "git" }, snapshot)].sort()).toEqual([
      "gitBranch",
      "gitStatus",
    ]);
    expect(widgetDataNeeds({ type: "text", template: "{git.dirty}" }, snapshot)).toEqual([
      "gitStatus",
    ]);
  }
});

test("descriptor options are the only thing that can retire a collector", () => {
  // This is the narrow set of statements a descriptor can make that genuinely leave a reading
  // unread: `git` that will not draw the marker, and `counters` narrowed to counts the payload
  // already carries.
  //
  // A needs resolver cannot see `Config` at all, so there is no setting anywhere in the file that
  // could reach these decisions; the descriptor is the whole input.
  expect(
    sortedNeeds(
      layoutDataNeeds(
        [
          [
            { type: "git", dirty: false },
            { type: "counters", include: ["tasks"] },
          ],
        ],
        {},
      ),
    ),
  ).toEqual(["gitBranch"]);

  // Everything else in the grid is collected because it is in the grid.
  expect(
    sortedNeeds(
      layoutDataNeeds(
        [
          [{ type: "git" }, { type: "counters" }],
          [
            { type: "cache", scope: "session" },
            { type: "token_speed" },
            { type: "compactions" },
            { type: "git", stats: "both" },
          ],
        ],
        {},
      ),
    ),
  ).toEqual(["gitBranch", "gitStatus", "session", "sessionMeta", "workspace"]);
});
