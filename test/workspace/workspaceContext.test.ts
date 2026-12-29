import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { WORKSPACE_SCAN, WorkspaceContextEngine } from "../../src/workspace/workspaceContext";
import { withoutIcons } from "../helpers/widgetContext";
import { defaultConfig } from "../../src/config/cascade";
import { BunRuntimeAdapter, withRuntime } from "../../src/platform/platformRuntime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { renderHud } from "../helpers/providerRegistry";
import { discoverRepository } from "../../src/workspace/repository";
import type { RepositoryIdentity } from "../../src/workspace/repository";
import type { AgentType } from "../../src/providers/types";

/** The working directory of every case is `/mock/home/repo/packages/app`, in the repository `repo`. */
const MEMORY_FILE_CASES: Array<{
  name: string;
  provider: AgentType;
  files: Array<string>;
  expected: string | null;
}> = [
  {
    name: "CLAUDE.md wins over the others in its directory",
    provider: "claude",
    files: ["repo/packages/app/CLAUDE.local.md", "repo/packages/app/CLAUDE.md"],
    expected: "CLAUDE.md",
  },
  {
    name: ".claude/CLAUDE.md is shown by its file name",
    provider: "claude",
    files: ["repo/packages/app/.claude/CLAUDE.md"],
    expected: "CLAUDE.md",
  },
  {
    name: "the nearest file wins over a parent's",
    provider: "claude",
    files: ["repo/CLAUDE.md", "repo/packages/app/CLAUDE.local.md"],
    expected: "CLAUDE.local.md",
  },
  {
    name: "the walk passes the repository root",
    provider: "claude",
    files: ["CLAUDE.md"],
    expected: "CLAUDE.md",
  },
  {
    name: "AGENTS.md stands in when there is no CLAUDE.md file at all",
    provider: "claude",
    files: ["repo/.claude/AGENTS.md"],
    expected: "AGENTS.md",
  },
  {
    name: "a CLAUDE.md in any parent rules out a nearer AGENTS.md",
    provider: "claude",
    files: ["repo/packages/app/AGENTS.md", "repo/CLAUDE.local.md"],
    expected: "CLAUDE.local.md",
  },
  {
    name: "the user's own ~/.claude files are not this project's, and leave AGENTS.md read",
    provider: "claude",
    files: [".claude/CLAUDE.md", "repo/AGENTS.md"],
    expected: "AGENTS.md",
  },
  {
    name: "GEMINI.md, MEMORY.md and .agents/ are not Claude's",
    provider: "claude",
    files: ["repo/GEMINI.md", "repo/MEMORY.md", "repo/.agents/AGENTS.md"],
    expected: null,
  },
  {
    name: "GEMINI.md wins over AGENTS.md in its directory",
    provider: "antigravity",
    files: ["repo/packages/app/AGENTS.md", "repo/packages/app/.agents/GEMINI.md"],
    expected: "GEMINI.md",
  },
  {
    name: "the nearest file wins over a parent's",
    provider: "antigravity",
    files: ["repo/GEMINI.md", "repo/packages/app/.agents/AGENTS.md"],
    expected: "AGENTS.md",
  },
  {
    name: "a file at the repository root is found",
    provider: "antigravity",
    files: ["repo/GEMINI.md"],
    expected: "GEMINI.md",
  },
  {
    name: "the walk stops at the repository root",
    provider: "antigravity",
    files: ["AGENTS.md"],
    expected: null,
  },
  {
    name: "CLAUDE.md and MEMORY.md are not Antigravity's",
    provider: "antigravity",
    files: ["repo/CLAUDE.md", "repo/MEMORY.md"],
    expected: null,
  },
];

for (const { name, provider, files, expected } of MEMORY_FILE_CASES) {
  test(`${provider} memory file: ${name}`, () => {
    const runtime = new MockPlatformRuntime();
    runtime.mkdirSync("/mock/home/repo/.git", { recursive: true });
    runtime.mkdirSync("/mock/home/repo/packages/app", { recursive: true });
    for (const file of files) {
      runtime.mkdirSync(path.dirname(`/mock/home/${file}`), { recursive: true });
      runtime.writeFileSync(`/mock/home/${file}`, "# Instructions");
    }

    const info = new WorkspaceContextEngine(runtime).inspect(
      "/mock/home/repo/packages/app",
      provider,
    );
    expect(info.memoryFile).toBe(expected);
  });
}

