/**
 * The one place an account becomes `AuthInfo`, from either of its two sources.
 *
 * `getAuthInfo` is Claude Code's: its local configuration, which is user-controlled, so it only
 * reads it and treats every failure as absent information. `authInfoFromAccount` is
 * Antigravity's: the `account` fact its payload states, which never touches the filesystem or the
 * environment. The `account` collector picks one by provider; both sanitize and cap identically,
 * so callers can render whichever fields are available without risking a status-line failure.
 */

import path from "node:path";
import { truncateColumns } from "../text/ansi";
import { configuredClaudeConfigDir } from "./claudeConfigDir";
import { formatPlanTier } from "../text/format";
import { getDefaultPlatformRuntime } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { sanitizeDisplayText } from "../text/sanitize";

/** Columns an email local part may take: eight of text and the `…` that marks a cut. */
const DISPLAY_LOCAL_PART_MAX_COLUMNS = 9;
const AUTH_VALUE_MAX_COLUMNS = 128;

export interface AuthInfo {
  /** Authentication method when the account is not an OAuth one; only Claude Code sets it. */
  method?: string;
  /** Full email address of the account, from either provider's source. */
  email?: string;
  /** Email local-part capped for a compact status-line display. */
  displayEmail?: string;
  /** Profile name, used when an email address is unavailable; only Claude Code records one. */
  displayName?: string;
  /** Human-readable subscription label, such as "Claude Max" or "Pro", from either provider. */
  plan?: string;
  /** Rate-limit multiplier, such as "20x", when the source records one; only Claude Code does. */
  tier?: string;
}

function hasApiKey(runtime: PlatformRuntime): boolean {
  const apiKey = runtime.env("ANTHROPIC_API_KEY");
  return typeof apiKey === "string" && apiKey.trim().length > 0;
}

function readSanitizedConfigString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const sanitized = sanitizeDisplayText(value, {
    mode: "strip",
    trim: true,
    maxLength: AUTH_VALUE_MAX_COLUMNS,
  });
  return sanitized === "" ? undefined : sanitized;
}

function readEnvString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Claude Code's account file: `.claude.json` inside the `CLAUDE_CONFIG_DIR` directory when that is
 * set, else in the home directory; `null` when neither is known.
 */
function getConfigPath(runtime: PlatformRuntime): string | null {
  const directory = configuredClaudeConfigDir(runtime) ?? readEnvString(runtime.homedir());
  return directory ? path.join(directory, ".claude.json") : null;
}

function formatPlan(organizationType: string): string {
  return organizationType
    .split("_")
    .filter(Boolean)
    .map((word) => `${word[0]?.toUpperCase()}${word.slice(1)}`)
    .join(" ");
}

function extractTier(rateLimitTier: string): string | undefined {
  return /_(\d+x)$/i.exec(rateLimitTier)?.[1];
}

function truncateEmailLocalPart(email: string): string {
  const localPart = email.split("@", 1)[0] ?? "";
  return truncateColumns(localPart, DISPLAY_LOCAL_PART_MAX_COLUMNS, "…");
}

/**
 * Read the active Claude Code OAuth account without modifying the filesystem. Missing,
 * unreadable, malformed, or structurally invalid configuration is indistinguishable from no
 * account, so callers never need to handle an error path.
 */
export function getAuthInfo(
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): AuthInfo | null {
  try {
    // oauthAccount can remain in claude.json after the user switches to API-key authentication.
    if (hasApiKey(runtime)) {
      return { method: "API Key" };
    }

    const configPath = getConfigPath(runtime);
    if (!configPath) {
      return null;
    }

    const parsed: unknown = JSON.parse(runtime.readFileSync(configPath));
    if (!parsed || typeof parsed !== "object") {
      return null;
    }

    const account = (parsed as Record<string, unknown>).oauthAccount;
    if (!account || typeof account !== "object") {
      return null;
    }

    const oauthAccount = account as Record<string, unknown>;
    const email = readSanitizedConfigString(oauthAccount.emailAddress);
    const displayName = readSanitizedConfigString(oauthAccount.displayName);
    const organizationType = readSanitizedConfigString(oauthAccount.organizationType);
    const rateLimitTier = readSanitizedConfigString(oauthAccount.organizationRateLimitTier);

    const info: AuthInfo = {};
    if (email) {
      info.email = email;
      info.displayEmail = truncateEmailLocalPart(email);
    } else if (displayName) {
      info.displayName = displayName;
    }
    if (organizationType) {
      const plan = formatPlan(organizationType);
      if (plan) {
        info.plan = plan;
      }
    }
    if (rateLimitTier) {
      const tier = extractTier(rateLimitTier);
      if (tier) {
        info.tier = tier;
      }
    }

    return Object.keys(info).length > 0 ? info : null;
  } catch {
    return null;
  }
}

/**
 * Turn a provider-stated account (Antigravity's `HudSnapshot.account`) into `AuthInfo`.
 *
 * The email is sanitized and its local part capped exactly as `getAuthInfo` does for Claude's
 * configuration, and the plan tier is spelled by `formatPlanTier`, as the model badge spells it.
 * Reads nothing else: no configuration file and no `ANTHROPIC_API_KEY`, because neither belongs
 * to the agent that stated this account. Nothing to fill is `null`, not an empty object.
 */
export function authInfoFromAccount(
  account: { email?: string; planTier?: string } | undefined,
): AuthInfo | null {
  if (!account) {
    return null;
  }
  const info: AuthInfo = {};
  const email = readSanitizedConfigString(account.email);
  if (email) {
    info.email = email;
    info.displayEmail = truncateEmailLocalPart(email);
  }
  const plan = account.planTier === undefined ? "" : formatPlanTier(account.planTier);
  if (plan) {
    info.plan = plan;
  }
  return Object.keys(info).length > 0 ? info : null;
}
