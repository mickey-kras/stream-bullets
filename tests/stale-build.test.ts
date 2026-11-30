import { describe, expect, it, vi } from "vitest";
import { isStaleChunkError, reloadForNewBuild } from "../app/lib/stale-build";

function memory(): Pick<Storage, "getItem" | "setItem"> {
  const values = new Map<string, string>();
  return {
    getItem: (key: string): string | null => values.get(key) ?? null,
    setItem: (key: string, value: string): void => void values.set(key, value),
  };
}

describe("a tab from before a deploy", (): void => {
  it("knows the failed-import messages of each browser, and nothing else", (): void => {
    for (const message of [
      "Failed to fetch dynamically imported module: https://streambullets.com/assets/scene-abc.js",
      "error loading dynamically imported module: https://streambullets.com/assets/scene-abc.js",
      "Importing a module script failed.",
    ])
      expect(isStaleChunkError(new TypeError(message)), message).toBe(true);
    expect(isStaleChunkError(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(isStaleChunkError("Importing a module script failed.")).toBe(false);
  });

  it("reloads once a minute at most", (): void => {
    const storage = memory();
    const reload = vi.fn<() => void>();
    expect(reloadForNewBuild({ storage, now: 1_000_000, reload })).toBe(true);
    expect(reloadForNewBuild({ storage, now: 1_059_999, reload })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadForNewBuild({ storage, now: 1_060_000, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("does not reload without storage for the guard", (): void => {
    const reload = vi.fn<() => void>();
    const storage = {
      getItem: (): string | null => null,
      setItem: (): void => {
        throw new Error("blocked");
      },
    };
    expect(reloadForNewBuild({ storage, now: 1, reload })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});
