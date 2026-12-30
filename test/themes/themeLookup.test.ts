import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseColor } from "../../src/text/color";
import type { PlatformRuntime } from "../../src/platform/platformRuntime";
import { CaseInsensitiveRuntime, TempRootRuntime } from "../helpers/runtime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { cascade } from "../../src/config/cascade";
import { lookupTheme, resolveTheme, themeFileNames } from "../../src/themes";

/**
 * A `MockPlatformRuntime` that counts what the theme lookup asks the filesystem for.
 *
 * `Proxy` rather than a subclass so the count cannot miss a call that reaches the runtime by some
 * other route: everything goes through `get`.
 */
function counting(runtime: MockPlatformRuntime) {
  const calls: Record<string, number> = {};
  const proxy = new Proxy(runtime, {
    get(target, property, receiver) {
      // oxlint-disable-next-line quality/no-reflect-get -- a Proxy get trap forwards with Reflect.get so accessors see the receiver and symbol keys resolve
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function" || typeof property !== "string") {
        return value;
      }
      return (...args: Array<unknown>) => {
        calls[property] = (calls[property] ?? 0) + 1;
        return (value as (...rest: Array<unknown>) => unknown).apply(target, args);
      };
    },
  }) as unknown as PlatformRuntime;
  return { runtime: proxy, calls };
}

/** What one lookup asked the filesystem: the stats, link checks, listings and reads it made. */
function fileSystemCalls(calls: Record<string, number>) {
  return {
    statSync: calls.statSync ?? 0,
    lstatSync: calls.lstatSync ?? 0,
    realpathSync: calls.realpathSync ?? 0,
    readdirSync: calls.readdirSync ?? 0,
    readFileSync: calls.readFileSync ?? 0,
  };
}

/** The accent the fixture below sets: the observable that says this file, and no other, loaded. */
const MEASURED_ACCENT = "#00ff9f";

const THEME_TOML = `
icons = "ascii"

accent = "${MEASURED_ACCENT}"
`;

/**
 * Search-path discovery is preset lookup's two passes. The exact pass checks
 * `<name>.toml` in each directory with one `lstat`, and confirms a hit's on-disk spelling with one
 * `realpath`. Only when no directory has the exact name does the alias pass stat each directory and
 * list each that exists, and stat the entry it matches, which a directory does not satisfy.
 * A direct path takes one stat.
 */
describe("theme resolution cost", () => {
  test("repeated terminal suffixes generate no candidates", () => {
    const base = new MockPlatformRuntime();
    base.setEnv("AGENT_STATUSBAR_THEMES_DIR", "/themes");
    base.writeFileSync("/themes/my_theme.toml", THEME_TOML);
    const { runtime, calls } = counting(base);

    const resolution = resolveTheme("my-theme.toml.toml", runtime);

    expect(resolution.palette.name).toBe("Classic");
    expect(fileSystemCalls(calls)).toEqual({
      statSync: 0,
      lstatSync: 0,
      realpathSync: 0,
      readdirSync: 0,
      readFileSync: 0,
    });
  });

  test("a direct theme path still resolves", () => {
    const base = new MockPlatformRuntime({ cwd: "/project" });
    base.writeFileSync("/themes/direct.toml", THEME_TOML);
    base.writeFileSync("/project/relative.toml", THEME_TOML);

    expect(resolveTheme("/themes/direct.toml", base).palette.accent).toEqual(
      parseColor(MEASURED_ACCENT),
    );
    expect(resolveTheme("./relative.toml", base).palette.accent).toEqual(
      parseColor(MEASURED_ACCENT),
    );
  });

  /**
   * The ceiling: an alias in the last directory, with all three present. The alias pass lists every
   * one of them, the one readdir per search directory preset lookup already pays on an exact miss,
   * and stats only the entry it matches.
   */
  test("the cold worst case, an alias in the last of three present directories, is three lstats, four stats, three listings and one read", () => {
    const base = new MockPlatformRuntime();
    base.setEnv("AGENT_STATUSBAR_THEMES_DIR", "/themes");
    base.setEnv("XDG_CONFIG_HOME", "/xdg");
    base.writeFileSync("/themes/other.toml", THEME_TOML);
    base.writeFileSync("/xdg/agent-statusbar/themes/other.toml", THEME_TOML);
    base.writeFileSync(`${base.homedir()}/.config/agent-statusbar/themes/a-b-c.toml`, THEME_TOML);
    const { runtime, calls } = counting(base);

    const resolution = resolveTheme("a-b_c.toml", runtime);

    expect(resolution.palette.accent).toEqual(parseColor(MEASURED_ACCENT));
    expect(fileSystemCalls(calls)).toEqual({
      statSync: 4,
      lstatSync: 3,
      realpathSync: 0,
      readdirSync: 3,
      readFileSync: 1,
    });
  });

  test("naming the same theme four times in one cascade costs one lookup: one lstat, one realpath and one read", () => {
    const base = new MockPlatformRuntime();
    base.setEnv("AGENT_STATUSBAR_THEMES_DIR", "/themes");
    base.writeFileSync("/themes/measured.toml", THEME_TOML);
    const { runtime, calls } = counting(base);

    const config = cascade(
      [
        { theme: { name: "measured" }, layout: { lines: [[{ type: "model" }]] } },
        { theme: { name: "measured" } },
        { theme: { name: "measured" }, layout: { lines: [[{ type: "model" }]] } },
        { theme: { name: "measured" } },
      ],
      runtime,
    );

    expect(config.palette.accent).toEqual(parseColor(MEASURED_ACCENT));
    expect(fileSystemCalls(calls)).toEqual({
      statSync: 0,
      lstatSync: 1,
      realpathSync: 1,
      readdirSync: 0,
      readFileSync: 1,
    });
  });
});

