import { expect, test } from "./coverage";
import { clientAddress } from "./client-ips";
import { runSql } from "./fixtures";

test.use({ extraHTTPHeaders: { "CF-Connecting-IP": clientAddress("route-errors", 136) } });

test("DB failures show a correlated request ID on reload and client navigation", async ({ page }) => {
  await runSql("route-errors-break", ["ALTER TABLE streamers RENAME TO streamers_unavailable;"]);
  try {
    const response = await page.goto("/streamers");
    expect(response?.status()).toBe(500);
    const initialId: string | undefined = response?.headers()["x-request-id"];
    expect(initialId).toMatch(/^[a-f0-9-]{36}$/);
    await expect(page.getByRole("heading", { name: "Something went wrong" })).toBeVisible();
    await expect(page.getByText(`Request ID: ${initialId}`, { exact: true })).toBeVisible();
    await expect(page.locator("main")).not.toContainText("streamers_unavailable");

    await page.goto("/privacy");
    const dataResponse = page.waitForResponse((response) => new URL(response.url()).pathname === "/streamers.data");
    await page.getByRole("banner").getByRole("link", { name: "Streamers", exact: true }).click();
    const navigation = await dataResponse;
    expect(navigation.status()).toBe(500);
    const navigationId: string | undefined = navigation.headers()["x-request-id"];
    expect(navigationId).toMatch(/^[a-f0-9-]{36}$/);
    expect(navigationId).not.toBe(initialId);
    await expect(page.getByText(`Request ID: ${navigationId}`, { exact: true })).toBeVisible();
  } finally {
    await runSql("route-errors-restore", ["ALTER TABLE streamers_unavailable RENAME TO streamers;"]);
  }
  await page.goto("/@missing_host");
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await expect(page.getByText(/^Request ID:/)).toHaveCount(0);
});

test("a data request cut off by a network change recovers by itself, without a page reload", async ({ page }) => {
  await page.goto("/privacy");
  let offline = true;
  await page.route(
    (url: URL): boolean => url.pathname === "/streamers.data",
    (route) => (offline ? route.abort("internetdisconnected") : route.fallback()),
  );
  await page.getByRole("banner").getByRole("link", { name: "Streamers", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Something went wrong" })).toBeVisible();
  // A full reload would lose this mark: the retry loads only the data of the page.
  await page.evaluate((): void => {
    document.documentElement.dataset.sameDocument = "yes";
  });
  offline = false;
  await expect(page.getByRole("heading", { level: 1, name: "Streamers" })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator("html")).toHaveAttribute("data-same-document", "yes");
});

test("a build file of an older deploy answers 404 without the HTML page", async ({ request }) => {
  const response = await request.get("/assets/root-00000000.css");
  expect(response.status()).toBe(404);
  expect(response.headers()["content-type"]).not.toContain("text/html");
});
