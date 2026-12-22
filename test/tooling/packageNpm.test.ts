import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PLATFORM_TARGETS,
  buildMainManifest,
  buildPlatformManifest,
  currentPlatformTarget,
  releaseBuildCommand,
  stageNpmPackages,
  targetById,
} from "../../scripts/package-npm";
import type { RootPackageManifest } from "../../scripts/package-npm";
import { version } from "../../src/commands/version";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const DIST_BINARY = path.join(REPO_ROOT, "dist", "agent-statusbar");
const ROOT_PKG = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
) as RootPackageManifest;

const tempDirs: Array<string> = [];

function makeTempDir(prefix = "agent-statusbar-npm-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("release build command", () => {
  test("is package.json's build command with only the output changed", () => {
    const command = releaseBuildCommand(ROOT_PKG.scripts.build, "/out dir/bin");
    expect(command.slice(0, 3)).toEqual(["bun", "build", "src/main.ts"]);
    expect(command).toContain("--aot");
    expect(command.at(-1)).toBe("--outfile=/out dir/bin");
    expect(ROOT_PKG.scripts.build).toStartWith(
      `${command.join(" ").replace("/out dir/bin", "dist/agent-statusbar")} && `,
    );
  });

  test.each(["tsc && bun build x", "bun build src/main.ts --compile"])(
    "refuses a script it cannot redirect: %s",
    (script) => {
      expect(() => releaseBuildCommand(script, "out")).toThrow("scripts.build must begin with");
    },
  );
});

describe("npm packaging manifests", () => {
  test("main manifest omits private and pins every platform optionalDependency to package.json version", () => {
    const main = buildMainManifest(ROOT_PKG);

    expect(main.name).toBe("agent-statusbar");
    expect(main.version).toBe(version);
    expect("private" in main).toBe(false);
    expect(main.bin).toEqual({ "agent-statusbar": "bin/agent-statusbar.mjs" });
    expect(main.files).toEqual(["bin/agent-statusbar.mjs", "README.md", "LICENSE"]);
    expect(main.os).toEqual(["darwin", "linux"]);
    expect(main.cpu).toEqual(["arm64", "x64"]);
    expect(main.repository).toEqual(ROOT_PKG.repository);
    expect(main.optionalDependencies).toEqual({
      "agent-statusbar-darwin-arm64": version,
      "agent-statusbar-darwin-x64": version,
      "agent-statusbar-linux-x64": version,
      "agent-statusbar-linux-arm64": version,
    });
  });

  test("platform manifests declare os, cpu, and glibc libc on Linux only", () => {
    for (const target of PLATFORM_TARGETS) {
      const manifest = buildPlatformManifest(ROOT_PKG, target);
      expect(manifest.name).toBe(target.packageName);
      expect(manifest.version).toBe(version);
      expect(manifest.os).toEqual([target.os]);
      expect(manifest.cpu).toEqual([target.cpu]);
      expect(manifest.repository).toEqual(ROOT_PKG.repository);
      expect(manifest.files).toEqual(["bin/agent-statusbar", "LICENSE"]);
      if (target.os === "linux") {
        expect(manifest.libc).toEqual(["glibc"]);
      } else {
        expect("libc" in manifest).toBe(false);
      }
    }
  });

  test("targetById rejects unknown platform identifiers", () => {
    expect(() => targetById("win32-x64")).toThrow('Unknown target "win32-x64"');
  });
});

describe("stageNpmPackages and launcher shim", () => {
  test("stageNpmPackages stages all 4 platform packages and the main package from prebuilt binaries", () => {
    const root = makeTempDir();
    const binariesDir = path.join(root, "binaries");
    const outDir = path.join(root, "npm");
    fs.mkdirSync(binariesDir, { recursive: true });

    for (const target of PLATFORM_TARGETS) {
      fs.writeFileSync(path.join(binariesDir, `agent-statusbar-${target.id}`), `stub-${target.id}`);
    }

    const staged = stageNpmPackages({ outDir, binariesDir });
    expect(staged).toHaveLength(5);

    for (const target of PLATFORM_TARGETS) {
      const pkgDir = path.join(outDir, target.packageName);
      const binPath = path.join(pkgDir, "bin", "agent-statusbar");
      expect(fs.readFileSync(binPath, "utf8")).toBe(`stub-${target.id}`);
      expect(fs.statSync(binPath).mode & 0o111).toBeGreaterThan(0);
      expect(fs.existsSync(path.join(pkgDir, "LICENSE"))).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).version).toBe(
        version,
      );
    }

    const mainDir = path.join(outDir, "agent-statusbar");
    const launcher = path.join(mainDir, "bin", "agent-statusbar.mjs");
    expect(fs.statSync(launcher).mode & 0o111).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(mainDir, "README.md"))).toBe(true);
    expect(fs.existsSync(path.join(mainDir, "LICENSE"))).toBe(true);
  });

  test("stageNpmPackages throws when a prebuilt binary is missing", () => {
    const root = makeTempDir();
    const binariesDir = path.join(root, "empty-binaries");
    fs.mkdirSync(binariesDir, { recursive: true });

    expect(() =>
      stageNpmPackages({
        outDir: path.join(root, "npm"),
        binariesDir,
        targets: [targetById("linux-x64")],
      }),
    ).toThrow("Missing prebuilt binary for linux-x64");
  });

  test("launcher shim runs the platform binary under both node and bun and forwards exit codes", () => {
    expect(fs.existsSync(DIST_BINARY)).toBe(true);
    const hostTarget = currentPlatformTarget();
    const root = makeTempDir();
    const binariesDir = path.join(root, "binaries");
    const nodeModules = path.join(root, "node_modules");
    fs.mkdirSync(binariesDir, { recursive: true });
    fs.copyFileSync(DIST_BINARY, path.join(binariesDir, `agent-statusbar-${hostTarget.id}`));

    stageNpmPackages({
      outDir: nodeModules,
      binariesDir,
      targets: [hostTarget],
    });

    const launcher = path.join(nodeModules, "agent-statusbar", "bin", "agent-statusbar.mjs");
    for (const runtime of ["node", "bun"] as const) {
      const ok = spawnSync(runtime, [launcher, "--version"], { encoding: "utf8" });
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.stdout).toBe(`${version}\n`);

      const unknown = spawnSync(runtime, [launcher, "unknown-command"], { encoding: "utf8" });
      expect(unknown.status).toBe(2);
      expect(unknown.stderr).toContain("usage:");
    }
  }, 15_000);

  test("launcher shim exits 1 with an actionable error when the platform package is absent", () => {
    const root = makeTempDir();
    const isolatedPkg = path.join(root, "agent-statusbar");
    fs.mkdirSync(path.join(isolatedPkg, "bin"), { recursive: true });
    const launcher = path.join(isolatedPkg, "bin", "agent-statusbar.mjs");
    fs.copyFileSync(path.join(REPO_ROOT, "bin", "agent-statusbar.mjs"), launcher);

    const hostTarget = currentPlatformTarget();
    const result = spawnSync("node", [launcher, "--version"], {
      cwd: root,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(hostTarget.packageName);
    expect(result.stderr).toContain("--omit=optional");
  });
});
