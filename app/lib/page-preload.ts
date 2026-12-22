// A short browser cache of streamer page loads, so a tab or a topic opens at once (docs/performance.md).
//
// The page loader reads D1 several times, and every response is `no-store`: the browser cannot keep a prefetch, so
// `<Link prefetch>` does not help. This cache keeps the data of each address in memory for a short time instead.
// - A hover, focus or press on a tab or a topic preloads its address.
// - A navigation to an address that is in the cache shows that data at once. Data older than FRESH_MS is shown and
//   then loaded again in the background, so the screen is never older than one round trip.
// - The address on screen is never served from the cache: a revalidation after an action always reads the server.
// - Every write through the API client forgets the whole cache (app/components/api.ts), as does a change of viewer.
// - A failed preload is dropped, never shown: the navigation then loads the address itself.

/** Cached data this new is shown without a refresh. */
export const FRESH_MS = 5_000;
/** Cached data up to this age is shown at once, then refreshed. Older data waits for the server. */
export const KEEP_MS = 60_000;
/** The most addresses kept. */
export const MAX_KEPT = 30;
/** The most preloads in flight at one time. */
export const MAX_PRELOADS = 4;
/** The query parameter that marks the load of a preload, which the router runs as a fetcher. */
export const PRELOAD_PARAM = "preload";

// The parameters that do not change the data: the page's shouldRevalidate also ignores them.
const IGNORED_PARAMS: readonly string[] = ["discussion", "dialog", PRELOAD_PARAM];

/** The parts of the page data that carry server time. A cached copy moves them forward by its age. */
export interface TimedPageData {
  serverNow: number;
  board: { serverNow: number };
  viewer: { id: string } | null;
}

interface Kept {
  /** When the data arrived; null while it loads. */
  at: number | null;
  promise: Promise<TimedPageData>;
}

const kept = new Map<string, Kept>();
// When each page data object arrived: the page refreshes data that is older than FRESH_MS.
const arrivals = new WeakMap<object, number>();
// The cache generation in which each page data object was loaded. Data from before a `forgetPreloads` is never kept.
const generations = new WeakMap<object, number>();
let shown: string | null = null;
let shownViewer: string | null | undefined;
// A load that started before `forgetPreloads` does not enter the cache when it ends.
let generation: number = 0;

/** The cache key of an address: path and the sorted query, without the parameters that do not change the data. */
export function pageKey(href: string, base: string = "http://localhost"): string {
  const url = new URL(href, base);
  for (const name of IGNORED_PARAMS) url.searchParams.delete(name);
  url.searchParams.sort();
  const search: string = url.searchParams.toString();
  return search ? `${url.pathname}?${search}` : url.pathname;
}

/** The address with the preload mark. */
export function preloadHref(href: string, base: string = "http://localhost"): string {
  const url = new URL(href, base);
  url.searchParams.set(PRELOAD_PARAM, "1");
  return `${url.pathname}${url.search}`;
}

function isPreload(href: string): boolean {
  return new URL(href, "http://localhost").searchParams.get(PRELOAD_PARAM) === "1";
}

/** Forget each kept load, for example after a write. A load in flight still answers its navigation. */
export function forgetPreloads(): void {
  kept.clear();
  generation += 1;
}

function prune(now: number): void {
  for (const [key, entry] of kept) if (entry.at !== null && now - entry.at >= KEEP_MS) kept.delete(key);
  while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value as string);
}

function load<T extends TimedPageData>(key: string, run: () => Promise<T>, now: () => number): Promise<T> {
  const started: number = generation;
  const promise: Promise<T> = run();
  const entry: Kept = { at: null, promise };
  kept.delete(key);
  kept.set(key, entry);
  promise.then(
    (data: T): void => {
      const at: number = now();
      arrivals.set(data, at);
      generations.set(data, started);
      if (kept.get(key) !== entry) return;
      if (started === generation) entry.at = at;
      else kept.delete(key);
    },
    (): void => {
      if (kept.get(key) === entry) kept.delete(key);
    },
  );
  prune(now());
  return promise;
}

