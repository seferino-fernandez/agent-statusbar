import path from "node:path";
import { POSIX_PERMISSIONS, getDefaultPlatformRuntime } from "../platform/platformRuntime";
import type { PlatformRuntime } from "../platform/platformRuntime";
import { isTable } from "./types";
import { ConfigEngine, defaultConfigPath } from "./engine";
import { tomlString } from "./tomlString";
import type { ConfigDiagnostic } from "./types";

type Document = Record<string, unknown>;

interface ConfigStoreResult {
  success: boolean;
  path: string | null;
  diagnostics?: ReadonlyArray<ConfigDiagnostic>;
  error?: string;
}

const RESERVED_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

/**
 * The starter document `config init` writes, parameterized on the chosen preset. Every section
 * carries a one-line comment. `theme`, `separator`, and the hand-written `lines` example are all
 * commented out so they cannot collide with the active `layout.preset` line: an authored
 * document may never carry both `layout.preset` and `layout.lines` (authoredEngine.ts's
 * `config.layout.ambiguous` check). The commented block instead shows how to switch from a
 * preset to a hand-written grid: comment out `preset`, uncomment `lines`. It is proven to
 * validate via `ConfigEngine.validate` in test/config/config.test.ts.
 */
function buildScaffold(presetName: string): string {
  const preset = tomlString(presetName);
  return `# agent-statusbar configuration.
# Every key here is optional; delete anything you don't want to override, and
# \`agent-statusbar config validate\` will tell you if something doesn't parse.

# Uncomment for editor autocompletion and validation:
# "$schema" = "https://raw.githubusercontent.com/seferino-fernandez/agent-statusbar/main/schema.json"

# Text printed between widgets on the same row.
# separator = " │ "

# Built-in colour theme and icon pack (unicode, nerdfonts, emoji, ascii, none).
# [theme]
# name = "tokyo-night"
# icons = "nerdfonts"

[layout]
# Selects a built-in preset by name (see \`agent-statusbar config presets\`).
preset = ${preset}

# To hand-write the grid instead of using a preset, comment out \`preset\`
# above and uncomment this: each entry is one line, top to bottom;
# each line is a list of widgets, left to right. A widget is either a bare
# name or a table with options.
# lines = [
#   [
#     { type = "model" },
#     { type = "cwd", depth = 1 },
#     { type = "git" },
#     "spacer",
#     { type = "context", style = "bar" },
#   ],
# ]

# Uncomment to replace the grid above on wide terminals.
# \`min_width\` is in terminal columns; \`lines\` follows the same shape as above.
# [[layout.breakpoints]]
# min_width = 120
# lines = [["model", "cwd", "git", "context", "usage"]]
`;
}

function createDocument(): Document {
  return Object.create(null) as Document;
}

function materializeDocument(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(materializeDocument);
  }
  if (!isTable(value)) {
    return value;
  }

  const document = createDocument();
  for (const [key, nestedValue] of Object.entries(value)) {
    document[key] = materializeDocument(nestedValue);
  }
  return document;
}

export class ConfigStore {
  readonly path: string | null;

  constructor(private readonly runtime: PlatformRuntime = getDefaultPlatformRuntime()) {
    // A relative path means relative to `runtime.cwd()`, as it does for `ConfigEngine`.
    const configured = defaultConfigPath(runtime);
    this.path = configured === null ? null : path.resolve(runtime.cwd(), configured);
  }

  read(): Document {
    if (!this.path || this.runtime.statSync(this.path) === null) {
      return createDocument();
    }
    const content = this.runtime.readFileSync(this.path);
    const parsed: unknown = Bun.TOML.parse(content);
    // `Bun.TOML.parse` always returns a table (`""` gives `{}`) or throws, so this guard never
    // fires.
    if (!isTable(parsed)) {
      throw new Error("Configuration must be a TOML table.");
    }
    return materializeDocument(parsed) as Document;
  }

  get(key: string): unknown {
    const parts = this.pathSegments(key);
    if (parts === null) {
      return undefined;
    }
    let value: unknown = this.read();
    for (const part of parts) {
      if (!isTable(value) || !Object.hasOwn(value, part)) {
        return undefined;
      }
      value = value[part];
    }
    return value;
  }

  /**
   * Write the well-commented starter document to {@link path}, with `layout.preset` set to
   * `presetName` (default `"default"`).
   *
   * @remarks
   * Refuses whenever anything already answers at `path` (a regular file, a symlink, or a
   * dangling symlink) unless `force` is set; `lstat`, not `stat`, is what makes the dangling
   * case visible. A symlink target is refused even with `force`, so `init` can never write
   * through a link into somewhere else on disk. There is no backup: the editor is the undo path
   * for a file `init` only ever writes once.
   */
  async initialize(
    presetName = "default",
    options: { force?: boolean } = {},
  ): Promise<ConfigStoreResult> {
    if (!this.path) {
      return {
        success: false,
        path: null,
        error: "No account home is available for configuration.",
      };
    }

    const existing = this.runtime.lstatSync(this.path);
    if (existing?.isSymbolicLink()) {
      return {
        success: false,
        path: this.path,
        error: `Refusing to write through a symbolic link at ${this.path}.`,
      };
    }
    if (existing && !options.force) {
      return {
        success: false,
        path: this.path,
        error: `Configuration already exists at ${this.path}. Use --force to overwrite.`,
      };
    }

    const content = buildScaffold(presetName);
    const report = await new ConfigEngine(this.runtime).validate({
      kind: "document",
      path: this.path,
      content,
    });
    if (!report.valid) {
      const firstError = report.diagnostics.find((entry) => entry.severity === "error");
      return {
        success: false,
        path: this.path,
        diagnostics: report.diagnostics,
        error: firstError?.message ?? "Configuration is invalid.",
      };
    }

    try {
      const parent = path.dirname(this.path);
      if (this.runtime.statSync(parent) === null) {
        this.runtime.mkdirSync(parent, {
          recursive: true,
          mode: POSIX_PERMISSIONS.PRIVATE_DIR_MODE,
        });
      }
      this.runtime.writeFileSync(this.path, content, {
        mode: POSIX_PERMISSIONS.PRIVATE_FILE_MODE,
      });
    } catch (error) {
      return { success: false, path: this.path, error: String(error) };
    }
    return { success: true, path: this.path };
  }

  /**
   * A dotted key's segments exactly as written, or `null` when a segment is empty or reserved.
   * There is no case folding or hyphen alias: `get` reads the document as written. A key this
   * answers `null` for is one `get` cannot walk.
   */
  pathSegments(key: string): Array<string> | null {
    const parts = key.split(".");
    return parts.some((part) => !part || RESERVED_PATH_SEGMENTS.has(part)) ? null : parts;
  }
}
