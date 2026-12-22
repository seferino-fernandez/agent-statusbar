/**
 * Build platform binaries and stage the publishable npm packages for `agent-statusbar`.
 *
 * The repository root `package.json` stays `"private": true` without unpublished
 * `optionalDependencies`, so `bun install --frozen-lockfile` never tries to fetch unreleased
 * platform packages from npm (including on version-bump PRs). Instead, this script stages all
 * publishable packages under an output directory (default `dist/npm/`):
 *
 *   - `agent-statusbar-darwin-arm64`
 *   - `agent-statusbar-darwin-x64`
 *   - `agent-statusbar-linux-x64` (glibc)
 *   - `agent-statusbar-linux-arm64` (glibc)
 *   - `agent-statusbar` (launcher shim + `optionalDependencies` pinned to the exact version)
 *
 * Usage:
 *   bun scripts/package-npm.ts --build [--target=<id> ...] [--out=dist/release]
 *   bun scripts/package-npm.ts --binaries-dir=<dir> [--out=dist/npm]
 *   bun scripts/package-npm.ts [--current] [--out=dist/npm]
 */

import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

export interface PlatformTarget {
  readonly id: "darwin-arm64" | "darwin-x64" | "linux-x64" | "linux-arm64";
  readonly packageName: string;
  readonly os: "darwin" | "linux";
  readonly cpu: "arm64" | "x64";
  readonly libc?: "glibc";
  readonly bunTarget: string;
}

export const PLATFORM_TARGETS: ReadonlyArray<PlatformTarget> = [
  {
    id: "darwin-arm64",
    packageName: "agent-statusbar-darwin-arm64",
    os: "darwin",
    cpu: "arm64",
    bunTarget: "bun-darwin-arm64",
  },
  {
    id: "darwin-x64",
    packageName: "agent-statusbar-darwin-x64",
    os: "darwin",
    cpu: "x64",
    bunTarget: "bun-darwin-x64",
  },
  {
    id: "linux-x64",
    packageName: "agent-statusbar-linux-x64",
    os: "linux",
    cpu: "x64",
    libc: "glibc",
    bunTarget: "bun-linux-x64",
  },
  {
    id: "linux-arm64",
    packageName: "agent-statusbar-linux-arm64",
    os: "linux",
    cpu: "arm64",
    libc: "glibc",
    bunTarget: "bun-linux-arm64",
  },
];

export interface RootPackageManifest {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly keywords?: ReadonlyArray<string>;
  readonly homepage?: string;
  readonly bugs?: { readonly url: string };
  readonly license?: string;
  readonly author?: string;
  readonly repository?: { readonly type: string; readonly url: string };
  readonly engines?: { readonly bun?: string; readonly node?: string };
  readonly scripts: { readonly build: string };
}

const BUILD_OUTFILE = "--outfile=dist/agent-statusbar";

/**
 * The compile command a release binary is built with: `package.json`'s own `scripts.build` up to its
 * first `&&`, writing to `outfile` instead. The published binary is then the one `bun run build`
 * makes and the tests and benchmarks run. The script's codesign step names the local output, so
 * {@link buildTargetBinary} signs for itself.
 */
export function releaseBuildCommand(script: string, outfile: string): Array<string> {
  const [compile = ""] = script.split(" && ", 1);
  const words = compile.split(" ");
  if (words[0] !== "bun" || words[1] !== "build" || !words.includes(BUILD_OUTFILE)) {
    throw new Error(
      `package.json scripts.build must begin with \`bun build\` and name ${BUILD_OUTFILE}; found ${JSON.stringify(script)}`,
    );
  }
  return words.map((word) => (word === BUILD_OUTFILE ? `--outfile=${outfile}` : word));
}

export function targetById(id: string): PlatformTarget {
  const match = PLATFORM_TARGETS.find((target) => target.id === id);
  if (!match) {
    const known = PLATFORM_TARGETS.map((target) => target.id).join(", ");
    throw new Error(`Unknown target "${id}". Expected one of: ${known}`);
  }
  return match;
}

export function currentPlatformTarget(): PlatformTarget {
  const id = `${process.platform}-${process.arch}`;
  return targetById(id);
}

interface SharedPackageMetadata {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly keywords?: ReadonlyArray<string>;
  readonly homepage?: string;
  readonly bugs?: { readonly url: string };
  readonly license?: string;
  readonly author?: string;
  readonly repository?: { readonly type: string; readonly url: string };
}

