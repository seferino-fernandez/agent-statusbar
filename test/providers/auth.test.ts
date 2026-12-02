import { describe, expect, test } from "bun:test";
import { authInfoFromAccount, getAuthInfo } from "../../src/providers/auth";
import { formatAuthSegment } from "../../src/widgets/catalog/auth";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";

const HOME = "/test/home";
const CONFIG_PATH = `${HOME}/.claude.json`;

class AuthRuntime extends MockPlatformRuntime {
  constructor(env: Record<string, string | undefined> = {}) {
    super({ env });
  }

  override homedir(): string {
    return HOME;
  }
}

function account(emailAddress: string): string {
  return JSON.stringify({ oauthAccount: { emailAddress } });
}

function runtimeWithConfig(
  content: string,
  env: Record<string, string | undefined> = {},
): AuthRuntime {
  const runtime = new AuthRuntime(env);
  runtime.writeFileSync(CONFIG_PATH, content);
  return runtime;
}

const withTier = (organizationRateLimitTier: string) =>
  runtimeWithConfig(
    JSON.stringify({
      oauthAccount: { emailAddress: "ada@example.com", organizationRateLimitTier },
    }),
  );

describe("getAuthInfo", () => {
  test("reads Claude Code's OAuth email and subscription details", () => {
    const runtime = runtimeWithConfig(
      JSON.stringify({
        oauthAccount: {
          emailAddress: "yukinoshita@example.com",
          displayName: "Yuki",
          organizationType: "claude_max",
          organizationRateLimitTier: "default_claude_max_20x",
        },
      }),
    );

    expect(getAuthInfo(runtime)).toEqual({
      email: "yukinoshita@example.com",
      displayEmail: "yukinosh…",
      plan: "Claude Max",
      tier: "20x",
    });
  });

  test.each([
    ["claude__max", "Claude Max"],
    ["_pro_", "Pro"],
  ])("skips the empty segments of an organizationType of %j", (organizationType, plan) => {
    const runtime = runtimeWithConfig(
      JSON.stringify({ oauthAccount: { emailAddress: "ada@example.com", organizationType } }),
    );

    expect(getAuthInfo(runtime)).toEqual({ email: "ada@example.com", displayEmail: "ada", plan });
  });

  test("states no plan for an organizationType made only of separators", () => {
    const runtime = runtimeWithConfig(
      JSON.stringify({
        oauthAccount: { emailAddress: "ada@example.com", organizationType: "___" },
      }),
    );

    expect(getAuthInfo(runtime)).toEqual({ email: "ada@example.com", displayEmail: "ada" });
  });

  test("resolves a relative CLAUDE_CONFIG_DIR against the runtime's cwd", () => {
    const runtime = new AuthRuntime({ CLAUDE_CONFIG_DIR: "claude-config" });
    runtime.setCwd("/test/workspace");
    runtime.writeFileSync(
      "/test/workspace/claude-config/.claude.json",
      JSON.stringify({ oauthAccount: { emailAddress: "relative@example.com" } }),
    );

    expect(getAuthInfo(runtime)).toEqual({
      email: "relative@example.com",
      displayEmail: "relative",
    });
  });

  test("reads .claude.json inside an absolute CLAUDE_CONFIG_DIR, not the home's", () => {
    const runtime = runtimeWithConfig(account("home@example.com"), {
      CLAUDE_CONFIG_DIR: "/alt/claude",
    });
    runtime.writeFileSync("/alt/claude/.claude.json", account("inside@example.com"));

    expect(getAuthInfo(runtime)?.email).toBe("inside@example.com");
  });

  test("never reads the file beside the CLAUDE_CONFIG_DIR directory", () => {
    const runtime = runtimeWithConfig(account("home@example.com"), {
      CLAUDE_CONFIG_DIR: "/alt/claude",
    });
    runtime.writeFileSync("/alt/claude.json", account("beside@example.com"));

    expect(getAuthInfo(runtime)).toBeNull();
  });

  test("does not expand a literal ~ in CLAUDE_CONFIG_DIR", () => {
    const runtime = runtimeWithConfig(account("home@example.com"), { CLAUDE_CONFIG_DIR: "~/alt" });
    runtime.setCwd("/w");
    runtime.writeFileSync(`${HOME}/alt/.claude.json`, account("expanded@example.com"));
    runtime.writeFileSync("/w/~/alt/.claude.json", account("literal@example.com"));

    expect(getAuthInfo(runtime)?.email).toBe("literal@example.com");
  });

  test("treats a bare ~ in CLAUDE_CONFIG_DIR as a directory under the cwd, not the home", () => {
    const runtime = runtimeWithConfig(account("home@example.com"), { CLAUDE_CONFIG_DIR: "~" });
    runtime.setCwd("/w");

    expect(getAuthInfo(runtime)).toBeNull();

    runtime.writeFileSync("/w/~/.claude.json", account("literal@example.com"));
    expect(getAuthInfo(runtime)?.email).toBe("literal@example.com");
  });

  test.each(["", "   "])(
    "falls back to the home's .claude.json when CLAUDE_CONFIG_DIR is %j",
    (value) => {
      const runtime = runtimeWithConfig(account("home@example.com"), { CLAUDE_CONFIG_DIR: value });

      expect(getAuthInfo(runtime)?.email).toBe("home@example.com");
    },
  );

  test("trims the padding around CLAUDE_CONFIG_DIR", () => {
    const runtime = new AuthRuntime({ CLAUDE_CONFIG_DIR: "  /alt/claude  " });
    runtime.writeFileSync("/alt/claude/.claude.json", account("trimmed@example.com"));

    expect(getAuthInfo(runtime)?.email).toBe("trimmed@example.com");
  });

  test("trims the padding around the runtime home", () => {
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => " /h ";
    runtime.writeFileSync("/h/.claude.json", account("padded@example.com"));

    expect(getAuthInfo(runtime)).toEqual({ email: "padded@example.com", displayEmail: "padded" });
  });

  test("returns null when the runtime home is only whitespace and CLAUDE_CONFIG_DIR is unset", () => {
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "   ";
    runtime.writeFileSync("/.claude.json", account("root@example.com"));
    runtime.writeFileSync("/mock/cwd/.claude.json", account("cwd@example.com"));
    // The path an untrimmed home would name.
    runtime.writeFileSync("   /.claude.json", account("blank@example.com"));

    expect(getAuthInfo(runtime)).toBeNull();
  });

  test("reads an absolute CLAUDE_CONFIG_DIR when the runtime reports no home", () => {
    const runtime = new MockPlatformRuntime({ env: { CLAUDE_CONFIG_DIR: "/alt/claude" } });
    runtime.homedir = () => "";
    runtime.writeFileSync("/alt/claude/.claude.json", account("homeless@example.com"));

    expect(getAuthInfo(runtime)?.email).toBe("homeless@example.com");
  });

  test("returns null with no home and no CLAUDE_CONFIG_DIR", () => {
    const runtime = new MockPlatformRuntime();
    runtime.homedir = () => "";
    runtime.writeFileSync("/.claude.json", account("root@example.com"));
    runtime.writeFileSync("/mock/cwd/.claude.json", account("cwd@example.com"));

    expect(getAuthInfo(runtime)).toBeNull();
  });

  test("returns null when Claude Code's configuration is absent", () => {
    expect(getAuthInfo(new AuthRuntime())).toBeNull();
  });

  test("returns null for malformed configuration", () => {
    expect(getAuthInfo(runtimeWithConfig("{not JSON"))).toBeNull();
  });

  test("keeps the rest of the account when its rate-limit tier names no multiplier", () => {
    const runtime = runtimeWithConfig(
      JSON.stringify({
        oauthAccount: {
          emailAddress: "ada@example.com",
          organizationType: "claude_pro",
          organizationRateLimitTier: "default_claude_ai",
        },
      }),
    );

    const info = getAuthInfo(runtime);
    expect(info).toEqual({ email: "ada@example.com", displayEmail: "ada", plan: "Claude Pro" });
    expect(formatAuthSegment(info)).toBe("Claude Pro · ada");
  });

  test("takes the tier only from a multiplier that ends the rate-limit tier", () => {
    expect(getAuthInfo(withTier("default_5x_beta"))).toEqual({
      email: "ada@example.com",
      displayEmail: "ada",
    });
    expect(getAuthInfo(withTier("x_5x_20x"))).toEqual({
      email: "ada@example.com",
      displayEmail: "ada",
      tier: "20x",
    });
  });

  test("caps only the email local-part for display", () => {
    const runtime = runtimeWithConfig(
      JSON.stringify({ oauthAccount: { emailAddress: "1234567890@long-domain.example" } }),
    );

    expect(getAuthInfo(runtime)).toEqual({
      email: "1234567890@long-domain.example",
      displayEmail: "12345678…",
    });
  });

  test("shows a local part of exactly nine columns whole", () => {
    const runtime = runtimeWithConfig(
      JSON.stringify({ oauthAccount: { emailAddress: "123456789@example.com" } }),
    );

    expect(getAuthInfo(runtime)?.displayEmail).toBe("123456789");
  });

  test("caps a wide local part at nine columns, the ellipsis included", () => {
    const runtime = runtimeWithConfig(
      JSON.stringify({ oauthAccount: { emailAddress: "项目目录测试文件@example.com" } }),
    );

    // Eight CJK characters are sixteen columns; four of them and the ellipsis are nine.
    expect(getAuthInfo(runtime)?.displayEmail).toBe("项目目录…");
  });

  test("never splits a ZWJ emoji when capping the local part", () => {
    const runtime = runtimeWithConfig(
      JSON.stringify({ oauthAccount: { emailAddress: "abcdefg👨‍👩‍👧‍👦xyz@example.com" } }),
    );

    // The two-column family would end at column nine, leaving no room for the ellipsis.
    expect(getAuthInfo(runtime)?.displayEmail).toBe("abcdefg…");
  });

  test("API-key authentication takes precedence over a stale OAuth account", () => {
    const runtime = runtimeWithConfig(
      JSON.stringify({
        oauthAccount: {
          emailAddress: "stale@example.com",
          organizationType: "claude_max",
          organizationRateLimitTier: "default_claude_max_20x",
        },
      }),
      { ANTHROPIC_API_KEY: "sk-ant-test" },
    );

    expect(getAuthInfo(runtime)).toEqual({
      method: "API Key",
    });
  });

  test.each(["", "   "])("an ANTHROPIC_API_KEY of %j leaves the OAuth account in force", (key) => {
    const runtime = runtimeWithConfig(
      JSON.stringify({
        oauthAccount: {
          emailAddress: "ada@example.com",
          organizationType: "claude_max",
          organizationRateLimitTier: "default_claude_max_20x",
        },
      }),
      { ANTHROPIC_API_KEY: key },
    );

    expect(getAuthInfo(runtime)).toEqual({
      email: "ada@example.com",
      displayEmail: "ada",
      plan: "Claude Max",
      tier: "20x",
    });
  });

  test("sanitizes ANSI escapes in values read from Claude Code's configuration", () => {
    const runtime = runtimeWithConfig(
      JSON.stringify({ oauthAccount: { emailAddress: "\u001b[31mada@example.com\u001b[0m" } }),
    );

    expect(getAuthInfo(runtime)).toEqual({
      email: "ada@example.com",
      displayEmail: "ada",
    });
  });

  test("falls back to displayName when emailAddress is unavailable", () => {
    const runtime = runtimeWithConfig(
      JSON.stringify({ oauthAccount: { displayName: "Ada Lovelace" } }),
    );

    expect(getAuthInfo(runtime)).toEqual({ displayName: "Ada Lovelace" });
  });

  test("is null when the account states nothing it can fill", () => {
    expect(getAuthInfo(runtimeWithConfig(JSON.stringify({ oauthAccount: {} })))).toBeNull();
    expect(
      getAuthInfo(runtimeWithConfig(JSON.stringify({ oauthAccount: { organizationType: "___" } }))),
    ).toBeNull();
    expect(
      getAuthInfo(
        runtimeWithConfig(
          JSON.stringify({ oauthAccount: { organizationRateLimitTier: "default_claude_ai" } }),
        ),
      ),
    ).toBeNull();
  });
});

