/**
 * agent-statusbar's row in Claude Code's agent panel, drawn at the `AgentRow` site.
 *
 * The render hook only reads a cache. A miss answers `next(e)`, so Claude Code draws its own row,
 * and no process ever runs while a row is drawn. A row whose props differ from those its cache entry
 * was filled for schedules one refresh; refreshes asked for while one is waiting or running fold
 * into one, as the built-in `diff` mod groups its reads. Token counts and elapsed time are not
 * part of that comparison: while any row's agent is running, a poll refreshes every row 5 s after
 * the last refresh, as Claude Code's own runner polled 5 s after its 300 ms debounce. A refresh
 * lists the agents once (`$.agent.list()`), runs the staged agent-statusbar binary once for the whole
 * batch through `$.process.run`, replaces the cache with the rows it printed and redraws the site.
 * An agent the binary printed no row for is cached as known-empty, so it keeps Claude's row and
 * asks for nothing more until its props change. The binary is the one renderer: nothing
 * here composes a row.
 *
 * A failed refresh (the binary missing, a timeout, a managed policy refusing the call, output that is
 * not the batch protocol) empties the cache, so every row falls back to Claude's own, and waits
 * before the next try, doubling from 10 s to a minute.
 *
 * The engine reads `on(...)` event names and `$.noun.method(...)` calls from this source, so both are
 * spelled out literally and the one place that holds `$` is the `session.start` hook.
 */
import type { AgentInfo, EngineInterface, On, RenderPropsOf, Timer } from "claude-code";

import { STAGED_BINARY } from "./staged-binary";

/** How long a refresh waits for more changes to fold into it, as `diff` waits. */
const COALESCE_MS = 150;
/** The binary's whole run for one batch; Claude Code's own runner gave the command 5 s. */
const RUN_TIMEOUT_MS = 5000;
/**
 * The wait from a refresh to the next while any row's agent is running, so its token counts and
 * elapsed time move. Claude Code's own `subagentStatusLine` runner re-ran the command 300 ms after
 * a change and then every 5 s.
 */
const POLL_MS = 5000;
/** The wait after a first failed refresh, doubled after each further one up to {@link MAX_BACKOFF_MS}. */
const FIRST_BACKOFF_MS = 10_000;
const MAX_BACKOFF_MS = 60_000;

/** The session's engine calls, bound at `session.start`; `null` until then. */
let host: {
  list: EngineInterface["agent"]["list"];
  run: EngineInterface["process"]["run"];
  invalidate: () => void;
  after: EngineInterface["clock"]["after"];
} | null = null;
/** Agent id -> `{ columns, fingerprint }`: what its row last showed at the `AgentRow` site. */
const seen = new Map<string, { columns: number; fingerprint: string }>();
/**
 * Agent id -> `{ fingerprint, body }`: the row the binary printed, or `null` for none, and the
 * fingerprint of the props it was asked for.
 */
let cache = new Map<string, { fingerprint: string; body: string | null }>();
let timer: Timer | null = null;
let isRefreshing = false;
/** The props the running refresh was asked for (its `requested`), or `null` when none runs. */
let inFlight: typeof seen | null = null;
let isQueued = false;
let failures = 0;
/** Bumped by every refresh, so only the poll the latest one started still runs. */
let pollGeneration = 0;
/** Bumped at every `session.start`, so timers and refreshes from an earlier session are ignored. */
let sessionGeneration = 0;

/**
 * The width a row is drawn at: the site's `columns`, a positive integer, else `undefined`, and a
 * row without one is left to Claude Code. The value is passed unchanged: a live check found it
 * always present and the same for top-level and nested rows.
 */
function rowColumns(props: RenderPropsOf["AgentRow"]): number | undefined {
  const columns = props.columns;
  return columns !== undefined && Number.isInteger(columns) && columns > 0 ? columns : undefined;
}

/**
 * One agent as the batch command reads a task: the fields Claude Code's `subagentStatusLine` runner
 * sent, under the names it sent them. Its `type` was the task's kind and its `status` the task's own
 * status, which `AgentInfo` calls `kind` and `taskStatus`. Its `agentType` is the spawn type, which
 * `AgentInfo` calls `type`.
 */
function taskOf(agent: AgentInfo, columns: number) {
  return {
    id: agent.id,
    name: agent.name,
    type: agent.kind,
    agentType: agent.type,
    status: agent.taskStatus,
    description: agent.description,
    label: agent.label,
    startTime: agent.startTime,
    model: agent.model,
    effort: agent.effort,
    contextWindowSize: agent.contextWindowSize,
    tokenCount: agent.tokenCount,
    cwd: agent.cwd,
    columns,
  };
}

/**
 * What a row shows that a change to should redraw it now: the task the binary is sent, its width
 * included, without the token count, which Claude Code re-reads on every redraw and the poll
 * carries instead.
 */
function fingerprintOf(agent: AgentInfo, columns: number): string {
  const task: Partial<ReturnType<typeof taskOf>> = taskOf(agent, columns);
  delete task.tokenCount;
  return JSON.stringify(task);
}

/** The `{id, content}` rows the batch command printed, or `null` when the output is not that. */
function parseRows(stdout: string): Map<string, string> | null {
  const rows = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      return null;
    }
    if (typeof row?.id !== "string" || typeof row.content !== "string") {
      return null;
    }
    rows.set(row.id, row.content);
  }
  return rows;
}