test("Claude's memory file skips the filesystem root unless it is the working directory", () => {
  const runtime = new MockPlatformRuntime();
  runtime.mkdirSync("/app", { recursive: true });
  runtime.writeFileSync("/CLAUDE.md", "# Root");
  const engine = new WorkspaceContextEngine(runtime);

  expect(engine.inspect("/app", "claude").memoryFile).toBeNull();
  expect(engine.inspect("/", "claude").memoryFile).toBe("CLAUDE.md");
});

test("with CLAUDE_CONFIG_DIR set, that directory holds the user's files and ~/.claude does not", () => {
  const runtime = new MockPlatformRuntime({
    env: { CLAUDE_CONFIG_DIR: "/mock/home/work/.claude" },
  });
  for (const directory of ["/mock/home/work/.claude", "/mock/home/work/repo"]) {
    runtime.mkdirSync(directory, { recursive: true });
  }
  runtime.writeFileSync("/mock/home/work/.claude/CLAUDE.md", "# User");
  const engine = new WorkspaceContextEngine(runtime);

  expect(engine.inspect("/mock/home/work/repo", "claude").memoryFile).toBeNull();
  runtime.mkdirSync("/mock/home/.claude", { recursive: true });
  runtime.writeFileSync("/mock/home/.claude/CLAUDE.md", "# Project");
  expect(engine.inspect("/mock/home/work/repo", "claude").memoryFile).toBe("CLAUDE.md");
});

test("a directory named like a memory file is not the memory file", () => {
  const runtime = new MockPlatformRuntime();
  runtime.mkdirSync("/claude/CLAUDE.md", { recursive: true });
  runtime.writeFileSync("/claude/CLAUDE.local.md", "# Local");
  runtime.mkdirSync("/antigravity/GEMINI.md", { recursive: true });
  runtime.writeFileSync("/antigravity/AGENTS.md", "# Agents");
  const engine = new WorkspaceContextEngine(runtime);

  expect(engine.inspect("/claude", "claude").memoryFile).toBe("CLAUDE.local.md");
  expect(engine.inspect("/antigravity", "antigravity").memoryFile).toBe("AGENTS.md");
});

test("WorkspaceContextEngine resolves a relative cwd against the runtime's cwd", () => {
  const runtime = new MockPlatformRuntime({ cwd: "/projects" });
  runtime.mkdirSync("/projects/workspace/.agents/rules", { recursive: true });
  runtime.writeFileSync("/projects/workspace/.agents/rules/r1.md", "# R1");
  runtime.writeFileSync("/projects/workspace/AGENTS.md", "# Agents");
  const engine = new WorkspaceContextEngine(runtime);

  const relative = engine.inspect("workspace", "antigravity");
  expect(relative.rulesCount).toBe(1);
  expect(relative.memoryFile).toBe("AGENTS.md");

  // The absolute spelling names the same directory the relative one resolved to.
  runtime.writeFileSync("/projects/workspace/.agents/rules/r2.md", "# R2");
  expect(engine.inspect("/projects/workspace", "antigravity").rulesCount).toBe(2);
});

test("hooks count from the main checkout, a subdirectory and a linked worktree alike", () => {
  // Git runs hooks from the common Git directory, which a linked worktree reaches through
  // its `.git` file and `commondir`, and a subdirectory reaches by walking up.
  const runtime = new MockPlatformRuntime({ cwd: "/" });
  runtime.mkdirSync("/repo/.git", { recursive: true });
  runtime.mkdirSync("/repo/.git/hooks", { recursive: true });
  runtime.writeFileSync("/repo/.git/hooks/pre-commit", "#!/bin/sh\nexit 0");
  runtime.writeFileSync("/repo/.git/hooks/pre-push.sample", "# sample");
  runtime.mkdirSync("/repo/src/deep", { recursive: true });
  // Laid out as `git worktree add` does: the worktree's `.git` file names its own gitdir under
  // the main repository, and that gitdir's `commondir` points back at the main `.git`.
  runtime.mkdirSync("/repo/.git/worktrees/linked", { recursive: true });
  runtime.writeFileSync("/repo/.git/worktrees/linked/commondir", "../..\n");
  runtime.writeFileSync("/repo/.git/worktrees/linked/gitdir", "/linked/.git\n");
  runtime.mkdirSync("/linked", { recursive: true });
  runtime.writeFileSync("/linked/.git", "gitdir: /repo/.git/worktrees/linked\n");
  const engine = new WorkspaceContextEngine(runtime);

  expect(engine.inspect("/repo", "claude").hooksCount).toBe(1);
  expect(engine.inspect("/repo/src/deep", "claude").hooksCount).toBe(1);
  expect(engine.inspect("/linked", "claude").hooksCount).toBe(1);
});

