import type { Page, Request } from "@playwright/test";
import { newPage, close, expect, test } from "./coverage";
import { clientAddress } from "./client-ips";
import { origin } from "./fixtures";

// Tabs and topics open from the browser cache that hover fills (app/lib/page-preload.ts, docs/performance.md).

/** The page data loads of the streamer page: navigations and preloads, by their address. */
function pageLoads(page: Page): { preloads: string[]; loads: string[] } {
  const seen = { preloads: [] as string[], loads: [] as string[] };
  page.on("request", (request: Request): void => {
    const url = new URL(request.url());
    if (!url.pathname.endsWith(".data") || !url.pathname.startsWith("/@")) return;
    (url.searchParams.get("preload") === "1" ? seen.preloads : seen.loads).push(url.search);
  });
  return seen;
}

test("a hovered tab and a hovered topic open without a load of their own", async ({ browser }) => {
  const context = await browser.newContext({
    baseURL: origin,
    extraHTTPHeaders: { "CF-Connecting-IP": clientAddress("page-preload", 115) },
  });
  const page = await newPage(context);
  await page.goto("/@pagination_host?view=topics&sort=newest");
  await expect(page.locator("#topics .topic").first()).toBeVisible();
  const seen = pageLoads(page);

  // Hover preloads the tab once; the click that follows shows it from the cache.
  const polls = page.getByRole("link", { name: "Polls" });
  const preloaded = page.waitForResponse((response) => response.url().includes("preload=1"));
  await polls.hover();
  await preloaded;
  await polls.click();
  await expect(page).toHaveURL(/view=polls/);
  await expect(page.locator("#main-content")).toBeVisible();
  expect(seen.preloads).toHaveLength(1);
  expect(seen.loads).toEqual([]);

  // The Topics tab names the default sort, another address than the one the page opened with: it preloads too.
  await page.getByRole("link", { name: "Topics" }).click();
  await expect(page).toHaveURL(/view=topics/);
  const target = page.locator("#topics .topic", { hasText: "Archive topic 30" });
  await expect(target).toBeVisible();

  // A hovered topic opens with its detail, from its preload.
  const topic = page.waitForResponse((response) => response.url().includes("preload=1"));
  await target.hover();
  await topic;
  await target.click();
  await expect(page).toHaveURL(/entry=/);
  await expect(page.locator("#detail .detail-title")).toHaveText("Archive topic 30");
  expect(seen.preloads.map((search: string) => new URLSearchParams(search).get("view"))).toEqual([
    "polls",
    "topics",
    "topics",
  ]);
  expect(seen.preloads[2]).toContain("entry=");
  expect(seen.loads).toEqual([]);
  await close(context);
});
