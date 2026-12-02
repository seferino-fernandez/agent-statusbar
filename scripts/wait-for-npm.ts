/**
 * Poll the npm registry until every requested `<package>@<version>` is actually
 * resolvable in the abbreviated install manifest (`application/vnd.npm.install-v1+json`)
 * and its tarball URL responds OK to a `HEAD` request.
 *
 * npm processes published packages asynchronously (especially ~40–55 MB binary tarballs),
 * so a small parent package published right after its platform `optionalDependencies` can
 * otherwise become visible on the registry minutes before the binary packages do.
 *
 * Usage:
 *   bun scripts/wait-for-npm.ts --version=0.3.0 [--dist-tag=latest] [--interval-ms=5000] [--timeout-ms=600000] <pkg> [...]
 */

const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const DEFAULT_INTERVAL_MS = 5000;
const DEFAULT_TIMEOUT_MS = 600_000;
const INSTALL_MANIFEST_ACCEPT = "application/vnd.npm.install-v1+json, application/json;q=0.8";

interface AbbreviatedManifest {
  readonly "dist-tags"?: Readonly<Record<string, unknown>>;
  readonly versions?: Readonly<
    Record<
      string,
      {
        readonly dist?: {
          readonly tarball?: unknown;
        };
      }
    >
  >;
}

export interface WaitForNpmOptions {
  readonly packages: ReadonlyArray<string>;
  readonly version: string;
  readonly distTag?: string;
  readonly registry?: string;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly nowFn?: () => number;
  readonly logFn?: (line: string) => void;
}

export interface PackageProbeResult {
  readonly ready: boolean;
  readonly reason?: string;
}

export interface ParsedWaitArgs {
  readonly packages: ReadonlyArray<string>;
  readonly version: string;
  readonly distTag?: string;
  readonly registry: string;
  readonly intervalMs: number;
  readonly timeoutMs: number;
}

function parsePositiveInt(raw: string, flagName: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${flagName} must be a positive integer (got "${raw}")`);
  }
  return value;
}

export function parseWaitArgs(argv: ReadonlyArray<string>): ParsedWaitArgs {
  let version: string | undefined;
  let distTag: string | undefined;
  let registry = DEFAULT_REGISTRY;
  let intervalMs = DEFAULT_INTERVAL_MS;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  const packages: Array<string> = [];

  for (const arg of argv) {
    if (arg.startsWith("--version=")) {
      version = arg.slice("--version=".length);
    } else if (arg.startsWith("--dist-tag=")) {
      distTag = arg.slice("--dist-tag=".length);
    } else if (arg.startsWith("--registry=")) {
      registry = arg.slice("--registry=".length).replace(/\/+$/, "");
    } else if (arg.startsWith("--interval-ms=")) {
      intervalMs = parsePositiveInt(arg.slice("--interval-ms=".length), "--interval-ms");
    } else if (arg.startsWith("--timeout-ms=")) {
      timeoutMs = parsePositiveInt(arg.slice("--timeout-ms=".length), "--timeout-ms");
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (arg.length > 0) {
      packages.push(arg);
    }
  }

  if (!version) {
    throw new Error("Missing required --version=<semver> option");
  }
  if (packages.length === 0) {
    throw new Error("At least one package name must be provided");
  }

  return {
    packages,
    version,
    ...(distTag ? { distTag } : {}),
    registry,
    intervalMs,
    timeoutMs,
  };
}

/**
 * Probe one package on the npm registry to check whether `version` (and optional `distTag`)
 * is published in the abbreviated install manifest and its tarball is reachable.
 */
export async function probeNpmPackage(
  packageName: string,
  version: string,
  options: {
    readonly distTag?: string;
    readonly registry?: string;
    readonly fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
  } = {},
): Promise<PackageProbeResult> {
  const registry = (options.registry ?? DEFAULT_REGISTRY).replace(/\/+$/, "");
  const fetchFn = options.fetchFn ?? fetch;
  const manifestUrl = `${registry}/${encodeURIComponent(packageName)}`;

  let manifestRes: Response;
  try {
    manifestRes = await fetchFn(manifestUrl, {
      method: "GET",
      headers: {
        Accept: INSTALL_MANIFEST_ACCEPT,
        "Cache-Control": "no-cache",
      },
    });
  } catch (error) {
    return {
      ready: false,
      reason: `manifest fetch error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!manifestRes.ok) {
    return { ready: false, reason: `manifest HTTP ${manifestRes.status}` };
  }

  let manifest: AbbreviatedManifest;
  try {
    manifest = (await manifestRes.json()) as AbbreviatedManifest;
  } catch (error) {
    return {
      ready: false,
      reason: `invalid manifest JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const versionEntry = manifest.versions?.[version];
  const tarballUrl = versionEntry?.dist?.tarball;
  if (typeof tarballUrl !== "string" || tarballUrl.length === 0) {
    return { ready: false, reason: `version ${version} not yet in manifest` };
  }

  if (options.distTag) {
    const actualTagVersion = manifest["dist-tags"]?.[options.distTag];
    if (actualTagVersion !== version) {
      const actualLabel = typeof actualTagVersion === "string" ? actualTagVersion : "unset";
      return {
        ready: false,
        reason: `dist-tag "${options.distTag}" is ${actualLabel} (expected ${version})`,
      };
    }
  }

  let tarballRes: Response;
  try {
    tarballRes = await fetchFn(tarballUrl, {
      method: "HEAD",
      headers: { "Cache-Control": "no-cache" },
    });
  } catch (error) {
    return {
      ready: false,
      reason: `tarball HEAD error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!tarballRes.ok) {
    return { ready: false, reason: `tarball HEAD HTTP ${tarballRes.status}` };
  }

  return { ready: true };
}