test("a Jujutsu workspace with no colocated Git, and no repository at all, count zero hooks", () => {
  const runtime = new MockPlatformRuntime({ cwd: "/" });
  runtime.mkdirSync("/jj/.jj", { recursive: true });
  runtime.mkdirSync("/jj/hooks", { recursive: true });
  runtime.writeFileSync("/jj/hooks/pre-commit", "#!/bin/sh\nexit 0");
  runtime.mkdirSync("/plain", { recursive: true });
  const listed: Array<string> = [];
  const readdirSync = runtime.readdirSync.bind(runtime);
  runtime.readdirSync = (directory) => {
    listed.push(directory);
    return readdirSync(directory);
  };
  const engine = new WorkspaceContextEngine(runtime);

  // A Jujutsu identity has an empty `commonDir`, so without the `kind` check the counter would
  // list a relative `hooks` path. No hooks directory of any spelling is listed at all.
  expect(engine.inspect("/jj", "claude").hooksCount).toBe(0);
  expect(listed.filter((directory) => path.basename(directory) === "hooks")).toEqual([]);
  expect(engine.inspect("/plain", "claude").hooksCount).toBe(0);
});

test("a repository passed to inspect is the one that names the hooks directory", () => {
  // The collector passes the render's chosen repository; the count follows it, not a walk from
  // the working directory of its own.
  const runtime = new MockPlatformRuntime({ cwd: "/" });
  runtime.mkdirSync("/elsewhere", { recursive: true });
  runtime.mkdirSync("/shared/.git/hooks", { recursive: true });
  runtime.writeFileSync("/shared/.git/hooks/pre-commit", "#!/bin/sh\nexit 0");
  runtime.writeFileSync("/shared/.git/hooks/pre-push", "#!/bin/sh\nexit 0");
  runtime.mkdirSync("/real/.git", { recursive: true });
  runtime.mkdirSync("/real/.git/hooks", { recursive: true });
  runtime.writeFileSync("/real/.git/hooks/pre-commit", "#!/bin/sh\nexit 0");
  const engine = new WorkspaceContextEngine(runtime);

  const chosen: RepositoryIdentity = {
    kind: "git",
    worktreeRoot: "/elsewhere",
    gitDir: "/shared/.git/worktrees/elsewhere",
    commonDir: "/shared/.git",
    entry: "/elsewhere/.git",
  };
  expect(engine.inspect("/elsewhere", "claude", chosen).hooksCount).toBe(2);
  // The render's repository need not own the working directory: it may be the project's.
  expect(engine.inspect("/real", "claude", chosen).hooksCount).toBe(2);
  // A render with no repository counts zero even where a walk would have found hooks, and with
  // no working directory at all the repository's hooks still count.
  expect(engine.inspect("/real", "claude", null).hooksCount).toBe(0);
  expect(engine.inspect("", "claude", chosen).hooksCount).toBe(2);
  // A standalone caller passes nothing, and the repository owning `cwd` is discovered.
  expect(engine.inspect("/real", "claude").hooksCount).toBe(1);
});

/** A runtime holding an empty file at each path. */
function runtimeWithFiles(...files: ReadonlyArray<string>): MockPlatformRuntime {
  const runtime = new MockPlatformRuntime();
  for (const filePath of files) {
    runtime.mkdirSync(path.dirname(filePath), { recursive: true });
    runtime.writeFileSync(filePath, "");
  }
  return runtime;
}

test("each provider counts only the rules it loads", () => {
  const engine = new WorkspaceContextEngine(
    runtimeWithFiles(
      "/w/.claude/rules/a.md",
      "/w/.claude/rules/not-a-rule.txt",
      "/w/.agents/rules/b.md",
      "/w/.agents/rules/c.md",
      "/w/.agent/rules/d.md",
      "/w/_agents/rules/e.md",
      "/w/_agent/rules/f.md",
      "/w/.gemini/rules/unread.md",
      "/w/.github/rules/unread.md",
      "/w/.cursor/rules/unread.md",
    ),
  );
  expect(engine.inspect("/w", "claude").rulesCount).toBe(1);
  expect(engine.inspect("/w", "antigravity").rulesCount).toBe(5);
});

