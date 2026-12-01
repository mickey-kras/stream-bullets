// A short cache of loader data for visitors who are not signed in (production only).
//
// A popular page can get thousands of signed-out visitors at the same moment, and each load reads D1 several times.
// Their data does not depend on who they are, only on the address and the language. Each Worker isolate keeps that
// data for ANONYMOUS_CACHE_MS. A signed-in viewer always gets a fresh load, and live updates still come from the live
// room. The HTML is not cached: it carries a CSP nonce and cookie-dependent parts.
//
// Only finished data is kept, never a load that still runs: its D1 reads belong to the request that started it, and
// Workers cancels them when that request ends (https://developers.cloudflare.com/workers/configuration/compatibility-flags/#handle-cross-request-promise-resolution-correctly).
// Visitors who arrive while the first load runs load the page themselves.

export const ANONYMOUS_CACHE_MS = 5_000;
const MAX_ENTRIES = 200;

const entries = new Map<string, { at: number; value: unknown }>();

/** Gives the cached data of `key`, or loads it with `load` and keeps it. A failed load is not kept. */
export async function cachedForAnonymous<T>(key: string, now: number, load: () => Promise<T>): Promise<T> {
  const hit = entries.get(key);
  if (hit && now - hit.at < ANONYMOUS_CACHE_MS) return hit.value as T;
  const value: T = await load();
  if (entries.size >= MAX_ENTRIES) {
    for (const [stored, entry] of entries) if (now - entry.at >= ANONYMOUS_CACHE_MS) entries.delete(stored);
    // All entries are fresh: drop the oldest.
    if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value as string);
  }
  entries.set(key, { at: now, value });
  return value;
}

/** For tests: forget each kept load. */
export function resetAnonymousCache(): void {
  entries.clear();
}
