/**
 * One repository per render.
 *
 * The render chooses one repository (the first of `workspace.current_dir`, `cwd` and
 * `workspace.project_dir` that is a directory inside a repository), and the branch and the Git
 * status both read it. These render real temporary repositories through the real runtime, with
 * `AGENT_STATUSBAR_GIT_CACHE_TTL_MS=0` so the status is collected exactly rather than handed to a
 * detached refresh.
 */

import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConfigSource } from "../../src/config/types";
import { getDefaultPlatformRuntime, withRuntime } from "../../src/platform/platformRuntime";
import { ProviderRegistry } from "../../src/providers/registry";
import { tomlSource } from "../helpers/config";

const roots: Array<string> = [];

afterAll(() => {
  for (const root of roots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-one-repo-")));
  roots.push(root);
  return root;
}

function git(cwd: string, ...args: Array<string>): void {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  }
}

/** A committed repository at `dir` on `branch`, with one tracked file, `tracked.txt`. */
function repository(dir: string, branch: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", branch);
  git(dir, "config", "user.name", "One Repository");
  git(dir, "config", "user.email", "one-repository@example.test");
  git(dir, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(dir, "tracked.txt"), "seed\n");
  git(dir, "add", "tracked.txt");
  git(dir, "commit", "-q", "-m", "seed");
  return dir;
}

const config: ConfigSource = tomlSource(
  {
    color: false,
    layout: { lines: [[{ type: "cwd" }, { type: "git", stats: "both" }]] },
  },
  "/one-repository.toml",
);

/** Render a Claude payload with these directories through the real runtime. */
function render(
  directories: { currentDir: string; cwd: string; projectDir: string },
  branchOverride?: string,
): Promise<string> {
  const base = getDefaultPlatformRuntime();
  const runtime = withRuntime(base, {
    env: (name) => {
      if (name === "AGENT_STATUSBAR_GIT_CACHE_TTL_MS") {
        return "0";
      }
      if (name === "AGENT_STATUSBAR_GIT_BRANCH") {
        return branchOverride;
      }
      if (name === "COLUMNS") {
        return "160";
      }
      return base.env(name);
    },
  });
  return new ProviderRegistry({ runtime }).render({
    agent: "claude",
    input: JSON.stringify({
      cwd: directories.cwd,
      workspace: { current_dir: directories.currentDir, project_dir: directories.projectDir },
      model: { id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" },
    }),
    configSource: config,
  });
}

describe("one repository per render", () => {
  test("outside any repository, the project directory's branch and status are shown together", async () => {
    const root = tempRoot();
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    const project = repository(path.join(root, "project"), "project-branch");
    fs.appendFileSync(path.join(project, "tracked.txt"), "dirty\n");

    const rendered = await render({ currentDir: outside, cwd: outside, projectDir: project });

    // The displayed directory is still the current one; the repository is the project's.
    expect(rendered).toContain("outside");
    expect(rendered).not.toContain("project │");
    expect(rendered).toContain("project-branch");
    expect(rendered).toContain("!1");
  });

  test("inside repository A with the project in repository B, branch and status both come from A", async () => {
    const root = tempRoot();
    const a = repository(path.join(root, "a"), "a-branch");
    fs.appendFileSync(path.join(a, "tracked.txt"), "dirty\n");
    const b = repository(path.join(root, "b"), "b-branch");
    fs.writeFileSync(path.join(b, "staged.txt"), "new\n");
    git(b, "add", "staged.txt");

    const rendered = await render({ currentDir: a, cwd: a, projectDir: b });

    expect(rendered).toContain("a-branch");
    expect(rendered).toContain("!1");
    expect(rendered).not.toContain("b-branch");
    expect(rendered).not.toContain("+1");
  });

  test("with no candidate inside a repository there is no branch and no status, but the override still shows", async () => {
    const root = tempRoot();
    const current = path.join(root, "current");
    const elsewhere = path.join(root, "elsewhere");
    const project = path.join(root, "project");
    for (const dir of [current, elsewhere, project]) {
      fs.mkdirSync(dir);
    }
    // A repository beside the candidates, never below them: nothing walks sideways into it.
    const sibling = repository(path.join(root, "sibling"), "sibling-branch");
    fs.appendFileSync(path.join(sibling, "tracked.txt"), "dirty\n");
    const directories = { currentDir: current, cwd: elsewhere, projectDir: project };

    const bare = await render(directories);
    // The `cwd` cell alone: the `git` cell has neither a branch nor a status to draw.
    expect(bare).toEndWith("current");
    expect(bare).not.toContain("│");

    const overridden = await render(directories, "override-branch");
    expect(overridden).toContain("override-branch");
    expect(overridden).not.toContain("sibling-branch");
    expect(overridden).not.toContain("!1");
  });
});