export interface PlatformPackageManifest extends SharedPackageMetadata {
  readonly os: ReadonlyArray<"darwin" | "linux">;
  readonly cpu: ReadonlyArray<"arm64" | "x64">;
  readonly libc?: ReadonlyArray<"glibc">;
  readonly files: ReadonlyArray<string>;
  readonly preferUnplugged: boolean;
}

export interface MainPackageManifest extends SharedPackageMetadata {
  readonly os: ReadonlyArray<"darwin" | "linux">;
  readonly cpu: ReadonlyArray<"arm64" | "x64">;
  readonly bin: { readonly "agent-statusbar": string };
  readonly files: ReadonlyArray<string>;
  readonly engines: { readonly node: string; readonly bun?: string };
  readonly optionalDependencies: Readonly<Record<string, string>>;
}

interface ParsedPackageArgs {
  readonly buildOnly: boolean;
  readonly currentOnly: boolean;
  readonly targets: ReadonlyArray<PlatformTarget>;
  readonly binariesDir?: string;
  readonly outDir: string;
}

export function buildPlatformManifest(
  rootPkg: RootPackageManifest,
  target: PlatformTarget,
): PlatformPackageManifest {
  const libcLabel = target.libc ? ` (${target.libc})` : "";
  return {
    name: target.packageName,
    version: rootPkg.version,
    description: `${rootPkg.description} — prebuilt ${target.os}/${target.cpu}${libcLabel} binary`,
    keywords: rootPkg.keywords,
    homepage: rootPkg.homepage,
    bugs: rootPkg.bugs,
    license: rootPkg.license,
    author: rootPkg.author,
    repository: rootPkg.repository,
    os: [target.os],
    cpu: [target.cpu],
    ...(target.libc ? { libc: [target.libc] } : {}),
    files: ["bin/agent-statusbar", "LICENSE"],
    preferUnplugged: true,
  };
}

export function buildMainManifest(rootPkg: RootPackageManifest): MainPackageManifest {
  const optionalDependencies: Record<string, string> = {};
  for (const target of PLATFORM_TARGETS) {
    optionalDependencies[target.packageName] = rootPkg.version;
  }
  return {
    name: rootPkg.name,
    version: rootPkg.version,
    description: rootPkg.description,
    keywords: rootPkg.keywords,
    homepage: rootPkg.homepage,
    bugs: rootPkg.bugs,
    license: rootPkg.license,
    author: rootPkg.author,
    repository: rootPkg.repository,
    os: ["darwin", "linux"],
    cpu: ["arm64", "x64"],
    bin: {
      "agent-statusbar": "bin/agent-statusbar.mjs",
    },
    files: ["bin/agent-statusbar.mjs", "README.md", "LICENSE"],
    engines: {
      node: rootPkg.engines?.node ?? ">=18",
      ...(rootPkg.engines?.bun ? { bun: rootPkg.engines.bun } : {}),
    },
    optionalDependencies,
  };
}

function readRootManifest(repoRoot = REPO_ROOT): RootPackageManifest {
  return JSON.parse(
    fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
  ) as RootPackageManifest;
}

