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

const MEMORY_FILE_CASES: Array<{
  provider: AgentType;
  files: Array<string>;
  expected: string | null;
}> = [
  { provider: "claude", files: ["GEMINI.md", "AGENTS.md", "CLAUDE.md"], expected: "CLAUDE.md" },
  { provider: "claude", files: ["GEMINI.md", "AGENTS.md"], expected: null },
  { provider: "claude", files: ["AGENTS.md", "MEMORY.md"], expected: "MEMORY.md" },
  { provider: "claude", files: ["CLAUDE.md", "MEMORY.md"], expected: "CLAUDE.md" },
  {
    provider: "antigravity",
    files: ["GEMINI.md", "AGENTS.md", "CLAUDE.md", "MEMORY.md"],
    expected: "GEMINI.md",
  },
  {
    provider: "antigravity",
    files: ["AGENTS.md", "CLAUDE.md", "MEMORY.md"],
    expected: "AGENTS.md",
  },
  { provider: "antigravity", files: ["CLAUDE.md", "MEMORY.md"], expected: "MEMORY.md" },
  { provider: "antigravity", files: ["CLAUDE.md"], expected: null },
];

for (const [index, { provider, files, expected }] of MEMORY_FILE_CASES.entries()) {
  test(`${provider} with ${files.join(", ")} shows ${expected ?? "no memory file"}`, () => {
    // Provider-specific names appear only in their provider's list; `MEMORY.md` is last in both.
    const runtime = new MockPlatformRuntime();
    const cwd = `/workspace-${index}`;
    runtime.mkdirSync(cwd, { recursive: true });
    for (const name of files) {
      runtime.writeFileSync(`${cwd}/${name}`, `# ${name}`);
    }

    expect(new WorkspaceContextEngine(runtime).inspect(cwd, provider).memoryFile).toBe(expected);
  });
}

test("one engine, each provider's own memory file", () => {
  // The registry shares one engine across both providers, and `preview` renders both through it.
  const runtime = new MockPlatformRuntime();
  runtime.mkdirSync("/workspace", { recursive: true });
  runtime.writeFileSync("/workspace/AGENTS.md", "# Agents");
  runtime.writeFileSync("/workspace/CLAUDE.md", "# Claude");
  const engine = new WorkspaceContextEngine(runtime);

  expect(engine.inspect("/workspace", "claude").memoryFile).toBe("CLAUDE.md");
  expect(engine.inspect("/workspace", "antigravity").memoryFile).toBe("AGENTS.md");
});

test("a directory named like a memory file is not the memory file", () => {
  const runtime = new MockPlatformRuntime();
  runtime.mkdirSync("/claude/CLAUDE.md", { recursive: true });
  runtime.writeFileSync("/claude/MEMORY.md", "# Memory");
  runtime.mkdirSync("/antigravity/GEMINI.md", { recursive: true });
  runtime.writeFileSync("/antigravity/AGENTS.md", "# Agents");
  const engine = new WorkspaceContextEngine(runtime);

  expect(engine.inspect("/claude", "claude").memoryFile).toBe("MEMORY.md");
  expect(engine.inspect("/antigravity", "antigravity").memoryFile).toBe("AGENTS.md");
});

test("WorkspaceContextEngine scans on every call: a rules file added between two calls is counted", () => {
  // The engine keeps no reading between calls, so a second call on the same engine, cwd and
  // provider sees the workspace as it is now.
  const runtime = new MockPlatformRuntime();
  runtime.mkdirSync("/workspace/.agents/rules", { recursive: true });
  runtime.writeFileSync("/workspace/.agents/rules/r1.md", "# R1");
  const engine = new WorkspaceContextEngine(runtime);

  expect(engine.inspect("/workspace", "antigravity").rulesCount).toBe(1);
  runtime.writeFileSync("/workspace/.agents/rules/r2.md", "# R2");
  expect(engine.inspect("/workspace", "antigravity").rulesCount).toBe(2);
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

test("WorkspaceContextEngine lists rules and hooks directories without a stat probe first", () => {
  // The listing answers for itself; an absent directory lists as empty.
  const runtime = new MockPlatformRuntime({ cwd: "/repo" });
  runtime.mkdirSync("/repo/.agents/rules", { recursive: true });
  runtime.writeFileSync("/repo/.agents/rules/r1.md", "# R1");
  runtime.mkdirSync("/repo/.git", { recursive: true });
  runtime.mkdirSync("/repo/.git/hooks", { recursive: true });
  runtime.writeFileSync("/repo/.git/hooks/pre-commit", "#!/bin/sh\nexit 0");
  const statted: Array<string> = [];
  const statSync = runtime.statSync.bind(runtime);
  runtime.statSync = (filePath) => {
    statted.push(filePath);
    return statSync(filePath);
  };
  const present = new WorkspaceContextEngine(runtime).inspect("/repo", "antigravity");
  expect(present.rulesCount).toBe(1);
  expect(present.hooksCount).toBe(1);
  expect(statted).not.toContain("/repo/.agents/rules");
  expect(statted).not.toContain("/repo/.git/hooks");
});

test("WorkspaceContextEngine counts zero for absent rules and hooks directories", () => {
  const runtime = new MockPlatformRuntime({ cwd: "/repo" });
  // `.agents` exists without its `rules` directory, `.git` without `hooks`, and the second
  // checkout is a linked worktree of the first, whose common Git directory `/repo/.git` has no
  // `hooks` either.
  runtime.mkdirSync("/repo/.agents", { recursive: true });
  runtime.mkdirSync("/repo/.git", { recursive: true });
  runtime.mkdirSync("/repo/.git/worktrees/linked", { recursive: true });
  runtime.writeFileSync("/repo/.git/worktrees/linked/commondir", "../..\n");
  runtime.mkdirSync("/linked", { recursive: true });
  runtime.writeFileSync("/linked/.git", "gitdir: /repo/.git/worktrees/linked\n");
  runtime.writeFileSync("/linked/.agent", "not a directory");
  const engine = new WorkspaceContextEngine(runtime);

  const absent = engine.inspect("/repo", "antigravity");
  expect(absent.rulesCount).toBe(0);
  expect(absent.hooksCount).toBe(0);
  const linked = engine.inspect("/linked", "antigravity");
  expect(linked.rulesCount).toBe(0);
  expect(linked.hooksCount).toBe(0);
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

test("the MCP config read merges global and workspace .agents/mcp_config.json without a shared memo", () => {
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

  // Changing the file is immediately reflected: no process-global memo sits in between.
  runtime.writeFileSync(globalPath, JSON.stringify({ mcpServers: { a: {} } }));
  expect(engine.inspect("", "antigravity").mcpCount).toBe(1);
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
  expect(stats).toBeLessThanOrEqual(cap + 4);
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
