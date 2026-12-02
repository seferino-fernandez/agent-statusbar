import { describe, expect, test } from "bun:test";
import { MockPlatformRuntime } from "../../src/platform/mockPlatformRuntime";
import { INPUT, START_MS, fencedDefinition, toyDefinition } from "../helpers/readings";
import { KNOWN_READING_NAMES, READINGS, readingStoreRoot } from "../../src/readings/registry";
import { createReadingStore } from "../../src/readings/store";

describe("ReadingStore root resolution", () => {
  test("AGENT_STATUSBAR_CACHE_DIR is honoured verbatim", () => {
    const runtime = new MockPlatformRuntime({
      env: { AGENT_STATUSBAR_CACHE_DIR: "/custom/cache", XDG_CACHE_HOME: "/xdg" },
    });
    expect(readingStoreRoot(runtime)).toBe("/custom/cache");
    expect(createReadingStore(runtime, new Date(START_MS)).root).toBe("/custom/cache");
  });

  test("XDG_CACHE_HOME gets the agent-statusbar component", () => {
    const runtime = new MockPlatformRuntime({ env: { XDG_CACHE_HOME: "/xdg" } });
    expect(readingStoreRoot(runtime)).toBe("/xdg/agent-statusbar");
  });

  test("a relative, empty or whitespace-only XDG_CACHE_HOME is ignored, as the XDG spec requires", () => {
    for (const value of ["rel", "", "   "]) {
      const runtime = new MockPlatformRuntime({ env: { XDG_CACHE_HOME: value } });
      expect({ value, root: readingStoreRoot(runtime) }).toEqual({
        value,
        root: "/mock/home/.cache/agent-statusbar",
      });
    }
  });

  test("an XDG_CACHE_HOME equal to the home directory is absolute, so it is honoured", () => {
    const runtime = new MockPlatformRuntime({ env: { XDG_CACHE_HOME: "/mock/home" } });
    expect(readingStoreRoot(runtime)).toBe("/mock/home/agent-statusbar");
  });

  test("the account home is the last resort", () => {
    expect(readingStoreRoot(new MockPlatformRuntime())).toBe("/mock/home/.cache/agent-statusbar");
  });

  test("a home directory that cannot be resolved makes an inert store", () => {
    class UnresolvableHomeRuntime extends MockPlatformRuntime {
      override homedir(): string {
        throw new Error("ENOENT: no passwd entry for this uid");
      }
    }
    const runtime = new UnresolvableHomeRuntime();

    expect(readingStoreRoot(runtime)).toBeNull();
  });

  test("no home and no override makes an inert store", () => {
    class HomelessRuntime extends MockPlatformRuntime {
      override homedir(): string {
        return "";
      }
    }
    const runtime = new HomelessRuntime({ argv: ["bun", "/app/src/main.ts", "statusline"] });
    const store = createReadingStore(runtime, new Date(START_MS));
    const cursor = store.open(toyDefinition());
    const fenced = store.open(fencedDefinition(() => ({ label: "a", count: 1 })));

    expect(readingStoreRoot(runtime)).toBeNull();
    expect(store.root).toBeNull();
    expect(store.entryPath(toyDefinition(), INPUT)).toBeNull();
    cursor.publish(INPUT, { label: "a", count: 1 });
    expect(cursor.read(INPUT)).toEqual({ state: "miss" });
    expect(fenced.current(INPUT)).toBeNull();
    expect(runtime.getBackgroundSpawns()).toHaveLength(0);
    expect(store.inspect()).toEqual({
      root: null,
      overridden: false,
      readings: [],
      orphans: [],
      symlinks: [],
    });
  });

  test("an inert store still refuses a handoff", async () => {
    class HomelessRuntime extends MockPlatformRuntime {
      override homedir(): string {
        return "";
      }
    }
    const store = createReadingStore(new HomelessRuntime(), new Date(START_MS));
    const definition = fencedDefinition(() => ({ label: "a", count: 1 }));
    expect(await store.runHandoff(definition, { input: INPUT, generation: "1", owner: "x" })).toBe(
      false,
    );
  });
});

describe("ReadingStore declarations", () => {
  test("every declared name is one path component, declared once, and known to doctor", () => {
    const names = Object.values(READINGS).map(({ name }) => name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(name).toMatch(/^[a-z][a-z-]*$/);
    }
    expect([...KNOWN_READING_NAMES].sort()).toEqual([...names].sort());
  });
});