function themesIn(make: () => MockPlatformRuntime, files: Record<string, string>) {
  const runtime = make();
  runtime.setEnv("AGENT_STATUSBAR_THEMES_DIR", "/td");
  runtime.setEnv("XDG_CONFIG_HOME", "/xdg");
  for (const [file, accent] of Object.entries(files)) {
    runtime.writeFileSync(file, `accent = "${accent}"\n`);
  }
  return runtime;
}

function selected(name: string, runtime: PlatformRuntime): string | undefined {
  const found = lookupTheme(name, runtime);
  return found.kind === "file" ? found.path : undefined;
}

/**
 * A custom theme name selects by the rule a custom preset name does: an exact `<name>.toml`
 * in any search directory wins over an alias that ignores `-`, `_` and case, only an entry ending
 * in lower-case `.toml` is a theme file, and every stem `themeFileNames` offers selects its own file.
 * Each case runs on a filesystem that minds case, as Linux's does, and on one that ignores it, as
 * macOS's does by default, and must answer the same on both.
 */
describe("custom theme lookup follows preset lookup's rule", () => {
  const filesystems = [
    { filesystem: "a case-sensitive filesystem", make: () => new MockPlatformRuntime() },
    { filesystem: "a case-insensitive filesystem", make: () => new CaseInsensitiveRuntime() },
  ] as const;

  /**
   * The two mock filesystems, and the real one under a temporary root, because lookup depends on
   * filesystem semantics the mocks only model. Each world takes the same fixture, paths written as
   * `/td/...` and `/xdg/...`, and hands back its runtime and how to clean it up.
   */
  const worlds = [
    ...filesystems.map(({ filesystem, make }) => ({
      filesystem,
      setUp: (files: Record<string, string>) => ({
        runtime: themesIn(make, files),
        cleanUp: () => {},
      }),
    })),
    {
      filesystem: "the real filesystem",
      setUp: (files: Record<string, string>) => {
        const runtime = new TempRootRuntime({
          AGENT_STATUSBAR_THEMES_DIR: "td",
          XDG_CONFIG_HOME: "xdg",
        });
        for (const [file, accent] of Object.entries(files)) {
          runtime.put(file, `accent = "${accent}"\n`);
        }
        return { runtime: runtime as PlatformRuntime, cleanUp: () => runtime.remove() };
      },
    },
  ];

  test.each(filesystems)(
    "on $filesystem, an exact name in a later directory wins over an alias in an earlier one",
    ({ make }) => {
      const runtime = themesIn(make, {
        "/td/my_theme.toml": "#0000aa",
        "/xdg/agent-statusbar/themes/my-theme.toml": "#0000bb",
      });

      expect(selected("my-theme", runtime)).toBe("/xdg/agent-statusbar/themes/my-theme.toml");
      expect(resolveTheme("my-theme", runtime).palette.accent).toEqual(parseColor("#0000bb"));
      expect(selected("my_theme", runtime)).toBe("/td/my_theme.toml");
      // Neither directory holds this spelling exactly, so the alias pass takes the earlier one.
      expect(selected("My-Theme", runtime)).toBe("/td/my_theme.toml");
    },
  );

  test.each(filesystems)(
    "on $filesystem, a mixed-case stem is offered, and selected by its own spelling and by an alias",
    ({ make }) => {
      const runtime = themesIn(make, { "/td/MyTheme.toml": "#0000aa" });

      expect(themeFileNames(runtime)).toEqual(["MyTheme"]);
      for (const name of ["MyTheme", "MyTheme.toml", "mytheme", "my_theme", "MY-THEME"]) {
        expect(selected(name, runtime)).toBe("/td/MyTheme.toml");
      }
      const found = lookupTheme("mytheme", runtime);
      expect(found.kind === "file" && found.resolution.palette.name).toBe("MyTheme");
    },
  );

  test.each(filesystems)(
    "on $filesystem, a blank stem is neither offered nor selected, and a name that folds to blank selects the stem that is a name",
    ({ make }) => {
      const runtime = themesIn(make, {
        "/td/.toml": "#0000aa",
        "/td/ .toml": "#0000ac",
        "/td/_.toml": "#0000bb",
      });

      expect(themeFileNames(runtime)).toEqual(["_"]);
      expect(lookupTheme(".toml", runtime)).toEqual({ kind: "not-found" });
      expect(lookupTheme(" ", runtime)).toEqual({ kind: "not-found" });
      // `-` and `__` fold to the same empty name as ` ` and `_`; only `_` is a name.
      for (const name of ["_", "-", "__"]) {
        expect(selected(name, runtime)).toBe("/td/_.toml");
      }
    },
  );

  test.each(filesystems)(
    "on $filesystem, a name padded inside its .toml suffix selects nothing, not its trimmed spelling",
    ({ make }) => {
      const runtime = themesIn(make, { "/td/b.toml": "#0000aa" });

      expect(themeFileNames(runtime)).toEqual(["b"]);
      expect(selected("b.toml", runtime)).toBe("/td/b.toml");
      expect(lookupTheme("b .toml", runtime)).toEqual({ kind: "not-found" });
    },
  );

  // `café` with its `é` precomposed (NFC) and decomposed (NFD), as macOS tools often store it.
  const cafeNfc = "caf\u00e9";
  const cafeNfd = "cafe\u0301";

  test.each(worlds)(
    "on $filesystem, a file named in NFD is the exact match for its NFC name, and wins over an alias listed before it",
    ({ setUp }) => {
      // `ca_fé` sorts before `café` and normalizes to the same alias, so only the exact pass
      // chooses the NFD file, in the same directory and from a later one.
      const { runtime, cleanUp } = setUp({
        "/td/ca_f\u00e9.toml": "#0000aa",
        [`/td/${cafeNfd}.toml`]: "#0000ab",
        "/td/na_\u00efve.toml": "#0000ac",
        "/xdg/agent-statusbar/themes/nai\u0308ve.toml": "#0000ad",
      });
      try {
        expect(path.basename(selected(cafeNfc, runtime) ?? "")).toBe(`${cafeNfd}.toml`);
        expect(path.basename(selected("na\u00efve", runtime) ?? "")).toBe("nai\u0308ve.toml");
        expect(path.basename(selected("Ca-F\u00e9", runtime) ?? "")).toBe("ca_f\u00e9.toml");
      } finally {
        cleanUp();
      }
    },
  );

  test.each(worlds)(
    "on $filesystem, no spelling selects a file whose stem names auto or a built-in theme",
    ({ setUp }) => {
      const { runtime, cleanUp } = setUp({
        "/td/Nord.toml": "#ff0000",
        "/td/auto.toml": "#ff0001",
      });
      try {
        // A bare `.toml` value is a theme name whose suffix lookup drops, so these name the
        // built-in Nord and `auto`, not the files.
        const nord = lookupTheme("nord.toml", runtime);
        expect(nord).toEqual(lookupTheme("nord", runtime));
        expect(nord.kind).toBe("builtin");
        expect(resolveTheme("nord.toml", runtime)).toEqual(resolveTheme("nord", runtime));
        expect(lookupTheme("auto.toml", runtime)).toEqual({ kind: "auto" });
        expect(resolveTheme("auto.toml", runtime)).toEqual(resolveTheme("auto", runtime));
        // Built-in names do not alias `-` and `_`, and the hidden files are out of reach, so
        // these name nothing and render `auto`.
        for (const name of ["n_ord", "NORD-", "a_uto"]) {
          expect([name, lookupTheme(name, runtime)]).toEqual([name, { kind: "not-found" }]);
          expect([name, resolveTheme(name, runtime)]).toEqual([
            name,
            resolveTheme("auto", runtime),
          ]);
        }
        expect(themeFileNames(runtime)).toEqual([]);
      } finally {
        cleanUp();
      }
    },
  );

  /**
   * The worlds above, able to hold a directory and a link as well as a file, and to name a selected
   * path from the root, `/td/...` and `/xdg/...`, in the mocks and under the temporary root.
   */
  const entryWorlds = [
    ...filesystems.map(({ filesystem, make }) => ({
      filesystem,
      setUp: () => {
        const runtime = themesIn(make, {});
        return {
          runtime,
          file: (at: string, accent: string) => runtime.writeFileSync(at, `accent = "${accent}"\n`),
          directory: (at: string) => runtime.mkdirSync(at, { recursive: true }),
          link: (target: string, at: string) => runtime.symlinkSync(target, at),
          fromRoot: (at: string) => at,
          toRoot: (at: string) => at,
          cleanUp: () => {},
        };
      },
    })),
    {
      filesystem: "the real filesystem",
      setUp: () => {
        const runtime = new TempRootRuntime({
          AGENT_STATUSBAR_THEMES_DIR: "td",
          XDG_CONFIG_HOME: "xdg",
        });
        const under = (at: string) => path.join(runtime.root, at);
        return {
          runtime: runtime as PlatformRuntime,
          file: (at: string, accent: string) => runtime.put(at, `accent = "${accent}"\n`),
          directory: (at: string) => fs.mkdirSync(under(at), { recursive: true }),
          link: (target: string, at: string) => {
            fs.mkdirSync(path.dirname(under(at)), { recursive: true });
            fs.symlinkSync(under(target), under(at));
          },
          fromRoot: (at: string) => `/${path.relative(runtime.root, at)}`,
          toRoot: under,
          cleanUp: () => runtime.remove(),
        };
      },
    },
  ];

  test.each(entryWorlds)(
    "on $filesystem, a backslash is a file-name character, offered and selected as one",
    ({ setUp }) => {
      const { runtime, file, fromRoot, cleanUp } = setUp();
      try {
        file("/td/back\\slash.toml", "#0000e5");
        expect(themeFileNames(runtime)).toEqual(["back\\slash"]);
        expect(fromRoot(selected("back\\slash", runtime) ?? "")).toBe("/td/back\\slash.toml");
      } finally {
        cleanUp();
      }
    },
  );
});