// A copy of cached data whose server times moved forward by its age, as the anonymous cache of the server does.
function aged<T extends TimedPageData>(data: T, at: number, now: number): T {
  const age: number = Math.max(0, now - at);
  const copy: T = {
    ...data,
    serverNow: data.serverNow + age,
    board: { ...data.board, serverNow: data.board.serverNow + age },
  };
  arrivals.set(copy, at);
  generations.set(copy, generations.get(data) ?? generation);
  return copy;
}

/**
 * The client loader of the streamer page. A preload loads and keeps its address and gives the fetcher null, so a
 * failed preload never reaches an error boundary. A navigation takes kept data when there is some.
 */
export async function cachedPageLoad<T extends TimedPageData>(
  href: string,
  serverLoad: () => Promise<T>,
  now: () => number = Date.now,
): Promise<T | null> {
  const key: string = pageKey(href);
  const entry: Kept | undefined = kept.get(key);
  if (isPreload(href)) {
    // A load of this address is in flight. The router aborts a fetcher when it revalidates, and React's strict
    // mode mounts each fetcher twice: when that load fails, this preload loads the address itself.
    if (entry?.at === null) await entry.promise.catch((): null => null);
    if (wantsPreload(href, now())) await load(key, serverLoad, now).catch((): null => null);
    return null;
  }
  const usable: boolean = entry !== undefined && (entry.at === null || now() - entry.at < KEEP_MS);
  // The address on screen is a revalidation, which must read the server.
  if (entry && usable && key !== shown) {
    try {
      const data = (await entry.promise) as T;
      const viewer: string | null = data.viewer?.id ?? null;
      if (shownViewer === undefined || viewer === shownViewer) return aged(data, arrivals.get(data) ?? now(), now());
    } catch {
      // The kept load failed: load again below, and give this navigation the error of its own load.
    }
  }
  return load(key, serverLoad, now);
}

/**
 * The page shows `data` at `href`. Keeps it for a later visit, and tells whether it is older than FRESH_MS and needs
 * a refresh. A new viewer forgets the cache. Data loaded before the last write is shown but not kept again: a change
 * of the discussion or dialog parameter keeps the same data object on screen after the write forgot it.
 */
export function pageShown(href: string, data: TimedPageData, now: number = Date.now()): boolean {
  const key: string = pageKey(href);
  const viewer: string | null = data.viewer?.id ?? null;
  if (shownViewer !== undefined && shownViewer !== viewer) {
    forgetPreloads();
    // This data is the new viewer's own, so it is current.
    generations.set(data, generation);
  }
  shownViewer = viewer;
  shown = key;
  let at: number | undefined = arrivals.get(data);
  if (at === undefined) {
    // Data of the server render, or of a load that did not pass the cache.
    at = now;
    arrivals.set(data, at);
  }
  if (!generations.has(data)) generations.set(data, generation);
  const current: Kept | undefined = kept.get(key);
  const keepable: boolean = generations.get(data) === generation;
  if (keepable && (!current || (current.at !== null && current.at < at))) {
    kept.delete(key);
    kept.set(key, { at, promise: Promise.resolve(data) });
    prune(now);
  }
  return now - at > FRESH_MS;
}

/** The page left the screen: no address is the shown one. */
export function pageHidden(href: string): void {
  if (shown === pageKey(href)) shown = null;
}

/** Whether a preload of `href` would load anything: not shown, not kept fresh, not in flight. */
export function wantsPreload(href: string, now: number = Date.now()): boolean {
  const key: string = pageKey(href);
  if (key === shown) return false;
  const entry: Kept | undefined = kept.get(key);
  return !entry || (entry.at !== null && now - entry.at >= FRESH_MS);
}

/** For tests: forget the cache and the shown page. */
export function resetPagePreloads(): void {
  forgetPreloads();
  shown = null;
  shownViewer = undefined;
}