/**
 * Ask for one refresh: folded into one already waiting, queued behind one running, else started
 * after the wait. A redraw whose props the running refresh was already asked for asks nothing: that
 * refresh fills its entry.
 */
function schedule() {
  if (host === null) {
    return;
  }
  // A refresh still waiting reads every row as it starts, so it takes this change too. One already
  // running may have read the agents before it, so one more follows it.
  if (timer !== null) {
    return;
  }
  if (isRefreshing) {
    isQueued = true;
    return;
  }
  const wait = failures === 0 ? COALESCE_MS : backoff();
  const session = sessionGeneration;
  timer = host.after(wait, () => {
    if (session !== sessionGeneration) {
      return;
    }
    timer = null;
    void refresh(session);
  });
}

/** The engine calls `host` holds: a refresh runs only from a timer `schedule` set once they were bound. */
function boundHost(): NonNullable<typeof host> {
  if (host === null) {
    throw new Error("agent-statusbar: the engine calls are not bound");
  }
  return host;
}

function backoff() {
  return Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (failures - 1));
}

/**
 * List the agents once, run the binary once for every row with a width, then redraw. Every row asked
 * for gets an entry, known-empty when the binary printed nothing for it, so only a change to its
 * props or the poll asks again.
 */
async function refresh(session: number) {
  isRefreshing = true;
  pollGeneration += 1;
  const requested = new Map(seen);
  inFlight = requested;
  let isLive = false;
  try {
    const agents = await boundHost().list();
    if (session !== sessionGeneration) {
      return;
    }
    const liveIds = new Set(agents.map((agent) => agent.id));
    for (const [id, entry] of requested) {
      if (!liveIds.has(id) && seen.get(id) === entry) {
        seen.delete(id);
      }
    }
    const batch: Array<{ agent: AgentInfo; columns: number }> = [];
    const next: typeof cache = new Map();
    for (const agent of agents) {
      const row = requested.get(agent.id);
      if (!agent.hasRow || row === undefined) {
        continue;
      }
      batch.push({ agent, columns: row.columns });
    }
    let rows = new Map<string, string>();
    if (batch.length > 0) {
      const stdin = JSON.stringify({
        columns: Math.max(...batch.map(({ columns }) => columns)),
        tasks: batch.map(({ agent, columns }) => taskOf(agent, columns)),
      });
      const result = await boundHost().run([STAGED_BINARY, "agent-panel", "claude"], {
        stdin,
        timeoutMs: RUN_TIMEOUT_MS,
      });
      if (session !== sessionGeneration) {
        return;
      }
      const printed = result.exitCode === 0 ? parseRows(result.stdout) : null;
      if (printed === null) {
        throw new Error("agent-statusbar agent-panel failed");
      }
      rows = printed;
      isLive = batch.some(({ agent }) => agent.taskStatus === "running");
    }
    for (const [id, { fingerprint }] of requested) {
      next.set(id, { fingerprint, body: rows.get(id) ?? null });
    }
    cache = next;
    failures = 0;
  } catch {
    if (session !== sessionGeneration) {
      return;
    }
    cache = new Map();
    failures += 1;
  } finally {
    if (session === sessionGeneration) {
      isRefreshing = false;
      inFlight = null;
    }
  }
  if (session !== sessionGeneration) {
    return;
  }
  // The redraw is also what retries a failed refresh: a row with no entry asks `schedule` again,
  // which waits out the backoff. A failed refresh starts no poll.
  boundHost().invalidate();
  if (isLive) {
    const generation = pollGeneration;
    boundHost().after(POLL_MS, () => {
      if (session === sessionGeneration && generation === pollGeneration) {
        schedule();
      }
    });
  }
  runQueued();
}

/** Start the refresh asked for while one ran, if one was. */
function runQueued() {
  if (!isQueued) {
    return;
  }
  isQueued = false;
  schedule();
}

export function register(on: On): void {
  on("session.start", async ($, e, next) => {
    sessionGeneration += 1;
    seen.clear();
    cache = new Map();
    timer = null;
    isRefreshing = false;
    inFlight = null;
    isQueued = false;
    failures = 0;
    pollGeneration += 1;
    host = {
      list: () => $.agent.list(),
      run: (argv, init) => $.process.run(argv, init),
      invalidate: () => $.ui.invalidate("ui.render"),
      after: (ms, fn) => $.clock.after(ms, fn),
    };
    return next(e);
  });

  on("ui.render", { component: "AgentRow" }, ($, e, next) => {
    const columns = rowColumns(e.props);
    if (columns === undefined) {
      seen.delete(e.requestId);
      return next(e);
    }
    const fingerprint = fingerprintOf(e.props, columns);
    seen.set(e.requestId, { columns, fingerprint });
    const cached = cache.get(e.requestId);
    const isAsked = inFlight?.get(e.requestId)?.fingerprint === fingerprint;
    if (cached?.fingerprint !== fingerprint && !isAsked) {
      schedule();
    }
    if (cached === undefined || cached.body === null) {
      return next(e);
    }
    // A stale row stands until its refresh lands, as the site keeps any last answer.
    return next({ ...e, props: { ...e.props, body: cached.body } });
  });
}
