/**
 * After a deploy, a tab that stayed open still runs the old build. When it asks for a code file of that build, the
 * file is gone, and the page would show the error page. A reload loads the new build. The guard allows one reload a
 * minute for each tab, so a file that is missing for another reason cannot reload the page in a loop.
 */

const RELOADED_AT = "sb.staleBuildReloadAt";
const GUARD_MS = 60_000;

// The messages of a failed `import()`: Chromium, Firefox, Safari.
const STALE_CHUNK =
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i;

/** The error is a code file of the build that the browser could not load. */
export function isStaleChunkError(error: unknown): boolean {
  return error instanceof Error && STALE_CHUNK.test(error.message);
}

interface ReloadDeps {
  // A browser that blocks storage throws when the page reads `sessionStorage`, so the storage comes from a function.
  storage: () => Pick<Storage, "getItem" | "setItem">;
  now: number;
  reload: () => void;
}

/** The page itself: the tab's session storage, the clock, and a reload. */
function pageDeps(): ReloadDeps {
  return {
    storage: () => globalThis.sessionStorage,
    now: Date.now(),
    reload: (): void => globalThis.location.reload(),
  };
}

/** Reloads the page unless this tab reloaded for this reason in the last minute. Returns whether it reloads. */
export function reloadForNewBuild(deps: ReloadDeps = pageDeps()): boolean {
  const { storage: open, now, reload } = deps;
  try {
    const storage = open();
    const last = Number(storage.getItem(RELOADED_AT));
    if (Number.isFinite(last) && now - last >= 0 && now - last < GUARD_MS) return false;
    storage.setItem(RELOADED_AT, String(now));
  } catch {
    // Without storage there is no guard: the error page stays.
    return false;
  }
  reload();
  return true;
}
