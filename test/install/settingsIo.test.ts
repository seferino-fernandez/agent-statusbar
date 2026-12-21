import { describe, expect, test } from "bun:test";
import path from "node:path";
import {
  antigravityInstall,
  claudeInstall,
  diagnoseInstallation,
  repairInstallation,
  uninstallInstallation,
} from "../../src/install/installer";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { compiled, uninstallOf } from "../helpers/installFixtures";

const changedError = (settingsPath: string): string =>
  `${settingsPath} changed after agent-statusbar read it, so agent-statusbar left it as it is; run the command again`;

function writeJson(runtime: MockPlatformRuntime, filePath: string, value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  runtime.writeFileSync(filePath, text, { mode: 0o600 });
  return text;
}

/**
 * Setup, repair and uninstall replace a provider's settings file atomically, through
 * a temporary file beside it renamed over it, so a failure mid-write never truncates the user's
 * settings. A settings path that is a dotfile manager's symbolic link is replaced at its target and
 * stays a link; a link that does not resolve is refused.
 */
describe("settings files are replaced atomically", () => {
  const HOME = "/test-home";
  const STAGED = "/test-home/.local/share/agent-statusbar/bin/agent-statusbar";
  const SETTINGS = "/test-home/.gemini/antigravity-cli/settings.json";
  const SETTINGS_DIR = path.dirname(SETTINGS);
  const DOTFILES = "/test-home/dotfiles";
  const LINKED = `${DOTFILES}/antigravity-settings.json`;
  const OWN = { type: "command", command: `'${STAGED}' statusline antigravity`, enabled: true };
  const STAGE_PREFIX = ".agent-statusbar.stage-";

  /** Records every path written or renamed onto, so a test can say where bytes went. */
  class Recording extends MockPlatformRuntime {
    readonly written: Array<string> = [];
    readonly renamedOnto: Array<string> = [];
    readonly operations: Array<string> = [];

    override writeFileSync(filePath: string, data: string, options?: { mode?: number }): void {
      this.written.push(filePath);
      this.operations.push(`write:${filePath}`);
      super.writeFileSync(filePath, data, options);
    }

    override writeFileBytesSync(
      filePath: string,
      data: Uint8Array,
      options?: { mode?: number; flag?: "wx" },
    ): void {
      this.written.push(filePath);
      this.operations.push(`write:${filePath}`);
      super.writeFileBytesSync(filePath, data, options);
    }

    override renameSync(oldPath: string, newPath: string): void {
      this.renamedOnto.push(newPath);
      this.operations.push(`rename:${newPath}`);
      super.renameSync(oldPath, newPath);
    }
  }

  function home<T extends MockPlatformRuntime>(runtime: T): T {
    runtime.homedir = () => HOME;
    return runtime;
  }

  /**
   * `runtime`, homed and compiled, with the binary and Antigravity's plugin files already staged by
   * a first setup, and its records cleared. A later setup finds them current and stages nothing,
   * so what it records is its settings write alone.
   */
  async function staged(runtime: Recording): Promise<Recording> {
    await antigravityInstall.setup({}, compiled(home(runtime)));
    // Later tests start with no settings file, and may link one into its place.
    runtime.unlinkSync(SETTINGS);
    runtime.written.length = 0;
    runtime.renamedOnto.length = 0;
    runtime.operations.length = 0;
    return runtime;
  }

  function temporaries(runtime: MockPlatformRuntime, directory: string): Array<string> {
    return runtime.readdirSync(directory).filter((name) => name.startsWith(STAGE_PREFIX));
  }

  /**
   * Fails any write to a non-`.bak` path in the settings directory after its first three bytes, as
   * a full disk would, or the rename onto the settings file, once {@link Failing.armed}.
   */
  class Failing extends MockPlatformRuntime {
    armed = false;

    constructor(private readonly failAt: "write" | "rename") {
      super();
    }

    private hits(filePath: string): boolean {
      return (
        this.armed &&
        this.failAt === "write" &&
        path.dirname(filePath) === SETTINGS_DIR &&
        !filePath.endsWith(".bak")
      );
    }

    private enospc(): never {
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
        code: "ENOSPC",
      });
    }

    override writeFileSync(filePath: string, data: string, options?: { mode?: number }): void {
      if (!this.hits(filePath)) {
        return super.writeFileSync(filePath, data, options);
      }
      super.writeFileSync(filePath, data.slice(0, 3), options);
      this.enospc();
    }

    override writeFileBytesSync(
      filePath: string,
      data: Uint8Array,
      options?: { mode?: number; flag?: "wx" },
    ): void {
      if (!this.hits(filePath)) {
        return super.writeFileBytesSync(filePath, data, options);
      }
      super.writeFileBytesSync(filePath, data.subarray(0, 3), options);
      this.enospc();
    }

    override renameSync(oldPath: string, newPath: string): void {
      if (this.armed && this.failAt === "rename" && newPath === SETTINGS) {
        throw Object.assign(new Error(`EACCES: permission denied, rename '${oldPath}'`), {
          code: "EACCES",
        });
      }
      super.renameSync(oldPath, newPath);
    }
  }

  for (const failAt of ["write", "rename"] as const) {
    test(`a failed ${failAt} during setup keeps the original settings bytes and leaves no temporary file`, async () => {
      const runtime = home(new Failing(failAt));
      const original = writeJson(runtime, SETTINGS, { model: "keep me" });
      runtime.armed = true;

      const result = await antigravityInstall.setup({}, compiled(runtime));

      expect(result.success).toBe(false);
      expect(runtime.readFileSync(SETTINGS)).toBe(original);
      expect(temporaries(runtime, SETTINGS_DIR)).toEqual([]);
    });

    test(`a failed ${failAt} during uninstall keeps the original settings bytes, refuses, and leaves no temporary file`, async () => {
      const runtime = home(new Failing(failAt));
      const original = writeJson(runtime, SETTINGS, { model: "keep me", statusLine: OWN });
      runtime.armed = true;

      const result = await uninstallOf(antigravityInstall, runtime);

      expect(result.removed).toEqual([]);
      expect(result.refusal?.error).toContain(failAt === "write" ? "ENOSPC" : "EACCES");
      expect(result.refusal?.remedy).toBe(
        `Repair or remove ${SETTINGS} by hand, then rerun 'agent-statusbar doctor'`,
      );
      expect(runtime.readFileSync(SETTINGS)).toBe(original);
      expect(temporaries(runtime, SETTINGS_DIR)).toEqual([]);
    });
  }

  for (const [kind, link] of [
    ["an absolute", LINKED],
    ["a relative", "../../dotfiles/antigravity-settings.json"],
  ] as const) {
    test(`${kind} settings link stays a link through setup and uninstall, its target replaced by rename`, async () => {
      const runtime = await staged(new Recording());
      writeJson(runtime, LINKED, { model: "linked" });
      runtime.symlinkSync(link, SETTINGS);

      const configured = await antigravityInstall.setup({}, runtime);

      expect(configured.success).toBe(true);
      expect(runtime.lstatSync(SETTINGS)?.isSymbolicLink()).toBe(true);
      expect(runtime.realpathSync(SETTINGS)).toBe(LINKED);
      expect(JSON.parse(runtime.readFileSync(LINKED))).toEqual({
        model: "linked",
        statusLine: OWN,
      });
      expect(runtime.renamedOnto).toEqual([`${SETTINGS}.bak`, LINKED]);

      const uninstalled = await uninstallOf(antigravityInstall, runtime);

      expect(uninstalled.removed).toEqual(["statusLine"]);
      expect(uninstalled.refusal).toBeUndefined();
      expect(runtime.lstatSync(SETTINGS)?.isSymbolicLink()).toBe(true);
      expect(runtime.realpathSync(SETTINGS)).toBe(LINKED);
      expect(JSON.parse(runtime.readFileSync(LINKED))).toEqual({ model: "linked" });
      expect(runtime.renamedOnto).toEqual([`${SETTINGS}.bak`, LINKED, LINKED]);
    });
  }

  test("a link into another directory stages settings temporaries beside the link target, not the link", async () => {
    const runtime = await staged(new Recording());
    writeJson(runtime, LINKED, { model: "linked" });
    runtime.symlinkSync(LINKED, SETTINGS);

    await antigravityInstall.setup({}, runtime);
    await uninstallOf(antigravityInstall, runtime);

    const temporaryWrites = runtime.written.filter((p) =>
      path.basename(p).startsWith(STAGE_PREFIX),
    );
    // One atomic backup in SETTINGS_DIR + two atomic writes of LINKED in DOTFILES.
    expect(temporaryWrites).toHaveLength(3);
    expect(temporaryWrites.filter((p) => path.dirname(p) === DOTFILES)).toHaveLength(2);
    expect(temporaryWrites.filter((p) => path.dirname(p) === SETTINGS_DIR)).toHaveLength(1);
    expect(temporaries(runtime, DOTFILES)).toEqual([]);
    expect(temporaries(runtime, SETTINGS_DIR)).toEqual([]);
  });

  test("writing .bak atomically replaces a symlinked .bak without modifying its target", async () => {
    const runtime = await staged(new Recording());
    const victim = `${DOTFILES}/victim.txt`;
    runtime.writeFileSync(victim, "untouched victim\n", { mode: 0o644 });
    writeJson(runtime, SETTINGS, { model: "keep me" });
    runtime.symlinkSync(victim, `${SETTINGS}.bak`);

    const configured = await antigravityInstall.setup({}, runtime);

    expect(configured.success).toBe(true);
    expect(runtime.readFileSync(victim)).toBe("untouched victim\n");
    expect(runtime.statSync(victim)?.mode).toBe(0o644);
    expect(runtime.lstatSync(`${SETTINGS}.bak`)?.isSymbolicLink()).toBe(false);
  });

  test("writing .bak replaces a .bak symlink pointing to settings.json (identical bytes) so the backup is not lost", async () => {
    const runtime = await staged(new Recording());
    const original = `${JSON.stringify({ model: "keep me" }, null, 2)}\n`;
    runtime.writeFileSync(SETTINGS, original, { mode: 0o600 });
    runtime.symlinkSync(SETTINGS, `${SETTINGS}.bak`);

    const configured = await antigravityInstall.setup({}, runtime);

    expect(configured.success).toBe(true);
    expect(runtime.lstatSync(`${SETTINGS}.bak`)?.isSymbolicLink()).toBe(false);
    expect(runtime.readFileSync(`${SETTINGS}.bak`)).toBe(original);
    expect(runtime.statSync(`${SETTINGS}.bak`)?.mode).toBe(0o600);
    expect(runtime.readFileSync(SETTINGS)).not.toBe(original);
  });

  test("writing .bak tightens mode to 0600 even when an existing .bak already holds identical bytes", async () => {
    const runtime = await staged(new Recording());
    const original = `${JSON.stringify({ model: "keep me" }, null, 2)}\n`;
    runtime.writeFileSync(SETTINGS, original, { mode: 0o600 });
    runtime.writeFileSync(`${SETTINGS}.bak`, original, { mode: 0o644 });

    const configured = await antigravityInstall.setup({}, runtime);

    expect(configured.success).toBe(true);
    expect(runtime.readFileSync(`${SETTINGS}.bak`)).toBe(original);
    expect(runtime.statSync(`${SETTINGS}.bak`)?.mode).toBe(0o600);
  });

  for (const adapter of [antigravityInstall, claudeInstall]) {
    for (const [label, previous] of [
      [
        "another tool's line taken over",
        '{ "model": "keep me", "statusLine": { "type": "command", "command": "foreign" } }\n',
      ],
      ["no status line", '{ "model": "keep me" }\n'],
    ] as const) {
      test(`${adapter.agent} backs up the previous bytes (${label}) at 0600 over an earlier backup, before replacing writable settings`, async () => {
        const runtime = await staged(new Recording());
        const settings = adapter.settingsPath(runtime)!;
        runtime.writeFileSync(settings, previous, { mode: 0o600 });
        runtime.writeFileSync(`${settings}.bak`, "earlier backup\n", { mode: 0o644 });
        runtime.operations.length = 0;

        const configured = await adapter.setup({ replaceExisting: true }, runtime);

        expect(configured.success).toBe(true);
        expect(runtime.readFileSync(`${settings}.bak`)).toBe(previous);
        expect(runtime.statSync(`${settings}.bak`)?.mode).toBe(0o600);
        expect(runtime.readFileSync(settings)).not.toBe(previous);
        const backupReplace = runtime.operations.indexOf(`rename:${settings}.bak`);
        const settingsReplace = runtime.operations.indexOf(`rename:${settings}`);
        expect(backupReplace).toBeGreaterThanOrEqual(0);
        expect(settingsReplace).toBeGreaterThanOrEqual(0);
        expect(backupReplace).toBeLessThan(settingsReplace);
      });
    }

    for (const earlier of [true, false]) {
      const outcome = earlier ? "leaves the earlier backup's bytes and time" : "creates no backup";

      /**
       * `runtime` with agent-statusbar's own entry written by a first setup, an earlier backup when
       * `earlier` is set, and the clock moved on, so a backup written now would get a new time.
       */
      async function ownEntry(runtime: Recording): Promise<{
        settings: string;
        backup: { bytes: string; mtimeMs: number | undefined } | null;
      }> {
        const settings = adapter.settingsPath(runtime)!;
        expect((await adapter.setup({}, runtime)).success).toBe(true);
        if (earlier) {
          runtime.writeFileSync(`${settings}.bak`, "earlier backup\n", { mode: 0o600 });
        }
        const stat = runtime.statSync(`${settings}.bak`);
        runtime.setNow(new Date(Date.now() + 60_000));
        runtime.operations.length = 0;
        runtime.renamedOnto.length = 0;
        return {
          settings,
          backup: stat === null ? null : { bytes: "earlier backup\n", mtimeMs: stat.mtimeMs },
        };
      }

      function expectBackupUntouched(
        runtime: Recording,
        settings: string,
        backup: { bytes: string; mtimeMs: number | undefined } | null,
      ): void {
        expect(runtime.operations).not.toContain(`write:${settings}.bak`);
        if (backup === null) {
          expect(runtime.statSync(`${settings}.bak`)).toBeNull();
        } else {
          expect(runtime.readFileSync(`${settings}.bak`)).toBe(backup.bytes);
          expect(runtime.statSync(`${settings}.bak`)?.mtimeMs).toBe(backup.mtimeMs);
        }
      }

      test(`${adapter.agent} setup changing agent-statusbar's own entry ${outcome}`, async () => {
        const runtime = await staged(new Recording());
        const { settings, backup } = await ownEntry(runtime);

        const configured = await adapter.setup({ padding: 3 }, runtime);

        expect(configured.success).toBe(true);
        expect(configured.changed).toBe(true);
        expect(JSON.parse(runtime.readFileSync(settings)).statusLine.padding).toBe(3);
        expect(runtime.renamedOnto).toContain(settings);
        expectBackupUntouched(runtime, settings, backup);
      });

      test(`${adapter.agent} repair of agent-statusbar's own drifted entry ${outcome}`, async () => {
        const runtime = await staged(new Recording());
        const { settings, backup } = await ownEntry(runtime);
        const drifted = JSON.parse(runtime.readFileSync(settings));
        drifted.statusLine.type = "static";
        writeJson(runtime, settings, drifted);

        const outcomes = await repairInstallation(
          await diagnoseInstallation(runtime),
          adapter.agent,
        );

        expect(outcomes.find((o) => "agent" in o && o.agent === adapter.agent)?.kind).toBe(
          "configured",
        );
        expect(JSON.parse(runtime.readFileSync(settings)).statusLine.type).toBe("command");
        expect(runtime.renamedOnto).toContain(settings);
        expectBackupUntouched(runtime, settings, backup);
      });
    }

    for (const linked of [false, true]) {
      test(`${adapter.agent} preserves the previous backup when ${linked ? "linked" : "plain"} read-only settings refuse replacement`, async () => {
        const runtime = await staged(new Recording());
        const settings = adapter.settingsPath(runtime)!;
        const destination = linked ? LINKED : settings;
        const text = JSON.stringify({ statusLine: { type: "command", command: "foreign" } });
        const backup = "previous foreign status line\n\u0000preserve these bytes\n";
        runtime.writeFileSync(destination, text, { mode: 0o444 });
        if (linked) {
          runtime.symlinkSync(destination, settings);
        }
        runtime.writeFileSync(`${settings}.bak`, backup);
        expect(runtime.statSync(settings)?.mode).toBe(0o444);

        const configured = await adapter.setup({ replaceExisting: true }, runtime);

        expect(configured.success).toBe(false);
        expect(configured.error).toBe(
          `${settings} is read-only; agent-statusbar will not replace it`,
        );
        expect(runtime.readFileSync(`${settings}.bak`)).toBe(backup);
        expect(runtime.readFileSync(destination)).toBe(text);
        expect(runtime.statSync(destination)?.mode).toBe(0o444);
        if (linked) {
          expect(runtime.lstatSync(settings)?.isSymbolicLink()).toBe(true);
        }
        expect(runtime.written.filter((p) => path.basename(p).startsWith(STAGE_PREFIX))).toEqual(
          [],
        );
        expect(runtime.renamedOnto).toEqual([]);
      });
    }
  }

  test("a read-only settings file is refused by setup and uninstall, its bytes and mode untouched", async () => {
    const runtime = await staged(new Recording());
    const text = JSON.stringify(
      { model: "keep me", statusLine: { ...OWN, enabled: false } },
      null,
      2,
    );
    runtime.writeFileSync(SETTINGS, text, { mode: 0o444 });
    // Not vacuous: the mock reports the mode the guard reads.
    expect(runtime.statSync(SETTINGS)?.mode).toBe(0o444);

    const configured = await antigravityInstall.setup({}, runtime);
    const uninstalled = await uninstallOf(antigravityInstall, runtime);

    expect(configured.success).toBe(false);
    expect(configured.error).toBe(`${SETTINGS} is read-only; agent-statusbar will not replace it`);
    expect(uninstalled.removed).toEqual([]);
    expect(uninstalled.refusal?.error).toBe(
      `${SETTINGS} is read-only; agent-statusbar will not replace it`,
    );
    expect(uninstalled.refusal?.remedy).toBe(
      `Repair or remove ${SETTINGS} by hand, then rerun 'agent-statusbar doctor'`,
    );
    expect(runtime.readFileSync(SETTINGS)).toBe(text);
    expect(runtime.statSync(SETTINGS)?.mode).toBe(0o444);
    expect(runtime.written.filter((p) => path.basename(p).startsWith(STAGE_PREFIX))).toEqual([]);
    expect(runtime.renamedOnto).toEqual([]);
  });

  test("a settings file that turns read-only after setup's check is still refused at the write, its backup untouched", async () => {
    /**
     * Reports {@link SETTINGS} without its owner write bit from the first write after
     * {@link TurnsReadOnly.armed}, which is staging's: setup checks the file before it stages.
     */
    class TurnsReadOnly extends Recording {
      armed = false;
      turned = false;

      override writeFileBytesSync(
        filePath: string,
        data: Uint8Array,
        options?: { mode?: number; flag?: "wx" },
      ): void {
        if (this.armed) {
          this.armed = false;
          this.turned = true;
        }
        super.writeFileBytesSync(filePath, data, options);
      }

      override statSync(filePath: string): ReturnType<MockPlatformRuntime["statSync"]> {
        const stat = super.statSync(filePath);
        return this.turned && filePath === SETTINGS && stat !== null
          ? { ...stat, mode: 0o444 }
          : stat;
      }
    }
    const runtime = compiled(home(new TurnsReadOnly())) as TurnsReadOnly;
    const text = writeJson(runtime, SETTINGS, { model: "keep me" });
    const backup = "previous backup\n";
    runtime.writeFileSync(`${SETTINGS}.bak`, backup);
    runtime.operations.length = 0;
    runtime.armed = true;

    const configured = await antigravityInstall.setup({}, runtime);

    // Not vacuous: the file turned read-only only once the binary was being staged.
    expect(runtime.turned).toBe(true);
    expect(runtime.statSync(STAGED)).not.toBeNull();
    expect(configured.success).toBe(false);
    expect(configured.error).toBe(`${SETTINGS} is read-only; agent-statusbar will not replace it`);
    expect(runtime.readFileSync(`${SETTINGS}.bak`)).toBe(backup);
    expect(runtime.operations).not.toContain(`write:${SETTINGS}.bak`);
    expect(runtime.readFileSync(SETTINGS)).toBe(text);
    expect(runtime.renamedOnto).not.toContain(SETTINGS);
    expect(temporaries(runtime, SETTINGS_DIR)).toEqual([]);
  });

  test("a dangling settings link fails setup, and uninstall writes nothing through it", async () => {
    const runtime = await staged(new Recording());
    const missing = `${DOTFILES}/missing.json`;
    const backup = "previous foreign status line\n";
    runtime.writeFileSync(`${SETTINGS}.bak`, backup);
    runtime.written.length = 0;
    runtime.symlinkSync(missing, SETTINGS);

    const configured = await antigravityInstall.setup({}, runtime);

    expect(configured.success).toBe(false);
    expect(configured.error).toBe(`${SETTINGS} is a symbolic link that does not resolve`);
    expect(runtime.lstatSync(SETTINGS)?.isSymbolicLink()).toBe(true);
    expect(runtime.statSync(missing)).toBeNull();
    expect(runtime.readFileSync(`${SETTINGS}.bak`)).toBe(backup);
    expect(runtime.written).toEqual([]);
    expect(runtime.renamedOnto).toEqual([]);

    // Through a dangling link the file reads as absent, so uninstall has nothing to remove.
    const uninstalled = await uninstallOf(antigravityInstall, runtime);

    expect(uninstalled.removed).toEqual([]);
    expect(uninstalled.refusal).toBeUndefined();
    expect(runtime.lstatSync(SETTINGS)?.isSymbolicLink()).toBe(true);
    expect(runtime.statSync(missing)).toBeNull();
    expect(runtime.readFileSync(`${SETTINGS}.bak`)).toBe(backup);
    expect(runtime.written).toEqual([]);
    expect(runtime.renamedOnto).toEqual([]);
  });

  /**
   * Just before replacing a settings file, setup, repair and uninstall re-read it, and
   * refuse, writing nothing to it or its `.bak`, when it is no longer what the plan read.
   */
  describe("a settings file that changed after the plan read it is left as it is", () => {
    const CLAUDE_SETTINGS = "/test-home/.claude/settings.json";
    /** What another tool writes between the plan's read and the write. */
    const THEIRS = '{ "model": "written by another tool" }\n';

    /**
     * Another tool writing {@link THEIRS} to {@link SETTINGS} once, after {@link Interloper.armed}:
     * on `"read"`, right after a byte read of the file, which still returns the bytes it read, so
     * the plan made from them is stale; on `"create"`, right after a stat that found no
     * file, so the plan believes it absent. It fires once, since the re-check reads the file again.
     */
    class Interloper extends Recording {
      armed = false;
      fired = false;

      constructor(private readonly on: "read" | "create") {
        super();
      }

      private interlope(): void {
        this.armed = false;
        this.fired = true;
        super.writeFileSync(SETTINGS, THEIRS, { mode: 0o600 });
      }

      override readFileRangeBytes(filePath: string, start: number, length: number): Uint8Array {
        const bytes = super.readFileRangeBytes(filePath, start, length);
        if (this.armed && this.on === "read" && filePath === SETTINGS) {
          this.interlope();
        }
        return bytes;
      }

      override statSync(filePath: string): ReturnType<MockPlatformRuntime["statSync"]> {
        const stat = super.statSync(filePath);
        if (this.armed && this.on === "create" && filePath === SETTINGS && stat === null) {
          this.interlope();
        }
        return stat;
      }
    }

    test("setup refuses a file written after its read, leaving the file and the previous backup", async () => {
      const runtime = new Interloper("read");
      await staged(runtime);
      writeJson(runtime, SETTINGS, { model: "mine" });
      const backup = "previous backup\n";
      runtime.writeFileSync(`${SETTINGS}.bak`, backup);
      runtime.armed = true;

      const result = await antigravityInstall.setup({}, runtime);

      expect(runtime.fired).toBe(true);
      expect(result.success).toBe(false);
      expect(result.error).toBe(changedError(SETTINGS));
      expect(runtime.readFileSync(SETTINGS)).toBe(THEIRS);
      expect(runtime.readFileSync(`${SETTINGS}.bak`)).toBe(backup);
      expect(runtime.renamedOnto).toEqual([]);
      expect(temporaries(runtime, SETTINGS_DIR)).toEqual([]);
    });

    test("setup refuses a file created after its read found none, and writes no backup", async () => {
      const runtime = new Interloper("create");
      await staged(runtime);
      runtime.armed = true;

      const result = await antigravityInstall.setup({}, runtime);

      expect(runtime.fired).toBe(true);
      expect(result.success).toBe(false);
      expect(result.error).toBe(changedError(SETTINGS));
      expect(runtime.readFileSync(SETTINGS)).toBe(THEIRS);
      expect(runtime.statSync(`${SETTINGS}.bak`)).toBeNull();
      expect(runtime.renamedOnto).toEqual([]);
    });

    test("repair fails an adapter whose file changed after its read, and still repairs the next", async () => {
      const runtime = new Interloper("read");
      await staged(runtime);
      // agent-statusbar is set up for Antigravity by its staged plugin files and for Claude by its own
      // entry, drifted: drift the repair fixes, so both adapters write.
      writeJson(runtime, SETTINGS, { model: "mine" });
      writeJson(runtime, CLAUDE_SETTINGS, {
        model: "mine",
        statusLine: { type: "static", command: `'${STAGED}' statusline claude` },
      });
      const diagnosis = await diagnoseInstallation(runtime);
      runtime.armed = true;

      const outcomes = await repairInstallation(diagnosis);

      expect(runtime.fired).toBe(true);
      const outcomeOf = (agent: string) =>
        outcomes.find((outcome) => "agent" in outcome && outcome.agent === agent);
      expect(outcomeOf("antigravity")).toEqual({
        kind: "failed",
        agent: "antigravity",
        error: changedError(SETTINGS),
      });
      expect(runtime.readFileSync(SETTINGS)).toBe(THEIRS);
      expect(runtime.statSync(`${SETTINGS}.bak`)).toBeNull();
      expect(outcomeOf("claude")?.kind).toBe("configured");
      expect(JSON.parse(runtime.readFileSync(CLAUDE_SETTINGS)).statusLine.command).toBe(
        `'${STAGED}' statusline claude`,
      );
    });

    test("uninstall refuses a file written after its read, with no by-hand remedy, and still uninstalls the next", async () => {
      const runtime = new Interloper("read");
      await staged(runtime);
      writeJson(runtime, SETTINGS, { model: "mine", statusLine: OWN });
      writeJson(runtime, CLAUDE_SETTINGS, {
        model: "mine",
        statusLine: { type: "command", command: `'${STAGED}' statusline claude` },
      });
      runtime.armed = true;

      const uninstalled = await uninstallInstallation(runtime);

      expect(runtime.fired).toBe(true);
      const resultOf = (agent: string) =>
        uninstalled.adapters.find((result) => result.agent === agent);
      const antigravity = resultOf("antigravity");
      expect(antigravity?.removed).toEqual([]);
      expect(antigravity?.refusal).toStrictEqual({ error: changedError(SETTINGS) });
      expect(runtime.readFileSync(SETTINGS)).toBe(THEIRS);
      expect(runtime.renamedOnto).not.toContain(SETTINGS);
      expect(resultOf("claude")?.removed).toEqual(["statusLine"]);
      expect(JSON.parse(runtime.readFileSync(CLAUDE_SETTINGS))).toEqual({ model: "mine" });
    });

    test("planning reads a settings file's bytes once, and never through readFileSync", async () => {
      /** Counts the reads of {@link SETTINGS} once {@link Counting.armed}. */
      class Counting extends Recording {
        armed = false;
        readonly reads = { readFileSync: 0, readFileRangeBytes: 0 };

        override readFileSync(filePath: string): string {
          if (this.armed && filePath === SETTINGS) {
            this.reads.readFileSync++;
          }
          return super.readFileSync(filePath);
        }

        override readFileRangeBytes(filePath: string, start: number, length: number): Uint8Array {
          if (this.armed && filePath === SETTINGS) {
            this.reads.readFileRangeBytes++;
          }
          return super.readFileRangeBytes(filePath, start, length);
        }
      }
      const runtime = new Counting();
      await staged(runtime);
      expect((await antigravityInstall.setup({}, runtime)).changed).toBe(true);
      runtime.armed = true;

      const result = await antigravityInstall.setup({}, runtime);

      expect(result).toMatchObject({ success: true, changed: false });
      expect(runtime.reads).toEqual({ readFileSync: 0, readFileRangeBytes: 1 });
    });
  });
});
