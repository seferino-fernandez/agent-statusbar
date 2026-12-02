/**
 * Specialized `PlatformRuntime` adapters for filesystem case-sensitivity and isolated temp-root
 * tests.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { BunRuntimeAdapter } from "../../src/platform/platformRuntime";

/** A name as APFS compares it: in NFC, case folded. */
function folded(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/**
 * A `MockPlatformRuntime` that answers a path by the entry whose name matches it ignoring case and
 * the Unicode normalization form, as APFS does by default. Listings still name each entry as it was
 * written.
 */
export class CaseInsensitiveRuntime extends MockPlatformRuntime {
  private onDisk(filePath: string): string {
    let resolved = "/";
    for (const part of filePath.split("/").filter(Boolean)) {
      const entry = super.readdirSync(resolved).find((name) => folded(name) === folded(part));
      resolved = path.join(resolved, entry ?? part);
    }
    return resolved;
  }
  override statSync(filePath: string) {
    return super.statSync(this.onDisk(filePath));
  }
  override lstatSync(filePath: string) {
    return super.lstatSync(this.onDisk(filePath));
  }
  override realpathSync(filePath: string) {
    return super.realpathSync(this.onDisk(filePath));
  }
  override readFileSync(filePath: string) {
    return super.readFileSync(this.onDisk(filePath));
  }
}

/**
 * The real filesystem, through `BunRuntimeAdapter`, under a fresh temporary root.
 *
 * Each variable in `dirs` names a directory relative to the root. `XDG_CONFIG_HOME` is unset
 * unless `dirs` names it, and the home and working directories are inside the root, so a lookup
 * reaches none of the host's own files. Whether a name ignores case is the host filesystem's
 * answer, not the test's.
 */
export class TempRootRuntime extends BunRuntimeAdapter {
  readonly root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-root-"));
  private readonly dirs: Readonly<Record<string, string>>;

  constructor(dirs: Readonly<Record<string, string>>) {
    super();
    this.dirs = dirs;
  }

  override env(name: string): string | undefined {
    const dir = Object.hasOwn(this.dirs, name) ? this.dirs[name] : undefined;
    if (dir !== undefined) {
      return path.join(this.root, dir);
    }
    if (name === "XDG_CONFIG_HOME") {
      return undefined;
    }
    return super.env(name);
  }

  override homedir(): string {
    return path.join(this.root, "home");
  }

  override cwd(): string {
    return this.root;
  }

  /** Writes `content` at `file`, a path relative to the root, creating its directories. */
  put(file: string, content: string): void {
    const target = path.join(this.root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }

  /** Removes the root and everything under it. */
  remove(): void {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}
