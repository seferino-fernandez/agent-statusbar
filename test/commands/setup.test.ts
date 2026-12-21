import { describe, expect, spyOn, test } from "bun:test";
import { SetupCommand, readSetupSelections } from "../../src/commands/setup";
import type { SetupSelections } from "../../src/commands/setup";
import { stagedBinaryPath } from "../../src/install/staging";
import { compiledMockRuntime, mockBuild } from "../helpers/installFixtures";

const DEFAULTS: SetupSelections = { agentArg: "antigravity", replaceExisting: false };

/** A successful parse: the defaults, overridden by `fields`. */
function selected(fields: Partial<SetupSelections>) {
  return { ok: true as const, selections: { ...DEFAULTS, ...fields } };
}

describe("readSetupSelections", () => {
  test.each<[Array<string>, Array<string>, Partial<SetupSelections>]>([
    [["--agent=claude"], ["--agent", "claude"], { agentArg: "claude" }],
    [
      ["claude", "--refresh-interval=5"],
      ["claude", "--refresh-interval", "5"],
      { agentArg: "claude", refreshInterval: 5 },
    ],
    // 1 second is the lowest interval accepted.
    [
      ["claude", "--refresh-interval=1"],
      ["claude", "--refresh-interval", "1"],
      { agentArg: "claude", refreshInterval: 1 },
    ],
    [["--padding=2"], ["--padding", "2"], { padding: 2 }],
  ])("%p and %p select the same", (equalsForm, spaceForm, expected) => {
    expect(readSetupSelections(equalsForm)).toEqual(selected(expected));
    expect(readSetupSelections(spaceForm)).toEqual(selected(expected));
  });

  test.each<[Array<string>, Partial<SetupSelections>]>([
    [["--padding", "1", "--padding=2"], { padding: 2 }],
    [["--padding=2", "--padding", "1"], { padding: 1 }],
    [["claude", "--agent-panel", "--no-agent-panel"], { agentArg: "claude", agentPanel: false }],
    [["claude", "--no-agent-panel", "--agent-panel"], { agentArg: "claude", agentPanel: true }],
    [
      ["claude", "--no-refresh", "--refresh-interval", "5"],
      { agentArg: "claude", refreshInterval: 5 },
    ],
    [
      ["claude", "--refresh-interval", "5", "--no-refresh"],
      { agentArg: "claude", refreshInterval: null },
    ],
  ])("%p is last-wins", (args, expected) => {
    expect(readSetupSelections(args)).toEqual(selected(expected));
  });

  test.each<[Array<string>, Partial<SetupSelections>]>([
    [[], { agentArg: "antigravity" }],
    [["antigravity"], { agentArg: "antigravity" }],
    [["claude"], { agentArg: "claude" }],
    [["--agent", "claude"], { agentArg: "claude" }],
    [["--agent=claude"], { agentArg: "claude" }],
    [["-a", "claude"], { agentArg: "claude" }],
  ])("%p names the agent once and selects it", (args, expected) => {
    expect(readSetupSelections(args)).toEqual(selected(expected));
  });

  test.each([
    [["claude", "antigravity"], "claude", "antigravity"],
    [["antigravity", "claude"], "antigravity", "claude"],
    [["claude", "claude"], "claude", "claude"],
    [["claude", "--agent", "antigravity"], "claude", "antigravity"],
    [["--agent", "claude", "antigravity"], "claude", "antigravity"],
    [["-a", "claude", "--agent", "claude"], "claude", "claude"],
    [["--agent=claude", "--agent=antigravity"], "claude", "antigravity"],
    [["claude", "--agent", "antigravity", "-a", "claude"], "claude", "antigravity"],
  ])("%p names the agent twice and is refused", (args, first, second) => {
    expect(readSetupSelections(args)).toEqual({
      ok: false,
      error: `error: setup takes one agent, and '${first}' and '${second}' were both named`,
    });
  });

  test.each([
    [["--agent="], "error: missing value for setup argument '--agent'"],
    [["-a", ""], "error: missing value for setup argument '-a'"],
    [
      ["claude", "--refresh-interval="],
      "error: --refresh-interval must be an integer of at least 1",
    ],
    [
      ["claude", "--refresh-interval", ""],
      "error: --refresh-interval must be an integer of at least 1",
    ],
    [["--padding="], "error: --padding must be a non-negative integer"],
    // An empty value is refused even when a valid one follows it.
    [["--agent=", "--agent", "claude"], "error: missing value for setup argument '--agent'"],
  ])("an empty value in %p is refused", (args, error) => {
    expect(readSetupSelections(args)).toEqual({ ok: false, error });
  });

  test.each([
    [["--padding", "-1", "--padding", "2"], "error: --padding must be a non-negative integer"],
    [["--agent", "codex", "--agent", "claude"], "error: unknown agent 'codex'"],
  ])("every occurrence in %p is validated", (args, error) => {
    expect(readSetupSelections(args)).toEqual({ ok: false, error });
  });

  test.each([
    // A parse error comes before an invalid value earlier in argv.
    [["--refresh-interval", "soon", "--bogus"], "error: unknown setup argument '--bogus'"],
    // An invalid value comes before an ownership error earlier in argv.
    [
      ["antigravity", "--agent-panel", "--padding", "x"],
      "error: --padding must be a non-negative integer",
    ],
    // An invalid value comes before a second naming of the agent earlier in argv.
    [
      ["claude", "antigravity", "--padding", "x"],
      "error: --padding must be a non-negative integer",
    ],
    // A second naming of the agent comes before an ownership error, whichever agent would settle.
    [
      ["claude", "antigravity", "--stack-with-default"],
      "error: setup takes one agent, and 'claude' and 'antigravity' were both named",
    ],
    [
      ["claude", "antigravity", "--no-refresh"],
      "error: setup takes one agent, and 'claude' and 'antigravity' were both named",
    ],
  ])("%p reports the earlier tier first", (args, error) => {
    expect(readSetupSelections(args)).toEqual({ ok: false, error });
  });

  test.each([
    // Setup writes only the settings file its provider reads, so no flag names another one.
    [
      ["claude", "--settings-path", "/x/settings.json"],
      "error: unknown setup argument '--settings-path'",
    ],
  ])("%p is an argument error", (args, error) => {
    expect(readSetupSelections(args)).toEqual({ ok: false, error });
  });

  test("an adapter-owned flag in the `=` form is still checked for ownership", () => {
    expect(readSetupSelections(["antigravity", "--refresh-interval=5"])).toEqual({
      ok: false,
      error: "error: --refresh-interval applies only to claude, not antigravity",
    });
    expect(readSetupSelections(["claude", "--padding=2", "--refresh-interval=5"])).toEqual(
      selected({ agentArg: "claude", padding: 2, refreshInterval: 5 }),
    );
  });
});

