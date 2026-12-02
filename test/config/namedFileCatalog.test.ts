import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { NamedFileCatalog, NamedFileEntry } from "../../src/config/namedFileCatalog";
import type { PlatformRuntime } from "../../src/platform/platformRuntime";
import { BUILTIN_PRESETS, presetCatalog } from "../../src/presets";
import { BUILTIN_THEMES, themeCatalog } from "../../src/themes";
import { CaseInsensitiveRuntime, TempRootRuntime } from "../helpers/runtime";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";

/**
 * Each kind's catalog over directory worlds in the style of `test/themes/themeLookup.test.ts`:
 * two mock filesystems, one that minds case and one that ignores it, and the real one under a
 * temporary root. Every world holds the same entries, written from the root as `/td/...` (the
 * kind's own directory variable) and `/xdg/agent-statusbar/<kind>/...`.
 */
const cafeNfc = "caf\u00e9";
const cafeNfd = "cafe\u0301";

/** Files, then directories, each from the root with `<dir>` standing for the XDG directory. */
const FILES = [
  // Stems that fold to a theme's special or built-in name, or to a built-in preset.
  "/td/Nord.toml",
  "/td/auto.toml",
  "<dir>/Auto.toml",
  "/td/Default.toml",
  // An ordinary name for both kinds, although it drops to `nord` without its `_`.
  "/td/n_ord.toml",
  // NFC and NFD spellings of one name, in different directories.
  `/td/${cafeNfc}.toml`,
  `<dir>/${cafeNfd}.toml`,
  // `-`, `_` and case variants of one alias, in different directories.
  "/td/my_theme.toml",
  "<dir>/My-Theme.toml",
  // A directory named `x.toml` first, the file in a later directory.
  "<dir>/x.toml",
  // A later-directory duplicate.
  "/td/dup.toml",
  "<dir>/dup.toml",
];
const DIRECTORIES = ["/td/x.toml"];

/** One kind's catalog, the names its worlds offer with each one's entry, and the entries hidden. */
interface CatalogKind {
  kind: string;
  variable: string;
  dir: string;
  catalog: (runtime: PlatformRuntime) => NamedFileCatalog<unknown>;
  inProcess: Array<string>;
  offered: Readonly<Record<string, string>>;
  hidden: Array<string>;
  suffixes: Array<string>;
}

const kinds: Array<CatalogKind> = [
  {
    kind: "theme",
    variable: "AGENT_STATUSBAR_THEMES_DIR",
    dir: "/xdg/agent-statusbar/themes",
    catalog: themeCatalog,
    inProcess: ["auto", ...Object.keys(BUILTIN_THEMES)],
    // Hidden: the trimmed lower-case stem is `auto` or a built-in key.
    offered: {
      Default: "/td/Default.toml",
      n_ord: "/td/n_ord.toml",
      [cafeNfc]: `/td/${cafeNfc}.toml`,
      [cafeNfd]: `<dir>/${cafeNfd}.toml`,
      my_theme: "/td/my_theme.toml",
      "My-Theme": "<dir>/My-Theme.toml",
      x: "<dir>/x.toml",
      dup: "/td/dup.toml",
    },
    hidden: ["/td/Nord.toml", "/td/auto.toml", "<dir>/Auto.toml"],
    // A bare theme value may carry a `.toml` suffix; for a preset that is a direct path.
    suffixes: ["", ".toml", ".TOML"],
  },
  {
    kind: "preset",
    variable: "AGENT_STATUSBAR_PRESETS_DIR",
    dir: "/xdg/agent-statusbar/presets",
    catalog: presetCatalog,
    inProcess: Object.keys(BUILTIN_PRESETS),
    // Hidden: the stem folds to a built-in key by `normalizeName`.
    offered: {
      Nord: "/td/Nord.toml",
      auto: "/td/auto.toml",
      Auto: "<dir>/Auto.toml",
      n_ord: "/td/n_ord.toml",
      [cafeNfc]: `/td/${cafeNfc}.toml`,
      [cafeNfd]: `<dir>/${cafeNfd}.toml`,
      my_theme: "/td/my_theme.toml",
      "My-Theme": "<dir>/My-Theme.toml",
      x: "<dir>/x.toml",
      dup: "/td/dup.toml",
    },
    hidden: ["/td/Default.toml"],
    suffixes: [""],
  },
];

const filesystems = [
  { filesystem: "a case-sensitive filesystem", make: () => new MockPlatformRuntime() },
  { filesystem: "a case-insensitive filesystem", make: () => new CaseInsensitiveRuntime() },
];

