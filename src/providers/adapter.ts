import type { HudSnapshot } from "./snapshot";
import type { AgentType } from "./types";

interface ProviderMetadata {
  readonly id: AgentType;
  readonly displayName: string;
  readonly defaultPreset: string;
  /**
   * First-pass discriminator. True when the payload carries a field this provider owns *and* that
   * field holds a type the provider can read. A lone match here wins the payload outright.
   */
  readonly matches: (payload: Readonly<Record<string, unknown>>) => boolean;
  /**
   * Second-pass discriminator, consulted only when {@link matches} claimed the payload for nobody.
   * True when the payload carries a field this provider owns, ignoring that field's type, so a
   * present-but-malformed discriminator still names its provider instead of falling through to
   * the fallback string. The exception is a discriminator whose meaning lives in its value
   * rather than its presence, as Antigravity's `product` does: that one keeps its value check
   * in both passes. Must accept every payload {@link matches} accepts.
   */
  readonly matchesByPresence: (payload: Readonly<Record<string, unknown>>) => boolean;
}

/**
 * Closed internal adapter seam. Only ProviderRegistry owns or invokes these adapters.
 *
 * An adapter's whole job is to recognize a payload and normalize it onto `HudSnapshot`, presentation
 * included. What a provider can supply is the collectors' statement (`src/providers/collectors.ts`),
 * not the adapter's; an adapter describes only its own work.
 */
export interface ProviderAdapter {
  readonly metadata: ProviderMetadata;
  /**
   * Normalizes one payload onto `HudSnapshot`. `now` is the render clock ProviderRegistry captured:
   * a wire value relative to the present, such as Antigravity's `reset_in_seconds`, is
   * made absolute against it, so the snapshot and every widget measure from the same instant.
   */
  createSnapshot(payload: Readonly<Record<string, unknown>>, now: Date): HudSnapshot | null;
}