describe("SetupCommand argument errors", () => {
  const usage = `usage: agent-statusbar ${new SetupCommand().usage}\n`;
  // A settings file outside every provider's own path, which no refused run may create.
  const elsewhere = "/mock/home/work/.claude/settings.json";

  test.each([
    [["claude", "--settings-path", elsewhere], "error: unknown setup argument '--settings-path'"],
    [
      ["claude", "antigravity"],
      "error: setup takes one agent, and 'claude' and 'antigravity' were both named",
    ],
    [
      ["claude", "claude"],
      "error: setup takes one agent, and 'claude' and 'claude' were both named",
    ],
    [
      ["claude", "--agent", "antigravity"],
      "error: setup takes one agent, and 'claude' and 'antigravity' were both named",
    ],
    [
      ["--agent", "claude", "antigravity"],
      "error: setup takes one agent, and 'claude' and 'antigravity' were both named",
    ],
    [
      ["-a", "claude", "--agent", "claude"],
      "error: setup takes one agent, and 'claude' and 'claude' were both named",
    ],
    [
      ["--agent=claude", "--agent=antigravity"],
      "error: setup takes one agent, and 'claude' and 'antigravity' were both named",
    ],
  ])(
    "%p prints the error and usage on stderr only, writes nothing, and exits 1",
    async (args, error) => {
      const runtime = compiledMockRuntime("/mock/home");
      const writes = [
        spyOn(runtime, "writeFileSync"),
        spyOn(runtime, "writeFileBytesSync"),
        spyOn(runtime, "mkdirSync"),
        spyOn(runtime, "renameSync"),
      ];
      let stdout = "";
      let stderr = "";
      const code = await new SetupCommand().execute({
        args,
        runtime,
        stdout: (s) => (stdout += s),
        stderr: (s) => (stderr += s),
      });
      expect({ code, stdout, stderr }).toEqual({
        code: 1,
        stdout: "",
        stderr: `${error}\n${usage}`,
      });
      for (const write of writes) {
        expect(write).not.toHaveBeenCalled();
      }
      expect(runtime.statSync(elsewhere)).toBeNull();
      expect(runtime.statSync(stagedBinaryPath(runtime)!)).toBeNull();
    },
  );

  test("an unknown --agent value's control code points print as visible escapes", async () => {
    let stdout = "";
    let stderr = "";
    const code = await new SetupCommand().execute({
      args: ["--agent=x\x1b]0;PWNED\x07"],
      runtime: compiledMockRuntime("/mock/home"),
      stdout: (s) => (stdout += s),
      stderr: (s) => (stderr += s),
    });
    expect({ code, stdout, stderr }).toEqual({
      code: 1,
      stdout: "",
      stderr: `error: unknown agent 'x\\u001b]0;PWNED\\u0007'\n${usage}`,
    });
  });

  test("the `=` form installs what the space form installs", async () => {
    const runtime = compiledMockRuntime("/mock/home");
    let stderr = "";
    const code = await new SetupCommand().execute({
      args: ["--agent=claude", "--padding=3", "--refresh-interval=7"],
      runtime,
      stdout: () => {},
      stderr: (s) => (stderr += s),
    });
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const { statusLine } = JSON.parse(runtime.readFileSync("/mock/home/.claude/settings.json")) as {
      statusLine: { padding?: number; refreshInterval?: number };
    };
    expect({ padding: statusLine.padding, refreshInterval: statusLine.refreshInterval }).toEqual({
      padding: 3,
      refreshInterval: 7,
    });
  });
});

