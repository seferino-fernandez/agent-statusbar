import type { AgentType } from "./types";

/**
 * Which preset each provider defaults to.
 *
 * Lives as a dependency-free leaf so callers outside the render path (`ConfigStore`,
 * `agent-panel`, `config` subcommands) can read the provider default presets without pulling
 * provider adapters, wire normalization, or status-line modules onto their module graph.
 * Each adapter reads its own `metadata.defaultPreset` from this table so the mapping has one owner.
 */
export const PROVIDER_DEFAULT_PRESETS: Readonly<Record<AgentType, string>> = Object.freeze({
  antigravity: "default",
  claude: "default",
});
