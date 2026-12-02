import path from "node:path";
import { createFinding } from "../config/finding";
import { validateConfigDocument } from "../config/documentGrammar";
import type { DocumentRules, DocumentScope } from "../config/documentGrammar";
import type { ConfigDiagnostic } from "../config/types";
import { getDefaultPlatformRuntime, xdgBaseDirectory } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import type {
  FailedPresetResolution,
  PresetDiagnostic,
  PresetDiagnosticCode,
  PresetResolution,
} from "./types";

function presetDiagnostic(
  code: PresetDiagnosticCode,
  source: string,
  pathValue: string,
  message: string,
): PresetDiagnostic {
  return createFinding({ code, severity: "error", source, path: pathValue, message });
}

function failed(source: string, diagnostics: Array<PresetDiagnostic>): FailedPresetResolution {
  return { status: "failed", source, diagnostics };
}

/**
 * A preset file is a document of the one configuration grammar, read with `config.toml`'s walker,
 * with two differences. Its rows are inherited, not hand-written, so they carry no authored-key
 * mark and every `[widgets.<type>]` table redirects them. And `layout.preset` is a
 * mistake at any scope: a preset cannot select a preset.
 */
const PRESET_DOCUMENT_RULES: DocumentRules = {
  markAuthored: false,
  layoutPreset: (layout, scope: DocumentScope, diagnostics: Array<ConfigDiagnostic>) => {
    if (layout.preset === undefined) {
      return;
    }
    diagnostics.push(
      createFinding({
        code: "config.preset.nested",
        severity: "error",
        source: scope.source,
        scope: scope.scope,
        path: `${scope.basePath}.layout.preset`,
        message:
          "A preset cannot select another preset: 'layout.preset' is not allowed in a preset file.",
      }),
    );
  },
};

/** A finding about the file's content, with the scope dropped: a preset's scope is its selector's. */
function fromDocument({ scope: _scope, ...entry }: ConfigDiagnostic): PresetDiagnostic {
  return createFinding(entry);
}

/**
 * Validates a preset document and resolves it to its fragment: the document as the walker
 * validated it, in the shape the file wrote it and with its keys in the order it wrote them.
 *
 * Any error leaves nothing usable: the result is failed, carrying every finding, so a selecting
 * scope falls back as a whole rather than applying whatever happened to validate.
 */
export function validatePreset(raw: unknown, source = "<preset>"): PresetResolution {
  const validation = validateConfigDocument(raw, source, PRESET_DOCUMENT_RULES);
  const diagnostics = validation.diagnostics.map(fromDocument);
  if (diagnostics.some((entry) => entry.severity === "error") || !validation.document) {
    return failed(source, diagnostics);
  }
  return { status: "resolved", source, diagnostics, fragment: validation.document };
}

export function parsePresetContent(content: string, source = "<preset>"): PresetResolution {
  if (!content.trim()) {
    return failed(source, [
      presetDiagnostic("preset.parse", source, "$", "Preset content must not be empty."),
    ]);
  }

  let raw: unknown;
  try {
    raw = Bun.TOML.parse(content);
  } catch (error) {
    return failed(source, [
      presetDiagnostic(
        "preset.parse",
        source,
        "$",
        `Unable to parse preset at ${source} as TOML: ${String(error)}`,
      ),
    ]);
  }
  return validatePreset(raw, source);
}

export function presetSearchPaths(
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): Array<string> {
  const paths: Array<string> = [];

  const envDir = runtime.env("AGENT_STATUSBAR_PRESETS_DIR");
  if (envDir) {
    paths.push(envDir);
  }

  const xdg = xdgBaseDirectory(runtime, "XDG_CONFIG_HOME");
  if (xdg) {
    paths.push(path.join(xdg, "agent-statusbar", "presets"));
  }

  const home = runtime.homedir();
  if (home) {
    paths.push(path.join(home, ".config", "agent-statusbar", "presets"));
  }

  return paths;
}

export function loadPresetFromFile(
  filePath: string,
  runtime: PlatformRuntime = getDefaultPlatformRuntime(),
): PresetResolution {
  let content: string;
  try {
    content = runtime.readFileSync(filePath);
  } catch (error) {
    return failed(filePath, [
      presetDiagnostic("preset.read", filePath, "$", `Unable to read preset: ${String(error)}`),
    ]);
  }
  return parsePresetContent(content, filePath);
}
