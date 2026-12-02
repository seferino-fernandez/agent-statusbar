import { describe, expect, test } from "bun:test";
import { parseWaitArgs, probeNpmPackage, waitForNpmPackages } from "../../scripts/wait-for-npm";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/vnd.npm.install-v1+json" },
  });
}

describe("parseWaitArgs", () => {
  test("parses version, optional dist-tag, polling controls, and package names", () => {
    const parsed = parseWaitArgs([
      "--version=0.3.0",
      "--dist-tag=latest",
      "--interval-ms=2500",
      "--timeout-ms=120000",
      "--registry=https://registry.example.test/",
      "agent-statusbar-darwin-arm64",
      "agent-statusbar-linux-x64",
    ]);

    expect(parsed).toEqual({
      version: "0.3.0",
      distTag: "latest",
      intervalMs: 2500,
      timeoutMs: 120_000,
      registry: "https://registry.example.test",
      packages: ["agent-statusbar-darwin-arm64", "agent-statusbar-linux-x64"],
    });
  });

  test("rejects missing version, missing packages, unknown flags, and invalid durations", () => {
    expect(() => parseWaitArgs(["agent-statusbar"])).toThrow("Missing required --version");
    expect(() => parseWaitArgs(["--version=0.3.0"])).toThrow("At least one package name");
    expect(() => parseWaitArgs(["--version=0.3.0", "--bogus", "agent-statusbar"])).toThrow(
      "Unknown option: --bogus",
    );
    expect(() => parseWaitArgs(["--version=0.3.0", "--interval-ms=0", "agent-statusbar"])).toThrow(
      "--interval-ms must be a positive integer",
    );
    expect(() => parseWaitArgs(["--version=0.3.0", "--timeout-ms=-5", "agent-statusbar"])).toThrow(
      "--timeout-ms must be a positive integer",
    );
  });
});

describe("probeNpmPackage", () => {
  test("queries the abbreviated install manifest and verifies tarball reachability via HEAD", async () => {
    const seenRequests: Array<{ url: string; method: string; accept: string | null }> = [];
    const tarballUrl =
      "https://registry.npmjs.org/agent-statusbar-darwin-arm64/-/agent-statusbar-darwin-arm64-0.3.0.tgz";

    const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      seenRequests.push({
        url,
        method: init?.method ?? "GET",
        accept: headers.get("accept"),
      });
      if (url === tarballUrl) {
        return new Response(null, { status: 200 });
      }
      return jsonResponse({
        "dist-tags": { latest: "0.3.0" },
        versions: {
          "0.3.0": { dist: { tarball: tarballUrl } },
        },
      });
    };

    const result = await probeNpmPackage("agent-statusbar-darwin-arm64", "0.3.0", {
      distTag: "latest",
      fetchFn,
    });

    expect(result).toEqual({ ready: true });
    expect(seenRequests).toEqual([
      {
        url: "https://registry.npmjs.org/agent-statusbar-darwin-arm64",
        method: "GET",
        accept: "application/vnd.npm.install-v1+json, application/json;q=0.8",
      },
      {
        url: tarballUrl,
        method: "HEAD",
        accept: null,
      },
    ]);
  });

  test("reports not ready when manifest version is missing, dist-tag lags, or tarball HEAD fails", async () => {
    const tarballUrl = "https://registry.npmjs.org/pkg/-/pkg-0.3.0.tgz";

    const missingVersion = await probeNpmPackage("pkg", "0.3.0", {
      fetchFn: async () =>
        jsonResponse({
          "dist-tags": { latest: "0.2.0" },
          versions: {
            "0.2.0": { dist: { tarball: "https://registry.npmjs.org/pkg/-/pkg-0.2.0.tgz" } },
          },
        }),
    });
    expect(missingVersion.ready).toBe(false);
    expect(missingVersion.reason).toContain("0.3.0 not yet in manifest");

    const laggingTag = await probeNpmPackage("pkg", "0.3.0", {
      distTag: "latest",
      fetchFn: async () =>
        jsonResponse({
          "dist-tags": { latest: "0.2.0" },
          versions: { "0.3.0": { dist: { tarball: tarballUrl } } },
        }),
    });
    expect(laggingTag.ready).toBe(false);
    expect(laggingTag.reason).toContain('dist-tag "latest" is 0.2.0');

    const missingTarball = await probeNpmPackage("pkg", "0.3.0", {
      fetchFn: async (url) =>
        url === tarballUrl
          ? new Response(null, { status: 404 })
          : jsonResponse({
              "dist-tags": { latest: "0.3.0" },
              versions: { "0.3.0": { dist: { tarball: tarballUrl } } },
            }),
    });
    expect(missingTarball.ready).toBe(false);
    expect(missingTarball.reason).toContain("tarball HEAD HTTP 404");
  });
});

describe("waitForNpmPackages", () => {
  test("waits until lagging platform packages become live and stops re-polling already-ready ones", async () => {
    let now = 0;
    let round = 0;
    const pollsByPackage = new Map<string, number>();
    const logs: Array<string> = [];

    const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
      if (init?.method === "HEAD") {
        // Simulate CDN tarball lag on darwin-arm64 until round 3 even after manifest updates on round 2.
        if (url.includes("darwin-arm64") && round < 3) {
          return new Response(null, { status: 404 });
        }
        return new Response(null, { status: 200 });
      }

      const pkg = url.slice(url.lastIndexOf("/") + 1);
      pollsByPackage.set(pkg, (pollsByPackage.get(pkg) ?? 0) + 1);

      if (pkg === "agent-statusbar-darwin-arm64" && round === 0) {
        throw new Error("transient socket reset");
      }
      if (pkg === "agent-statusbar-darwin-arm64" && round < 2) {
        return jsonResponse({
          versions: {
            "0.2.0": { dist: { tarball: `https://registry.npmjs.org/${pkg}/-/${pkg}-0.2.0.tgz` } },
          },
        });
      }

      return jsonResponse({
        versions: {
          "0.3.0": { dist: { tarball: `https://registry.npmjs.org/${pkg}/-/${pkg}-0.3.0.tgz` } },
        },
      });
    };

    await waitForNpmPackages({
      packages: ["agent-statusbar-linux-x64", "agent-statusbar-darwin-arm64"],
      version: "0.3.0",
      intervalMs: 5000,
      timeoutMs: 60_000,
      fetchFn,
      nowFn: () => now,
      sleepFn: async (ms) => {
        now += ms;
        round += 1;
      },
      logFn: (line) => logs.push(line),
    });

    expect(pollsByPackage.get("agent-statusbar-linux-x64")).toBe(1);
    expect(pollsByPackage.get("agent-statusbar-darwin-arm64")).toBe(4);
    expect(logs.some((line) => line.includes("✓ agent-statusbar-linux-x64@0.3.0 is live"))).toBe(
      true,
    );
    expect(logs.some((line) => line.includes("✓ agent-statusbar-darwin-arm64@0.3.0 is live"))).toBe(
      true,
    );
  });

  test("throws a descriptive timeout error naming packages that never propagated", async () => {
    let now = 0;
    let caught: unknown;
    try {
      await waitForNpmPackages({
        packages: ["agent-statusbar-darwin-arm64"],
        version: "0.3.0",
        intervalMs: 5000,
        timeoutMs: 10_000,
        fetchFn: async () => jsonResponse({ versions: {} }),
        nowFn: () => now,
        sleepFn: async (ms) => {
          now += ms;
        },
        logFn: () => {},
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(
      "Timed out after 10s waiting for npm packages: agent-statusbar-darwin-arm64@0.3.0",
    );
  });
});