function withRealThemes(
  body: (themesDir: string, write: (name: string, accent: string) => void) => void,
): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-statusbar-theme-staleness-"));
  const previous = process.env.AGENT_STATUSBAR_THEMES_DIR;
  const previousColorterm = process.env.COLORTERM;
  try {
    delete process.env.COLORTERM;
    body(root, (name, accent) => {
      const dir = path.dirname(path.join(root, `${name}.toml`));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(root, `${name}.toml`), `accent = "${accent}"\n`);
    });
  } finally {
    if (previous === undefined) {
      delete process.env.AGENT_STATUSBAR_THEMES_DIR;
    } else {
      process.env.AGENT_STATUSBAR_THEMES_DIR = previous;
    }
    if (previousColorterm === undefined) {
      delete process.env.COLORTERM;
    } else {
      process.env.COLORTERM = previousColorterm;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * What the theme cache must never do, proved against the runtime every render actually shares.
 *
 * `getDefaultPlatformRuntime()` is a process-wide singleton over a mutable environment and a
 * mutable disk, so a cache keyed on it (or on anything else that outlives one resolution) is a
 * cache that answers the second render with the first render's world. Three things can move
 * between two resolutions in one process, and each one gets a test here. The CLI hides all three
 * behind one-process-per-render; the Library rendering API and any long-lived host do not.
 *
 * Deliberately the real default runtime, real directories, and real files: a `MockPlatformRuntime`
 * per test is exactly the isolation that made this class of bug invisible.
 */
describe("theme cache staleness", () => {
  test("AGENT_STATUSBAR_THEMES_DIR moving between resolutions changes the answer", () => {
    withRealThemes((root) => {
      const dirA = path.join(root, "a");
      const dirB = path.join(root, "b");
      // Each directory's copy carries its own accent, which is how the answer names its source.
      for (const [dir, accent] of [
        [dirA, "#0000aa"],
        [dirB, "#0000bb"],
      ] as const) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "shifting.toml"), `accent = "${accent}"\n`);
      }

      process.env.AGENT_STATUSBAR_THEMES_DIR = dirA;
      expect(resolveTheme("shifting").palette.accent).toEqual(parseColor("#0000aa"));

      process.env.AGENT_STATUSBAR_THEMES_DIR = dirB;
      expect(resolveTheme("shifting").palette.accent).toEqual(parseColor("#0000bb"));
    });
  });

  test("a theme created after a miss is found on the next resolution", () => {
    withRealThemes((root, write) => {
      process.env.AGENT_STATUSBAR_THEMES_DIR = root;

      // A miss renders `auto`, which with COLORTERM cleared is Classic.
      expect(resolveTheme("appearing").palette.name).toBe("Classic");

      write("appearing", "#0000cc");

      expect(resolveTheme("appearing").palette.accent).toEqual(parseColor("#0000cc"));
    });
  });

  test("a theme edited in place is re-read on the next resolution", () => {
    withRealThemes((root, write) => {
      process.env.AGENT_STATUSBAR_THEMES_DIR = root;
      write("edited", "#0000dd");

      expect(resolveTheme("edited").palette.accent).toEqual(parseColor("#0000dd"));

      write("edited", "#0000ee");

      expect(resolveTheme("edited").palette.accent).toEqual(parseColor("#0000ee"));
    });
  });
});
