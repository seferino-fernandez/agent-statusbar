import path from "node:path";
import { getDefaultPlatformRuntime, xdgBaseDirectory } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { resolveTrustedProviderDefault } from "./cascade";
import { UNMAPPED_AGENT_FALLBACK_PRESET } from "./types";
import type { AuthoredConfigSource, ConfigReport, ConfigResolution, ConfigSource } from "./types";

interface DiscoveredSource {
  source: string;
  authored?: AuthoredConfigSource;
}

const emptyDiagnostics = Object.freeze([]);

/**
 * Resolve where agent-statusbar looks for its config file, without checking whether it exists.
 *
 * @remarks
 * Reads the environment only. It creates nothing, and a returned path may well be absent from
 * disk; callers are expected to fall back to built-in defaults when it is.
 *
 * Resolution stops at the first of these that applies: `AGENT_STATUSBAR_CONFIG` when non-blank, its
 * trimmed value as the path, so it can point anywhere; then `XDG_CONFIG_HOME` when it is an
 * absolute path, as the XDG Base Directory specification requires, joined with
 * `agent-statusbar/config.toml`; then the home directory, joined with `.config/agent-statusbar/config.toml`.
 *
 * @param runtime - Supplies the environment and home directory. Defaults to the real platform
 * runtime.
 * @returns The resolved path, or `null` when there is no override and no home directory to fall
 * back on.
 */
export function defaultConfigPath(
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): string | null {
  const explicit = runtime.env("AGENT_STATUSBAR_CONFIG")?.trim();
  if (explicit) {
    return explicit;
  }
  const xdg = xdgBaseDirectory(runtime, "XDG_CONFIG_HOME");
  if (xdg) {
    return path.join(xdg, "agent-statusbar", "config.toml");
  }
  const home = runtime.homedir();
  return home ? path.join(home, ".config", "agent-statusbar", "config.toml") : null;
}

function discoverSource(runtime: PlatformRuntime, source?: ConfigSource): DiscoveredSource {
  const selected =
    source?.kind === "path" ? source.path : (source?.path ?? defaultConfigPath(runtime));
  const sourceName = selected ?? "<defaults>";
  if (source?.kind === "document") {
    return source.content.trim()
      ? { source: sourceName, authored: source }
      : { source: sourceName };
  }
  if (!selected) {
    return { source: sourceName };
  }
  // A relative path means relative to `runtime.cwd()`; the path as written still labels
  // the source. The read itself answers whether the file is there: one syscall, and no window
  // between a probe and the read. Nothing at the path is no config file, not a read error.
  const filePath = path.resolve(runtime.cwd(), selected);
  try {
    const content = runtime.readFileSync(filePath);
    return content.trim()
      ? { source: selected, authored: { kind: "document", path: selected, content } }
      : { source: selected };
  } catch (error) {
    if (isAbsent(error, filePath, runtime)) {
      return { source: sourceName };
    }
    return { source: selected, authored: { kind: "read-error", path: selected, error } };
  }
}

/**
 * Does this read failure mean there is no config file at `filePath`?
 *
 * ENOENT and ENOTDIR say so outright. Any other failure (EACCES, ELOOP, ...) is ambiguous: an
 * unreadable file is a read error worth a diagnostic, but a path that cannot even be inspected is
 * no file at all. Only that rare path pays a `statSync` to tell the two apart.
 */
function isAbsent(error: unknown, filePath: string, runtime: PlatformRuntime): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return true;
  }
  return runtime.statSync(filePath) === null;
}

export class ConfigEngine {
  constructor(
    private readonly runtime: PlatformRuntime = getDefaultPlatformRuntime(),
    private readonly providerDefaults: Readonly<Record<string, string>> = {},
  ) {}

  async resolve(agent: string, source?: ConfigSource): Promise<ConfigResolution> {
    const discovered = discoverSource(this.runtime, source);
    const presetName = this.providerDefaults[agent] ?? UNMAPPED_AGENT_FALLBACK_PRESET;
    // The provider default is built only when it is used: with no authored document, or when one
    // falls back. A valid authored document replaces it, so it never pays for one.
    if (!discovered.authored) {
      const providerDefault = resolveTrustedProviderDefault(agent, presetName, this.runtime);
      if (providerDefault) {
        return {
          config: providerDefault,
          diagnostics: emptyDiagnostics,
          usedFallback: false,
          source: discovered.source,
        };
      }
      // A default preset name that is not a built-in: the authored engine resolves it, and there
      // is no trusted default to stand in for a fallback.
      return this.resolveAuthored(agent, {
        kind: "document",
        path: discovered.source,
        content: "",
      });
    }

    const resolution = await this.resolveAuthored(agent, discovered.authored);
    if (!resolution.usedFallback) {
      return resolution;
    }
    const providerDefault = resolveTrustedProviderDefault(agent, presetName, this.runtime);
    return providerDefault ? { ...resolution, config: providerDefault } : resolution;
  }

  private async resolveAuthored(
    agent: string,
    source: AuthoredConfigSource,
  ): Promise<ConfigResolution> {
    const { resolveAuthoredConfig } = await import("./authoredEngine");
    return resolveAuthoredConfig(this.runtime, this.providerDefaults, agent, source);
  }

  async validate(source?: ConfigSource): Promise<ConfigReport> {
    const discovered = discoverSource(this.runtime, source);
    if (!discovered.authored) {
      return { valid: true, diagnostics: emptyDiagnostics, source: discovered.source };
    }
    const { validateAuthoredConfig } = await import("./authoredEngine");
    return { ...validateAuthoredConfig(this.runtime, discovered.authored), authored: true };
  }
}