test("rules count from the working directory up to the repository root, and no further", () => {
  const runtime = runtimeWithFiles(
    "/repo/.git/HEAD",
    ...["/", "/repo", "/repo/packages", "/repo/packages/app", "/repo/packages/app/src"].flatMap(
      (directory) => [
        path.join(directory, ".claude/rules/r.md"),
        path.join(directory, ".agents/rules/r.md"),
      ],
    ),
  );
  const engine = new WorkspaceContextEngine(runtime);
  for (const provider of ["claude", "antigravity"] as const) {
    expect(engine.inspect("/repo/packages/app", provider).rulesCount, provider).toBe(3);
    // With no repository, or one that does not hold the directory, there is no root to walk to.
    expect(engine.inspect("/repo/packages/app", provider, null).rulesCount, provider).toBe(1);
    const elsewhere = discoverRepository("/repo", runtime)!;
    expect(
      engine.inspect("/repo/packages/app", provider, { ...elsewhere, worktreeRoot: "/repo/pack" })
        .rulesCount,
      provider,
    ).toBe(1);
  }
});

test("Claude's rules are found in subdirectories, Antigravity's only at the top", () => {
  const engine = new WorkspaceContextEngine(
    runtimeWithFiles(
      ...[".claude", ".agents"].flatMap((folder) => [
        `/w/${folder}/rules/top.md`,
        `/w/${folder}/rules/frontend/react.md`,
        `/w/${folder}/rules/frontend/deep/css.md`,
      ]),
    ),
  );
  expect(engine.inspect("/w", "claude").rulesCount).toBe(3);
  expect(engine.inspect("/w", "antigravity").rulesCount).toBe(1);
});