describe("setup says how to run the staged binary by name when PATH does not reach it", () => {
  const HOME = "/mock/home";
  const STAGED = `${HOME}/.local/share/agent-statusbar/bin/agent-statusbar`;
  const REPORT =
    `Successfully configured statusLine in ${HOME}/.gemini/antigravity-cli/settings.json\n` +
    `Command: '${STAGED}' statusline antigravity\n` +
    `Binary: ${STAGED} (staged)\n` +
    `Plugin files: ${HOME}/.gemini/config/plugins/agent-statusbar (staged)\n`;
  const HINT = `Not on PATH: call '${STAGED}' directly, or add ${HOME}/.local/share/agent-statusbar/bin to PATH to run it as agent-statusbar.\n`;

  /**
   * `setup antigravity` on an empty home whose environment holds `PATH` as given, run from `cwd`
   * when one is given.
   */
  async function setUpWith(
    pathValue: string | undefined,
    {
      prepare = () => {},
      cwd,
    }: { prepare?: (runtime: ReturnType<typeof compiledMockRuntime>) => void; cwd?: string } = {},
  ) {
    const runtime = compiledMockRuntime(HOME, mockBuild("A"), { env: { PATH: pathValue }, cwd });
    prepare(runtime);
    let stdout = "";
    let stderr = "";
    const code = await new SetupCommand().execute({
      args: ["antigravity"],
      runtime,
      stdout: (s) => (stdout += s),
      stderr: (s) => (stderr += s),
    });
    return { code, stdout, stderr };
  }

  test.each([
    ["unset", undefined],
    ["empty", ""],
    ["without an agent-statusbar", "/usr/bin:/bin"],
  ])("a PATH %s ends the report with the hint", async (_label, pathValue) => {
    expect(await setUpWith(pathValue)).toEqual({ code: 0, stdout: REPORT + HINT, stderr: "" });
  });

  test.each([
    ["empty", ""],
    ["with an empty entry", ":/usr/bin"],
  ])(
    "a PATH %s ends the report with the hint when setup runs from the staged binary's directory",
    async (_label, pathValue) => {
      const run = await setUpWith(pathValue, { cwd: `${HOME}/.local/share/agent-statusbar/bin` });
      expect(run).toEqual({ code: 0, stdout: REPORT + HINT, stderr: "" });
    },
  );

  test("a symbolic link on PATH to the staged binary leaves the hint out", async () => {
    const run = await setUpWith("/usr/bin:/mock/links", {
      prepare: (runtime) => runtime.symlinkSync(STAGED, "/mock/links/agent-statusbar"),
    });
    expect(run).toEqual({ code: 0, stdout: REPORT, stderr: "" });
  });

  test("an agent-statusbar on PATH that is not the staged binary keeps the hint", async () => {
    const run = await setUpWith("/opt/bin", {
      prepare: (runtime) =>
        runtime.writeFileBytesSync("/opt/bin/agent-statusbar", mockBuild("A"), { mode: 0o755 }),
    });
    expect(run).toEqual({ code: 0, stdout: REPORT + HINT, stderr: "" });
  });
});