describe("authInfoFromAccount", () => {
  test("caps the local part exactly as getAuthInfo does for the same address", () => {
    const email = "1234567890@long-domain.example";
    const fromConfig = getAuthInfo(
      runtimeWithConfig(JSON.stringify({ oauthAccount: { emailAddress: email } })),
    );

    expect(authInfoFromAccount({ email })).toEqual({ email, displayEmail: "12345678…" });
    expect(authInfoFromAccount({ email })).toEqual(fromConfig);
    expect(authInfoFromAccount({ email: "项目目录测试文件@example.com" })?.displayEmail).toBe(
      "项目目录…",
    );
  });

  test("sanitizes the email as Claude's configuration values are sanitized", () => {
    expect(authInfoFromAccount({ email: "\u001b[31mada@example.com\u001b[0m" })).toEqual({
      email: "ada@example.com",
      displayEmail: "ada",
    });
  });

  test("spells the plan tier as the model badge does", () => {
    expect(authInfoFromAccount({ email: "user@example.test", planTier: "Google AI Pro" })).toEqual({
      email: "user@example.test",
      displayEmail: "user",
      plan: "Pro",
    });
    expect(authInfoFromAccount({ planTier: "Google AI Pro" })).toEqual({ plan: "Pro" });
  });

  test("is null when the account states nothing it can fill", () => {
    expect(authInfoFromAccount(undefined)).toBeNull();
    expect(authInfoFromAccount({})).toBeNull();
    expect(authInfoFromAccount({ email: "  ", planTier: "" })).toBeNull();
  });
});
