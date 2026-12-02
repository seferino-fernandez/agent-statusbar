import type { AgentType } from "../providers/types";
import type { ParsedArguments } from "./args";

/** The agents `--agent=` can name, and the order `both` shows them in. */
const SELECTABLE_AGENTS: ReadonlyArray<AgentType> = ["antigravity", "claude"];

/** How `preview` and `legend` name an agent above the output drawn for it. */
export const AGENT_LABELS: Readonly<Record<AgentType, string>> = {
  antigravity: "Antigravity",
  claude: "Claude Code",
};

/**
 * Reads `--agent`, defaulting to both providers.
 *
 * The zero-argument command demonstrates the one shared HUD across its full provider
 * surface. Reusing `SELECTABLE_AGENTS` also keeps the bare default in the same deterministic order as
 * explicit `--agent=both`; the byte-exact preview test holds all three widths in place. `preview`
 * and `legend` share this reading so the flag means the same thing to both.
 */
export function selectAgents(
  args: ParsedArguments,
): { agents: ReadonlyArray<AgentType> } | { error: string } {
  const value = args.values.get("--agent");
  if (value === undefined) {
    return { agents: SELECTABLE_AGENTS };
  }

  if (value === "both") {
    return { agents: SELECTABLE_AGENTS };
  }
  const agent = SELECTABLE_AGENTS.find((candidate) => candidate === value);
  if (agent) {
    return { agents: [agent] };
  }
  return {
    error: `Unknown --agent value '${value}'. Valid values: claude, antigravity, both.`,
  };
}
