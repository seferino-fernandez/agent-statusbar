import { isActiveAgentStatus, normalizeAgentStatus } from "../../session/types";
import type { Color } from "../../text/color";
import { quotedList } from "../../text/format";
import { concat, text } from "../../text/styled";
import type { Span } from "../../text/styled";
import { defineWidget } from "../define";

/** The four counters that come from a directory scan rather than from the payload. */
const WORKSPACE_COUNTERS = new Set(["memory", "rules", "mcp", "hooks"]);

/**
 * Counter names `include` may narrow to.
 *
 * Closed because a typo here is silent otherwise: an unrecognized name would select no
 * counter, and the widget would render one item short with nothing to say why.
 */
const COUNTER_NAMES = [
  "subagents",
  "tasks",
  "pending_input",
  "artifacts",
  "memory",
  "rules",
  "mcp",
  "hooks",
] as const;

/** One counter's name, as `include` spells it. */
type CounterName = (typeof COUNTER_NAMES)[number];

/**
 * The counters row: workspace configuration counts and live session counts, side by side.
 *
 * `include` narrows the set; absent it renders everything with something to say. Absence has to
 * mean "all", not "none", because putting `counters` in the grid is already the request, and a
 * list that had to enable each counter would ask for every counter a second time.
 * Every counter is silent at zero, so the row shortens on its own rather than printing `Subs:0`.
 */
export default defineWidget({
  type: "counters",
  priority: 85,
  slots: [
    "counter_subagents",
    "counter_tasks",
    "counter_artifacts",
    "counter_pending_input",
    "counter_rules",
    "counter_mcps",
    "counter_hooks",
    "counter_memory",
  ],
  icons: ["pending_input", "artifacts", "rules", "mcps", "hooks", "memory"],
  options: {
    include: {
      kind: "string-array",
      members: COUNTER_NAMES,
      doc: "Which counters render, by name. Absent means all of them.",
      message: (name) =>
        `Unknown counter '${name}'. Counters widget 'include' accepts ${quotedList(COUNTER_NAMES)}.`,
    },
  },
  /**
   * `counters` needs a workspace scan only for the four counts that come off the filesystem.
   *
   * An `include` that names none of them (`["tasks"]`, say) is answered entirely from the
   * snapshot, and the scan would be work whose result nothing reads.
   */
  needs: (widget) => {
    const include = widget.include;
    if (!include || include.some((counter) => WORKSPACE_COUNTERS.has(counter))) {
      return ["workspace"];
    }
    return [];
  },
  render: (widget, ctx) => {
    const snapshot = ctx.snapshot;
    const parts: Array<Span> = [];
    const info = ctx.readings.workspace ?? {
      memoryFile: null,
      rulesCount: 0,
      mcpCount: 0,
      hooksCount: 0,
    };
    const include = widget.include;
    const shows = (counter: CounterName): boolean =>
      include === undefined || include.includes(counter);
    // Each counter's own colour is a state tone, so an authored `fg` flattens the row to one colour.
    const { theme } = ctx.config;

    if (shows("memory") && info.memoryFile) {
      parts.push(text(`${ctx.glyph("memory")}${info.memoryFile}`, ctx.tone(theme.counter_memory)));
    }

    const activeSubagentCount = (snapshot.subagents ?? []).filter((subagent) =>
      subagent.status === undefined
        ? true
        : isActiveAgentStatus(normalizeAgentStatus(subagent.status) ?? undefined),
    ).length;

    const entries: ReadonlyArray<
      readonly [
        name: CounterName,
        count: number,
        icon: "rules" | "mcps" | "hooks" | "subagents" | "tasks" | "pending_input" | "artifacts",
        color: Color,
        fallbackLabel: (count: number) => string,
      ]
    > = [
      ["rules", info.rulesCount, "rules", theme.counter_rules, (n) => `${n} rules`],
      ["mcp", info.mcpCount, "mcps", theme.counter_mcps, (n) => `${n} MCPs`],
      ["hooks", info.hooksCount, "hooks", theme.counter_hooks, (n) => `${n} hooks`],
      ["subagents", activeSubagentCount, "subagents", theme.counter_subagents, (n) => `Subs:${n}`],
      // The count, and nothing standing in for it. Neither provider documents `background_tasks`
      // or `artifacts` arrays, so this row and the `artifacts` row have no `.length` fallback: a
      // payload with entries but no count renders no counter, which is the honest answer.
      ["tasks", snapshot.taskCount ?? 0, "tasks", theme.counter_tasks, (n) => `Tasks:${n}`],
      [
        "pending_input",
        snapshot.pendingInputCount ?? 0,
        "pending_input",
        theme.counter_pending_input,
        (n) => `Inbox:${n}`,
      ],
      [
        "artifacts",
        snapshot.artifactCount ?? 0,
        "artifacts",
        theme.counter_artifacts,
        (n) => `Arts:${n}`,
      ],
    ];

    for (const [name, count, icon, color, fallbackLabel] of entries) {
      if (!shows(name) || count <= 0) {
        continue;
      }
      const glyph = ctx.glyph(icon);
      const label = glyph ? `${glyph}${count}` : fallbackLabel(count);
      parts.push(text(label, ctx.tone(color)));
    }

    if (parts.length === 0) {
      return [];
    }
    return concat(...parts.flatMap((part, index) => (index === 0 ? [part] : [text("  "), part])));
  },
});
