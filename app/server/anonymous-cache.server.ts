// A short cache of loader data for visitors who are not signed in (production only).
//
// A popular page can get thousands of signed-out visitors at the same moment, and each load reads D1 several times.
// Their data does not depend on who they are, only on the address and the language. Each Worker isolate keeps that
// data for ANONYMOUS_CACHE_MS, and visitors who arrive while one load runs share it. A signed-in viewer always gets a
// fresh load, and live updates still come from the live room. The HTML is not cached: it carries a CSP nonce and
// cookie-dependent parts.

export const ANONYMOUS_CACHE_MS = 5_000;
const MAX_ENTRIES = 200;

const entries = new Map<string, { at: number; value: Promise<unknown> }>();

/** Gives the cached data of `key`, or loads it with `load` and keeps it. A failed load is not kept. */
export function cachedForAnonymous<T>(key: string, now: number, load: () => Promise<T>): Promise<T> {
  const hit = entries.get(key);
  if (hit && now - hit.at < ANONYMOUS_CACHE_MS) return hit.value as Promise<T>;
  if (entries.size >= MAX_ENTRIES) {
    for (const [stored, entry] of entries) if (now - entry.at >= ANONYMOUS_CACHE_MS) entries.delete(stored);
    // All entries are fresh: drop the oldest.
    if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value as string);
  }
  const value: Promise<T> = load();
  entries.set(key, { at: now, value });
  value.catch((): void => {
    if (entries.get(key)?.value === value) entries.delete(key);
  });
  return value;
}

/** For tests: forget each kept load. */
export function resetAnonymousCache(): void {
  entries.clear();
}