/** A world for one kind: its runtime, how to name a resolved path from the root, and cleanup. */
function worldsFor(variable: string) {
  return [
    ...filesystems.map(({ filesystem, make }) => ({
      filesystem,
      setUp: (files: Array<string>, directories: Array<string>) => {
        const runtime = make();
        runtime.setEnv(variable, "/td");
        runtime.setEnv("XDG_CONFIG_HOME", "/xdg");
        for (const at of directories) {
          runtime.mkdirSync(at, { recursive: true });
        }
        for (const at of files) {
          runtime.writeFileSync(at, 'accent = "#000001"\n');
        }
        return {
          runtime,
          fromRoot: (at: string) => at,
          cleanUp: () => {},
        };
      },
    })),
    {
      filesystem: "the real filesystem",
      setUp: (files: Array<string>, directories: Array<string>) => {
        const runtime = new TempRootRuntime({ [variable]: "td", XDG_CONFIG_HOME: "xdg" });
        for (const at of directories) {
          fs.mkdirSync(path.join(runtime.root, at), { recursive: true });
        }
        for (const at of files) {
          runtime.put(at, 'accent = "#000001"\n');
        }
        return {
          runtime: runtime as PlatformRuntime,
          fromRoot: (at: string) => `/${path.relative(runtime.root, at)}`,
          cleanUp: () => runtime.remove(),
        };
      },
    },
  ];
}

/** The bare names tried against each stored stem: case, `-`/`_`, Unicode form and suffix variants. */
function spellings(stem: string, suffixes: ReadonlyArray<string>): Array<string> {
  const forms = new Set<string>();
  for (const base of [stem, stem.normalize("NFC"), stem.normalize("NFD")]) {
    for (const cased of [base, base.toLowerCase(), base.toUpperCase()]) {
      for (const aliased of [
        cased,
        cased.replaceAll("_", "-"),
        cased.replaceAll("-", "_"),
        cased.replaceAll(/[-_]/g, ""),
        `${cased.slice(0, 1)}_${cased.slice(1)}`,
        `${cased}-`,
        ` ${cased} `,
      ]) {
        for (const suffix of suffixes) {
          forms.add(`${aliased}${suffix}`);
        }
      }
    }
  }
  return [...forms];
}

/** A resolved entry as the test compares it: an on-disk path from the root, or its kind and name. */
function described(entry: NamedFileEntry<unknown>, fromRoot: (at: string) => string): string {
  if (entry.kind === "file" || entry.kind === "path") {
    return `${entry.kind}:${fromRoot(entry.path)}`;
  }
  if (entry.kind === "not-found") {
    return "not-found";
  }
  return `${entry.kind}:${entry.name}`;
}

describe.each(kinds)(
  "the $kind catalog",
  ({ variable, dir, catalog, inProcess, offered, hidden, suffixes }) => {
    const at = (entry: string) => entry.replace("<dir>", dir);
    const files = FILES.map(at);

    test.each(worldsFor(variable))(
      "on $filesystem, every offered name resolves to the entry it was offered for",
      ({ setUp }) => {
        const { runtime, fromRoot, cleanUp } = setUp(files, DIRECTORIES);
        try {
          const names = catalog(runtime).names();
          expect(names.slice(0, inProcess.length)).toEqual(inProcess);
          const custom = names.slice(inProcess.length);
          expect(custom.toSorted()).toEqual(Object.keys(offered).toSorted());

          for (const name of inProcess) {
            const kind = name === "auto" && inProcess[0] === "auto" ? "special" : "builtin";
            expect([name, described(catalog(runtime).resolve(name), fromRoot)]).toEqual([
              name,
              `${kind}:${name}`,
            ]);
          }
          for (const name of custom) {
            expect([name, described(catalog(runtime).resolve(name), fromRoot)]).toEqual([
              name,
              `file:${at(offered[name]!)}`,
            ]);
          }
        } finally {
          cleanUp();
        }
      },
    );

    test.each(worldsFor(variable))(
      "on $filesystem, no bare name reaches a hidden file",
      ({ setUp }) => {
        const { runtime, fromRoot, cleanUp } = setUp(files, DIRECTORIES);
        try {
          const unreachable = new Set(hidden.map((entry) => `file:${at(entry)}`));
          const stems = FILES.map((entry) => path.basename(entry, ".toml"));
          const tried = [...new Set(stems.flatMap((stem) => spellings(stem, suffixes)))];
          const reached = tried
            .values()
            .map((name) => [name, described(catalog(runtime).resolve(name), fromRoot)])
            .filter(([, found]) => unreachable.has(found!))
            .toArray();
          expect(reached).toEqual([]);
        } finally {
          cleanUp();
        }
      },
    );
  },
);