test("a linked rules directory is followed, and one that links back to its parent is entered once", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-rules-"));
  try {
    const rules = path.join(root, "work", ".claude", "rules");
    fs.mkdirSync(rules, { recursive: true });
    fs.mkdirSync(path.join(root, "shared"));
    fs.writeFileSync(path.join(rules, "own.md"), "");
    fs.writeFileSync(path.join(root, "shared", "team.md"), "");
    fs.symlinkSync(path.join(root, "shared"), path.join(rules, "shared"));
    fs.symlinkSync(rules, path.join(rules, "loop"));
    const engine = new WorkspaceContextEngine();
    expect(engine.inspect(path.join(root, "work"), "claude", null).rulesCount).toBe(2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("WorkspaceContextEngine counts active hooks, excluding samples and disabled ones", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-ws-test-"));
  try {
    const hooksDir = path.join(tmpDir, ".git", "hooks");
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(path.join(hooksDir, "pre-commit"), "#!/bin/sh\nexit 0");
    fs.writeFileSync(path.join(hooksDir, "pre-push"), "#!/bin/sh\nexit 0");
    fs.writeFileSync(path.join(hooksDir, "commit-msg.sample"), "# sample");
    fs.writeFileSync(path.join(hooksDir, "post-checkout.disabled"), "# disabled");

    expect(new WorkspaceContextEngine().inspect(tmpDir, "claude").hooksCount).toBe(2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("the MCP count with no cwd reads Antigravity's global mcp_config.json and skips disabled servers", () => {
  const runtime = new MockPlatformRuntime();
  runtime.writeFileSync(
    "/mock/home/.gemini/config/mcp_config.json",
    JSON.stringify({ mcpServers: { a: {}, b: {}, off: { disabled: true } } }),
  );
  const engine = new WorkspaceContextEngine(runtime);

  expect(engine.inspect("", "antigravity").mcpCount).toBe(2);
  expect(engine.inspect("", "claude").mcpCount).toBe(0);
});

test("the MCP config read merges global and workspace .agents/mcp_config.json", () => {
  const runtime = new MockPlatformRuntime();
  const globalPath = "/mock/home/.gemini/config/mcp_config.json";
  const workspacePath = "/workspace/.agents/mcp_config.json";
  runtime.mkdirSync("/workspace/.agents", { recursive: true });
  runtime.writeFileSync(globalPath, JSON.stringify({ mcpServers: { a: {}, b: {}, c: {} } }));
  runtime.writeFileSync(
    workspacePath,
    JSON.stringify({ mcpServers: { b: { disabled: true }, d: {} } }),
  );
  const engine = new WorkspaceContextEngine(runtime);

  // Global a, c + workspace d; workspace disables b.
  expect(engine.inspect("/workspace", "antigravity").mcpCount).toBe(3);
});

test("an MCP config with comments and trailing commas is read, as Antigravity reads it", () => {
  const runtime = new MockPlatformRuntime();
  const globalPath = "/mock/home/.gemini/config/mcp_config.json";
  runtime.writeFileSync(
    globalPath,
    `{
  // the docs server
  "mcpServers": { "docs": { "url": "https://example.com/mcp" }, /* off for now */ "db": {}, },
}`,
  );
  const engine = new WorkspaceContextEngine(runtime);
  expect(engine.inspect("", "antigravity").mcpCount).toBe(2);

  runtime.writeFileSync(globalPath, "{ not a config");
  expect(engine.inspect("", "antigravity").mcpCount).toBe(0);
});

test("one engine reports each provider's own MCP count for the same cwd", () => {
  // The registry shares one engine across both providers, and `preview` renders both through it.
  const runtime = new MockPlatformRuntime();
  runtime.mkdirSync("/workspace", { recursive: true });
  runtime.writeFileSync(
    "/mock/home/.gemini/config/mcp_config.json",
    JSON.stringify({ mcpServers: { a: {}, b: {}, c: {} } }),
  );
  const engine = new WorkspaceContextEngine(runtime);

  expect(engine.inspect("/workspace", "antigravity").mcpCount).toBe(3);
  expect(engine.inspect("/workspace", "claude").mcpCount).toBe(0);
});

test("every workspace-scan listing is bounded, including the per-hook stats", () => {
  const runtime = new MockPlatformRuntime();
  const cap = WORKSPACE_SCAN.MAX_ENTRIES_PER_LISTING;
  const overflow = cap + 50;
  runtime.mkdirSync("/huge/.agents/rules", { recursive: true });
  runtime.mkdirSync("/huge/.git", { recursive: true });
  runtime.mkdirSync("/huge/.git/hooks", { recursive: true });
  for (let index = 0; index < overflow; index++) {
    runtime.writeFileSync(`/huge/filler-${index}.txt`, "");
    runtime.writeFileSync(`/huge/.agents/rules/rule-${index}.md`, "");
    runtime.writeFileSync(`/huge/.git/hooks/hook-${index}`, "");
  }

  let stats = 0;
  const statSync = runtime.statSync.bind(runtime);
  runtime.statSync = (filePath) => {
    stats++;
    return statSync(filePath);
  };

  const info = new WorkspaceContextEngine(runtime).inspect("/huge", "antigravity");

  // A pathological directory costs the bound, not its size. `readdirSync` is unordered, so the
  // truncated listing is an arbitrary subset; the point is that it is a subset at all.
  expect(info.rulesCount).toBe(cap);
  expect(info.hooksCount).toBeLessThanOrEqual(cap);
  // Beyond the hooks: the four names a memory file can have, and the repository discovery.
  expect(stats).toBeLessThanOrEqual(cap + 5);
});

test("one listing's bound covers a whole tree of rules, not each directory in it", () => {
  const cap = WORKSPACE_SCAN.MAX_ENTRIES_PER_LISTING;
  const perDirectory = Math.ceil(cap * 0.75);
  const files = ["a", "b"].flatMap((directory) =>
    Array.from({ length: perDirectory }, (_, index) => `/w/.claude/rules/${directory}/${index}.md`),
  );
  const engine = new WorkspaceContextEngine(runtimeWithFiles(...files));
  // The two directories take two of the entries.
  expect(engine.inspect("/w", "claude").rulesCount).toBe(cap - 2);
});

test("registry render includes workspace context line when non-zero items exist", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-ws-test-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "GEMINI.md"), "# Gemini");
    const rulesDir = path.join(tmpDir, ".agents", "rules");
    fs.mkdirSync(rulesDir, { recursive: true });
    fs.writeFileSync(path.join(rulesDir, "test.md"), "# Test");
    // Antigravity's MCP config is the MCP source; the home directory is the temp dir, so the
    // real one is never read.
    fs.mkdirSync(path.join(tmpDir, ".gemini", "config"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { search: {} } }),
    );
    const runtime = withRuntime(new BunRuntimeAdapter(), { homedir: () => tmpDir });

    const payload = {
      cwd: tmpDir,
      workspace: { current_dir: tmpDir },
      model: { id: "gemini-3.5-flash" },
      context_window: { total_input_tokens: 1000, context_window_size: 100_000 },
    };

    const cfgWithIcons = { ...defaultConfig(), lines: [[{ type: "counters" }]] };
    const outputWithIcons = await renderHud(JSON.stringify(payload), cfgWithIcons, { runtime });
    expect(outputWithIcons).toContain("GEMINI.md");
    expect(outputWithIcons).toContain(`${cfgWithIcons.theme.icons.rules}1`);
    expect(outputWithIcons).toContain(`${cfgWithIcons.theme.icons.mcps}1`);

    const cfgNoIcons = withoutIcons({ ...defaultConfig(), lines: [[{ type: "counters" }]] });
    const outputNoIcons = await renderHud(JSON.stringify(payload), cfgNoIcons, { runtime });
    expect(outputNoIcons).toContain("GEMINI.md");
    expect(outputNoIcons).toContain("1 rules");
    expect(outputNoIcons).toContain("1 MCPs");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
