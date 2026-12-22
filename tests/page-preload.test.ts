import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { postJson, requestJson } from "../app/components/api";
import {
  cachedPageLoad,
  FRESH_MS,
  KEEP_MS,
  pageHidden,
  pageKey,
  pageShown,
  preloadHref,
  resetPagePreloads,
  wantsPreload,
  type TimedPageData,
} from "../app/lib/page-preload";

// The browser cache of streamer page loads (docs/performance.md): fast tabs must never show the wrong data.
describe("streamer page preloads", (): void => {
  let clock: number = 1_000_000;
  const now = (): number => clock;

  function page(serverNow: number, viewer: string | null = null): TimedPageData {
    return { serverNow, board: { serverNow }, viewer: viewer ? { id: viewer } : null };
  }

  function server(data: TimedPageData): ReturnType<typeof vi.fn<() => Promise<TimedPageData>>> {
    return vi.fn((): Promise<TimedPageData> => Promise.resolve(data));
  }

  beforeEach((): void => {
    clock = 1_000_000;
    resetPagePreloads();
  });

  afterEach((): void => {
    vi.unstubAllGlobals();
  });

  it("keys an address by its data: order and the discussion, dialog and preload marks do not count", (): void => {
    expect(pageKey("/@a?view=polls&sort=top")).toBe(pageKey("http://x/@a?sort=top&view=polls&discussion=1"));
    expect(pageKey("/@a?view=polls&dialog=page&preload=1")).toBe("/@a?view=polls");
    expect(pageKey("/@a?view=polls")).not.toBe(pageKey("/@a?view=topics"));
    expect(pageKey(preloadHref("/@a?view=polls"))).toBe("/@a?view=polls");
  });

  it("gives a preload's fetcher nothing and serves the navigation that follows from the cache", async (): Promise<void> => {
    pageShown("/@a?view=topics", page(clock), clock);
    const load = server(page(clock));
    expect(await cachedPageLoad(preloadHref("/@a?view=polls"), load, now)).toBeNull();
    clock += 1_000;
    const shown = await cachedPageLoad("/@a?view=polls", vi.fn(), now);
    expect(load).toHaveBeenCalledTimes(1);
    // The server clocks of the copy moved forward by its age.
    expect(shown).toMatchObject({ serverNow: 1_001_000, board: { serverNow: 1_001_000 } });
    expect(pageShown("/@a?view=polls", shown as TimedPageData, clock)).toBe(false);
  });

  it("shares a preload in flight with the click that comes before it ends", async (): Promise<void> => {
    let finish: (data: TimedPageData) => void = (): void => undefined;
    const load = vi.fn((): Promise<TimedPageData> => new Promise((resolve) => (finish = resolve)));
    const preload = cachedPageLoad(preloadHref("/@a?view=polls"), load, now);
    const navigation = cachedPageLoad("/@a?view=polls", vi.fn(), now);
    finish(page(clock));
    await preload;
    expect(await navigation).toMatchObject({ serverNow: clock });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("asks for a refresh when the shown copy is older than FRESH_MS, and serves nothing older than KEEP_MS", async (): Promise<void> => {
    await cachedPageLoad(preloadHref("/@a?view=polls"), server(page(clock)), now);
    clock += FRESH_MS + 1;
    const stale = await cachedPageLoad("/@a?view=polls", vi.fn(), now);
    expect(pageShown("/@a?view=polls", stale as TimedPageData, clock)).toBe(true);

    await cachedPageLoad(preloadHref("/@a?view=about"), server(page(clock)), now);
    clock += KEEP_MS;
    const fresh = server(page(clock));
    expect(await cachedPageLoad("/@a?view=about", fresh, now)).toMatchObject({ serverNow: clock });
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it("always reads the server for the address on screen, so a revalidation after an action is current", async (): Promise<void> => {
    pageShown("/@a?view=topics", page(clock), clock);
    const load = server(page(clock + 1));
    expect(await cachedPageLoad("/@a?view=topics&discussion=1", load, now)).toMatchObject({ serverNow: clock + 1 });
    expect(load).toHaveBeenCalledTimes(1);
    // Back on the page after it left the screen: the kept copy serves at once.
    pageHidden("/@a?view=topics");
    const again = vi.fn();
    await cachedPageLoad("/@a?view=topics", again, now);
    expect(again).not.toHaveBeenCalled();
  });

  it("drops a failed preload, so the navigation loads and reports its own result", async (): Promise<void> => {
    const failing = vi.fn((): Promise<TimedPageData> => Promise.reject(new Error("Not found")));
    expect(await cachedPageLoad(preloadHref("/@a?view=polls"), failing, now)).toBeNull();
    expect(wantsPreload("/@a?view=polls", clock)).toBe(true);
    const load = server(page(clock));
    expect(await cachedPageLoad("/@a?view=polls", load, now)).toMatchObject({ serverNow: clock });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("loads again when a navigation finds that the kept load failed", async (): Promise<void> => {
    let fail: (error: unknown) => void = (): void => undefined;
    const aborted = vi.fn((): Promise<TimedPageData> => new Promise((_resolve, reject) => (fail = reject)));
    const preload = cachedPageLoad(preloadHref("/@a?view=polls"), aborted, now);
    const load = server(page(clock));
    const navigation = cachedPageLoad("/@a?view=polls", load, now);
    fail(new DOMException("Aborted", "AbortError"));
    await preload;
    expect(await navigation).toMatchObject({ serverNow: clock });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("does not preload the address on screen or one kept fresh", async (): Promise<void> => {
    pageShown("/@a?view=topics", page(clock), clock);
    expect(wantsPreload("/@a?view=topics&discussion=1", clock)).toBe(false);
    const load = server(page(clock));
    await cachedPageLoad(preloadHref("/@a?view=polls"), load, now);
    await cachedPageLoad(preloadHref("/@a?view=polls"), load, now);
    expect(load).toHaveBeenCalledTimes(1);
    clock += FRESH_MS;
    expect(wantsPreload("/@a?view=polls", clock)).toBe(true);
  });

  it("forgets every kept load after a write through the API client", async (): Promise<void> => {
    vi.stubGlobal(
      "fetch",
      vi.fn((): Promise<Response> => Promise.resolve(Response.json({ id: "x" }))),
    );
    await cachedPageLoad(preloadHref("/@a?view=polls"), server(page(clock)), now);
    await requestJson("/api/streamers/a?kind=polls");
    expect(wantsPreload("/@a?view=polls", clock)).toBe(false);
    await postJson("/api/streamers/a", { action: "react" });
    expect(wantsPreload("/@a?view=polls", clock)).toBe(true);
    const load = server(page(clock));
    await cachedPageLoad("/@a?view=polls", load, now);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("does not keep a load that was in flight during a write", async (): Promise<void> => {
    let finish: (data: TimedPageData) => void = (): void => undefined;
    const preload = cachedPageLoad(
      preloadHref("/@a?view=polls"),
      (): Promise<TimedPageData> => new Promise((resolve) => (finish = resolve)),
      now,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn((): Promise<Response> => Promise.resolve(Response.json({}))),
    );
    await postJson("/api/streamers/a", { action: "react" });
    finish(page(clock));
    await preload;
    expect(wantsPreload("/@a?view=polls", clock)).toBe(true);
  });

  it("does not keep a preload that starts while a write is in flight", async (): Promise<void> => {
    let answer: (response: Response) => void = (): void => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((): Promise<Response> => new Promise((resolve) => (answer = resolve))),
    );
    const write = postJson("/api/streamers/a", { action: "delete" });
    // The preload reads the server before the write commits, so its data is old.
    await cachedPageLoad(preloadHref("/@a?view=polls"), server(page(clock)), now);
    expect(wantsPreload("/@a?view=polls", clock)).toBe(false);
    answer(Response.json({}));
    await write;
    expect(wantsPreload("/@a?view=polls", clock)).toBe(true);
    const load = server(page(clock));
    await cachedPageLoad("/@a?view=polls", load, now);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("does not keep the shown data again when only the discussion changes after a write", async (): Promise<void> => {
    vi.stubGlobal(
      "fetch",
      vi.fn((): Promise<Response> => Promise.resolve(Response.json({}))),
    );
    const before = page(clock);
    pageShown("/@a?view=topics", before, clock);
    await postJson("/api/streamers/a", { action: "vote" });
    // The same loader data stays on screen while the address gains a discussion.
    pageShown("/@a?view=topics&discussion=1", before, clock);
    pageHidden("/@a?view=topics&discussion=1");
    const load = server(page(clock));
    await cachedPageLoad("/@a?view=topics", load, now);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("never serves the data of another viewer", async (): Promise<void> => {
    pageShown("/@a?view=topics", page(clock, "alice"), clock);
    await cachedPageLoad(preloadHref("/@a?view=polls"), server(page(clock, "alice")), now);
    // Signed out in this tab: the shown page now has no viewer, and the kept data is forgotten.
    pageShown("/@a?view=about", page(clock, null), clock);
    expect(wantsPreload("/@a?view=polls", clock)).toBe(true);
    // A kept copy that names another viewer is not served, also when it is in the cache.
    await cachedPageLoad(preloadHref("/@a?view=community"), server(page(clock, "alice")), now);
    const load = server(page(clock, null));
    expect(await cachedPageLoad("/@a?view=community", load, now)).toMatchObject({ viewer: null });
    expect(load).toHaveBeenCalledTimes(1);
  });
});
