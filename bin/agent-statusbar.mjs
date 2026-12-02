#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);

/** @type {Record<string, string>} */
const PLATFORM_PACKAGES = {
  "darwin:arm64": "agent-statusbar-darwin-arm64",
  "darwin:x64": "agent-statusbar-darwin-x64",
  "linux:x64": "agent-statusbar-linux-x64",
  "linux:arm64": "agent-statusbar-linux-arm64",
};

const REPO_URL = "https://github.com/seferino-fernandez/agent-statusbar";

/**
 * Best-effort check for musl libc on Linux, used only to sharpen the error message when the
 * optional platform package is missing.
 *
 * @returns {boolean}
 */
function looksLikeMusl() {
  if (process.platform !== "linux") {
    return false;
  }
  try {
    const entries = fs.readdirSync("/lib");
    if (entries.some((entry) => entry.startsWith("ld-musl-"))) {
      return true;
    }
  } catch {
    // Ignore unreadable /lib and fall back to Node's process report.
  }
  try {
    const report =
      typeof process.report?.getReport === "function" ? process.report.getReport() : null;
    if (report && typeof report === "object" && "header" in report) {
      const header = report.header;
      if (header && typeof header === "object" && !header.glibcVersionRuntime) {
        return true;
      }
    }
  } catch {
    // Process report is optional across runtimes.
  }
  return false;
}

/**
 * Resolve the platform binary shipped in the matching optional dependency package.
 *
 * @param {string} packageName
 * @returns {string | null}
 */
function resolveBinary(packageName) {
  try {
    return require.resolve(`${packageName}/bin/agent-statusbar`);
  } catch {
    // Fallback for layouts where the binary sits next to the package root without package exports.
    try {
      const pkgJsonPath = require.resolve(`${packageName}/package.json`);
      const candidate = path.join(path.dirname(pkgJsonPath), "bin", "agent-statusbar");
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      return null;
    }
    return null;
  }
}

/**
 * Print an error line to stderr and exit with status 1.
 *
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  process.stderr.write(`agent-statusbar: ${message}\n`);
  process.exit(1);
}

function main() {
  const key = `${process.platform}:${process.arch}`;
  const packageName = PLATFORM_PACKAGES[key];
  if (!packageName) {
    fail(
      `unsupported platform ${process.platform}/${process.arch}. ` +
        "Prebuilt binaries are published for macOS (arm64, x64) and Linux glibc (x64, arm64). " +
        `See ${REPO_URL} for building from source.`,
    );
  }

  const binaryPath = resolveBinary(packageName);
  if (!binaryPath) {
    const muslNote = looksLikeMusl()
      ? " Prebuilt Linux binaries target glibc; on musl/Alpine, build from source with Bun."
      : " Make sure optional dependencies were not skipped (for example with --omit=optional or --no-optional).";
    fail(
      `could not find prebuilt binary package "${packageName}" for ${process.platform}/${process.arch}.${muslNote} ` +
        `See ${REPO_URL} for installation and source-build instructions.`,
    );
  }

  const result = spawnSync(binaryPath, process.argv.slice(2), {
    stdio: "inherit",
  });

  if (result.error) {
    fail(`failed to execute ${binaryPath}: ${result.error.message}`);
  }
  if (result.signal) {
    const signalNumber = os.constants.signals[result.signal];
    process.exit(typeof signalNumber === "number" ? 128 + signalNumber : 1);
  }
  process.exit(result.status ?? 1);
}

main();