/**
 * Wait until every package in `options.packages` is live on npm at `options.version`.
 * Throws if any package is still unavailable when `timeoutMs` elapses.
 */
export async function waitForNpmPackages(options: WaitForNpmOptions): Promise<void> {
  const registry = (options.registry ?? DEFAULT_REGISTRY).replace(/\/+$/, "");
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;
  const sleepFn =
    options.sleepFn ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const nowFn = options.nowFn ?? Date.now;
  const logFn = options.logFn ?? console.log;

  const startMs = nowFn();
  const pending = new Set<string>(options.packages);
  const lastReasons = new Map<string, string>();

  for (;;) {
    const batch = [...pending];
    const results = await Promise.all(
      batch.map(async (pkg) => ({
        pkg,
        result: await probeNpmPackage(pkg, options.version, {
          ...(options.distTag ? { distTag: options.distTag } : {}),
          registry,
          fetchFn,
        }),
      })),
    );

    const elapsedSec = Math.max(0, Math.round((nowFn() - startMs) / 1000));
    for (const { pkg, result } of results) {
      if (result.ready) {
        pending.delete(pkg);
        lastReasons.delete(pkg);
        const tagNote = options.distTag ? ` (dist-tag ${options.distTag})` : "";
        logFn(`✓ ${pkg}@${options.version}${tagNote} is live on npm (${elapsedSec}s)`);
      } else {
        lastReasons.set(pkg, result.reason ?? "unavailable");
      }
    }

    if (pending.size === 0) {
      return;
    }

    const elapsedMs = nowFn() - startMs;
    if (elapsedMs >= timeoutMs) {
      const details = [...pending]
        .map((pkg) => `${pkg}@${options.version} (${lastReasons.get(pkg) ?? "unavailable"})`)
        .join(", ");
      throw new Error(
        `Timed out after ${Math.round(elapsedMs / 1000)}s waiting for npm packages: ${details}`,
      );
    }

    const summary = [...pending]
      .map((pkg) => `${pkg} (${lastReasons.get(pkg) ?? "unavailable"})`)
      .join(", ");
    logFn(`Waiting for npm propagation (${elapsedSec}s elapsed): ${summary}`);
    await sleepFn(Math.min(intervalMs, Math.max(0, timeoutMs - elapsedMs)));
  }
}

async function main(): Promise<number> {
  const parsed = parseWaitArgs(process.argv.slice(2));
  await waitForNpmPackages(parsed);
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
