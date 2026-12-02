import { expect, test } from "bun:test";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");

/**
 * Run `body` in a fresh process and return what it printed as JSON.
 *
 * Fresh because both registries build an entry once per process, and any earlier test in the same
 * run may already have read every one of them.
 */
function inFreshProcess(body: string): Record<string, unknown> {
  const result = Bun.spawnSync(["bun", "-e", body], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return JSON.parse(result.stdout.toString()) as Record<string, unknown>;
}

test("importing the themes barrel synthesizes Classic and nothing else", () => {
  const seen = inFreshProcess(`
    import { spyOn } from "bun:test";
    import * as synthesis from "./src/themes/synthesis";
    const synthesize = spyOn(synthesis, "synthesizeTheme");
    const { BUILTIN_THEMES } = await import("./src/themes");
    const atImport = synthesize.mock.calls.map(([palette]) => palette.name);
    const keys = Object.keys(BUILTIN_THEMES);
    const enumerable = keys.every((key) => Object.hasOwn(BUILTIN_THEMES, key));
    const first = BUILTIN_THEMES.nord;
    const second = BUILTIN_THEMES["nord"];
    const afterNord = synthesize.mock.calls.map(([palette]) => palette.name);
    const unbuilt = keys.filter(
      (key) => typeof Object.getOwnPropertyDescriptor(BUILTIN_THEMES, key).get === "function",
    );
    console.log(JSON.stringify({
      atImport, keys, enumerable, same: first === second, nordIsTheme: typeof first.cwd === "object",
      afterNord, unbuilt,
    }));
  `);

  expect(seen.atImport).toEqual(["Classic"]);
  expect(seen.keys).toEqual([
    "agent-statusbar",
    "classic",
    "catppuccin-mocha",
    "tokyo-night",
    "dracula",
    "nord",
    "gruvbox",
    "cyberpunk",
    "minimal-mono",
  ]);
  expect(seen.enumerable).toBe(true);
  // Reading `nord` twice synthesizes it once and hands back the same object both times.
  expect(seen.afterNord).toEqual(["Classic", "Nord"]);
  expect(seen.same).toBe(true);
  expect(seen.nordIsTheme).toBe(true);
  // Every other lazy theme is still an unread accessor.
  expect(seen.unbuilt).toEqual([
    "agent-statusbar",
    "catppuccin-mocha",
    "tokyo-night",
    "dracula",
    "gruvbox",
    "cyberpunk",
    "minimal-mono",
  ]);
});

test("only the default unicode pack is built at import, and every other pack on its first read, once", () => {
  // Building a pack reads every slot name, so reads of the first slot name count builds.
  const seen = inFreshProcess(`
    import { mock } from "bun:test";
    const slots = await import("./src/themes/slots");
    let builds = 0;
    const counted = new Proxy(slots.ICON_SLOT_NAMES, {
      get(target, key, receiver) {
        if (key === "0") builds += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    mock.module("./src/themes/slots", () => ({ ...slots, ICON_SLOT_NAMES: counted }));
    const { ICON_PACKS, defaultIcons } = await import("./src/themes");
    const atImport = builds;
    const keys = Object.keys(ICON_PACKS);
    // A pack still behind its accessor has not been built.
    const builtAtImport = keys.filter(
      (key) => typeof Object.getOwnPropertyDescriptor(ICON_PACKS, key).get !== "function",
    );
    const firstReads = {};
    for (const name of ["nerdfonts", "emoji", "ascii", "none"]) {
      const before = builds;
      void ICON_PACKS[name];
      firstReads[name] = builds - before;
    }
    const beforeSecond = builds;
    const first = ICON_PACKS.emoji;
    const second = ICON_PACKS["emoji"];
    console.log(JSON.stringify({
      keys, atImport, builtAtImport, firstReads, secondRead: builds - beforeSecond,
      same: first === second, unicodeIsDefault: ICON_PACKS.unicode === defaultIcons,
      confirm: first.confirm, emojiOwn: Object.hasOwn(ICON_PACKS, "emoji"),
    }));
  `);

  expect(seen.keys).toEqual(["nerdfonts", "unicode", "emoji", "ascii", "none"]);
  // Importing builds one pack, the default one.
  expect(seen.atImport).toBe(1);
  expect(seen.builtAtImport).toEqual(["unicode"]);
  // Each other pack is built by its first read and not before it, and not again by a later read.
  expect(seen.firstReads).toEqual({ nerdfonts: 1, emoji: 1, ascii: 1, none: 1 });
  expect(seen.secondRead).toBe(0);
  expect(seen.same).toBe(true);
  expect(seen.unicodeIsDefault).toBe(true);
  expect(seen.confirm).toBe("⚠️ ");
  expect(seen.emojiOwn).toBe(true);
});