function writeJson(filePath: string, value: PlatformPackageManifest | MainPackageManifest): void {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/** Compile one standalone binary for `target` and ad-hoc sign Mach-O outputs when on macOS. */
export function buildTargetBinary(
  target: PlatformTarget,
  outfile: string,
  repoRoot = REPO_ROOT,
): void {
  // --aot only builds for the machine it runs on, so each target builds on its own runner.
  const host = `${process.platform}-${process.arch}`;
  if (target.id !== host) {
    throw new Error(
      `--aot builds only for the host: build ${target.id} on a ${target.id} machine, not ${host}`,
    );
  }
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  const command = releaseBuildCommand(readRootManifest(repoRoot).scripts.build, outfile);
  const build = Bun.spawnSync(command, {
    cwd: repoRoot,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (build.exitCode !== 0) {
    throw new Error(`bun build failed for ${target.id} (exit ${build.exitCode})`);
  }
  fs.chmodSync(outfile, 0o755);

  if (target.os === "darwin") {
    if (process.platform === "darwin") {
      const sign = Bun.spawnSync(["codesign", "--force", "--sign", "-", outfile], {
        cwd: repoRoot,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
      if (sign.exitCode !== 0) {
        throw new Error(`codesign failed for ${target.id} (exit ${sign.exitCode})`);
      }
    } else {
      console.warn(
        `Warning: built ${target.id} on ${process.platform}; macOS binaries should be built on macOS so codesign can ad-hoc sign them.`,
      );
    }
  }
}

export interface StageOptions {
  readonly outDir: string;
  readonly binariesDir?: string;
  readonly targets?: ReadonlyArray<PlatformTarget>;
  readonly repoRoot?: string;
}

/**
 * Stage the requested platform packages and the main `agent-statusbar` package into `outDir`.
 *
 * When `binariesDir` is given, each platform binary is read from
 * `<binariesDir>/agent-statusbar-<target.id>` instead of being compiled here.
 */
export function stageNpmPackages(options: StageOptions): Array<string> {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const targets = options.targets ?? PLATFORM_TARGETS;
  const rootPkg = readRootManifest(repoRoot);
  const licensePath = path.join(repoRoot, "LICENSE");
  const readmePath = path.join(repoRoot, "README.md");
  const launcherPath = path.join(repoRoot, "bin", "agent-statusbar.mjs");

  const stagedDirs: Array<string> = [];

  for (const target of targets) {
    const pkgDir = path.join(options.outDir, target.packageName);
    const binDir = path.join(pkgDir, "bin");
    const targetBin = path.join(binDir, "agent-statusbar");
    fs.rmSync(pkgDir, { recursive: true, force: true });
    fs.mkdirSync(binDir, { recursive: true });

    if (options.binariesDir) {
      const sourceBin = path.join(options.binariesDir, `agent-statusbar-${target.id}`);
      if (!fs.existsSync(sourceBin)) {
        throw new Error(`Missing prebuilt binary for ${target.id}: ${sourceBin}`);
      }
      fs.copyFileSync(sourceBin, targetBin);
      fs.chmodSync(targetBin, 0o755);
    } else {
      buildTargetBinary(target, targetBin, repoRoot);
    }

    fs.copyFileSync(licensePath, path.join(pkgDir, "LICENSE"));
    writeJson(path.join(pkgDir, "package.json"), buildPlatformManifest(rootPkg, target));
    stagedDirs.push(pkgDir);
  }

  const mainDir = path.join(options.outDir, rootPkg.name);
  const mainBinDir = path.join(mainDir, "bin");
  fs.rmSync(mainDir, { recursive: true, force: true });
  fs.mkdirSync(mainBinDir, { recursive: true });
  const stagedLauncher = path.join(mainBinDir, "agent-statusbar.mjs");
  fs.copyFileSync(launcherPath, stagedLauncher);
  fs.chmodSync(stagedLauncher, 0o755);
  fs.copyFileSync(readmePath, path.join(mainDir, "README.md"));
  fs.copyFileSync(licensePath, path.join(mainDir, "LICENSE"));
  writeJson(path.join(mainDir, "package.json"), buildMainManifest(rootPkg));
  stagedDirs.push(mainDir);

  return stagedDirs;
}

function parseArgs(argv: ReadonlyArray<string>): ParsedPackageArgs {
  let buildOnly = false;
  let currentOnly = false;
  const targets: Array<PlatformTarget> = [];
  let binariesDir: string | undefined;
  let outDir: string | undefined;

  for (const arg of argv) {
    if (arg === "--build") {
      buildOnly = true;
    } else if (arg === "--current") {
      currentOnly = true;
    } else if (arg.startsWith("--target=")) {
      for (const piece of arg.slice("--target=".length).split(",")) {
        if (piece) {
          targets.push(targetById(piece));
        }
      }
    } else if (arg.startsWith("--binaries-dir=")) {
      binariesDir = path.resolve(REPO_ROOT, arg.slice("--binaries-dir=".length));
    } else if (arg.startsWith("--out=")) {
      outDir = path.resolve(REPO_ROOT, arg.slice("--out=".length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    buildOnly,
    currentOnly,
    targets,
    binariesDir,
    outDir: outDir ?? path.join(REPO_ROOT, "dist", buildOnly ? "release" : "npm"),
  };
}

function main(): number {
  const parsed = parseArgs(process.argv.slice(2));
  const selectedTargets =
    parsed.targets.length > 0
      ? parsed.targets
      : parsed.currentOnly
        ? [currentPlatformTarget()]
        : [...PLATFORM_TARGETS];

  if (parsed.buildOnly) {
    fs.mkdirSync(parsed.outDir, { recursive: true });
    for (const target of selectedTargets) {
      const outfile = path.join(parsed.outDir, `agent-statusbar-${target.id}`);
      buildTargetBinary(target, outfile);
      console.log(`✓ built ${path.relative(REPO_ROOT, outfile)}`);
    }
    return 0;
  }

  const staged = stageNpmPackages({
    outDir: parsed.outDir,
    binariesDir: parsed.binariesDir,
    targets: selectedTargets,
  });
  for (const dir of staged) {
    console.log(`✓ staged ${path.relative(REPO_ROOT, dir)}`);
  }
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
