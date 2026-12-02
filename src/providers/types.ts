import type { ConfigSource } from "../config/types";
import type { PlatformRuntime } from "../platform/platformRuntime";
import type { WidgetCatalog } from "../widgets/define";
import type { CollectorTable } from "./collectors";

export type AgentType = "antigravity" | "claude";

export interface ProviderRenderRequest {
  input: string;
  /** Optional already-parsed JSON value from `readBoundedStdin` to avoid a second `JSON.parse`. */
  parsedInput?: unknown;
  agent?: AgentType;
  configSource?: ConfigSource;
}

export interface ProviderRegistryDependencies {
  runtime?: PlatformRuntime;
  /**
   * The catalog this registry renders against. Defaults to the frozen `WIDGETS`.
   *
   * A seam, not a mutation point: a test that wants one widget to behave differently assembles a
   * second catalog and hands it in, instead of writing into a Map the rest of the suite shares.
   */
  catalog?: WidgetCatalog;
  /**
   * The collector table this registry takes readings through. Defaults to `COLLECTORS`.
   *
   * The same kind of seam as {@link catalog}, and it exists for the same reason: the properties
   * that matter about collection (at most once, only when asked for, deferred last) are about
   * *when* a collector runs, and a table you cannot wrap is a table whose timing you cannot pin.
   */
  collectors?: CollectorTable;
}
