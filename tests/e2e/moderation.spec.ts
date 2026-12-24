import { close, newPage } from "./coverage";
import { readFile } from "node:fs/promises";
import { test, expect, type Browser, type BrowserContext } from "./coverage";
import { z } from "zod";
import { clientIp } from "./client-ips";

const origin: string = "http://localhost:5173";
const sessionSchema = z.record(z.string(), z.object({ id: z.string().uuid(), cookie: z.string().min(1) }));
const directorySchema = z.object({
  streamers: z.array(z.object({ handle: z.string(), isOfficial: z.boolean(), status: z.string() })),
  nextCursor: z.string().nullable(),
});
const boardSchema = z.object({
  streamer: z.object({ status: z.string(), statusReason: z.string().nullable() }),
  entries: z.array(z.object({ id: z.string(), kind: z.string(), title: z.string(), status: z.string().nullable() })),
});
const blocksSchema = z.object({ blocks: z.array(z.object({ userId: z.string() })) });

async function signedIn(browser: Browser, role: string, ip: number): Promise<BrowserContext> {
  const sessions = sessionSchema.parse(JSON.parse(await readFile(".wrangler/e2e/sessions.json", "utf8")));
  const session = sessions[role];
  if (!session) throw new Error("Unknown test account.");
  const context = await browser.newContext({
    baseURL: origin,
    extraHTTPHeaders: { "CF-Connecting-IP": `192.0.2.${ip}`, Origin: origin },
  });
  await context.addCookies([
    {
      name: "stream-bullets.session_token",
      value: session.cookie,
      domain: "localhost",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  return context;
}

test("the directory pins the official page and hides suspended pages", async ({ request }) => {
  const directory = directorySchema.parse(await (await request.get("/api/streamers")).json());
  expect(directory.streamers[0]).toEqual({ handle: "streambullets", isOfficial: true, status: "active" });
  const handles = directory.streamers.map((streamer) => streamer.handle);
  expect(handles).toContain("frozen_host");
  expect(handles).not.toContain("suspended_host");
  const official = boardSchema.parse(await (await request.get("/api/streamers/streambullets")).json());
  expect(official.entries.map((entry) => [entry.title, entry.status])).toEqual([
    ["Dark mode for the overlay", "planned"],
  ]);
});

test("a suspended page is hidden from everyone but its owner and admins", async ({ browser, request, page }) => {
  expect((await request.get("/api/streamers/suspended_host")).status()).toBe(404);
  expect((await page.goto("/@suspended_host"))?.status()).toBe(404);
  expect((await page.goto("/@suspended_host/overlay"))?.status()).toBe(404);
  const viewer = await signedIn(browser, "viewer", clientIp("moderation", 60));
  expect((await viewer.request.get("/api/streamers/suspended_host")).status()).toBe(404);
  const owner = await signedIn(browser, "suspendedowner", clientIp("moderation", 61));
  const board = boardSchema.parse(await (await owner.request.get("/api/streamers/suspended_host")).json());
  expect(board.streamer).toEqual({ status: "suspended", statusReason: "Repeated spam" });
  const edit = await owner.request.patch("/api/streamer", { data: { about: "Let me back in" } });
  expect(edit.status()).toBe(423);
  const admin = await signedIn(browser, "admin", clientIp("moderation", 62));
  expect((await admin.request.get("/api/streamers/suspended_host")).status()).toBe(200);
  await Promise.all([close(viewer), close(owner), close(admin)]);
});

test("a frozen page stays public but refuses every write", async ({ browser, request }) => {
  const board = boardSchema.parse(await (await request.get("/api/streamers/frozen_host?kind=polls")).json());
  expect(board.streamer).toEqual({ status: "frozen", statusReason: null });
  const poll = board.entries.find((entry) => entry.title === "Frozen poll");
  expect(poll).toBeDefined();
  const viewer = await signedIn(browser, "viewer", clientIp("moderation", 63));
  const vote = await viewer.request.post("/api/streamers/frozen_host", {
    data: { action: "vote", id: poll?.id, choice: 0 },
  });
  expect(vote.status()).toBe(423);
  const owner = await signedIn(browser, "frozenowner", clientIp("moderation", 64));
  const own = boardSchema.parse(await (await owner.request.get("/api/streamers/frozen_host")).json());
  expect(own.streamer.statusReason).toBe("Under review");
  expect((await owner.request.patch("/api/streamer", { data: { name: "Thawed" } })).status()).toBe(423);
  await Promise.all([close(viewer), close(owner)]);
});

test("profile settings are saved per account", async ({ browser }) => {
  const viewer = await signedIn(browser, "viewer", clientIp("moderation", 65));
  try {
    const before = (await (await viewer.request.get("/api/me")).json()) as { viewer: Record<string, unknown> };
    expect(before.viewer).toMatchObject({
      avatarPreset: 3,
      locale: "en",
      displayPrefs: { contrast: "high", text: "115" },
    });
    expect((await viewer.request.patch("/api/me/locale", { data: { locale: "de" } })).status()).toBe(200);
    expect((await viewer.request.patch("/api/profile", { data: { avatarPreset: 14 } })).status()).toBe(200);
    const after = (await (await viewer.request.get("/api/me")).json()) as { viewer: Record<string, unknown> };
    expect(after.viewer).toMatchObject({ avatarPreset: 14, locale: "de" });
  } finally {
    // Restore the shared viewer language even on failure.
    const restored = [
      (await viewer.request.patch("/api/me/locale", { data: { locale: "en" } })).status(),
      (await viewer.request.patch("/api/profile", { data: { avatarPreset: 3 } })).status(),
    ];
    await close(viewer);
    expect(restored, "restores the shared viewer's locale and avatar").toEqual([200, 200]);
  }
});

// Additional admin UI coverage owns TEST-NET-3 .61, separate from the existing moderation cases.
test("admin page pagination recovers and filtered searches preserve their query", async ({ browser }) => {
  const context = await signedIn(browser, "admin", clientIp("moderation", 62));
  await context.setExtraHTTPHeaders({ Origin: origin, "CF-Connecting-IP": "203.0.113.61" });
  const page = await newPage(context);
  try {
    await page.goto("/admin?view=pages");
    await expect(page.getByRole("button", { name: "Load more pages", exact: true })).toBeVisible();
    await page.route(
      "**/api/admin/streamers?*",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "The request failed. Please try again." },
        }),
      { times: 1 },
    );
    await page.getByRole("button", { name: "Load more pages", exact: true }).click();
    await expect(page.getByRole("alert")).toHaveText("The request failed. Please try again.");
    for (let remaining: number = 4; remaining > 0; remaining -= 1) {
      const more = page.getByRole("button", { name: "Load more pages", exact: true });
      if (!(await more.isVisible())) break;
      const count: number = await page.locator(".page-row").count();
      await more.click();
      await expect.poll(() => page.locator(".page-row").count()).toBeGreaterThan(count);
    }
    await expect(page.getByRole("article", { name: "Room 48", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Load more pages", exact: true })).toHaveCount(0);
    await page.getByLabel("Search streamer pages").fill("zz_room_46");
    await page.getByLabel("Search streamer pages").press("Enter");
    const row = page.getByRole("article", { name: "Room 46", exact: true });
    await expect(row).toBeVisible();
    const filters = page.getByRole("navigation", { name: "Page status" });
    const suspended = filters.getByRole("link", { name: "Suspended", exact: true });
    // The row is visible before the search. The filter links keep the query only after the search loads.
    await expect(suspended).toHaveAttribute("href", /[?&]query=zz_room_46(?:&|$)/);
    await suspended.click();
    await expect(page.getByLabel("Search streamer pages")).toHaveValue("zz_room_46");
    await expect(page.getByRole("heading", { name: "No suspended pages" })).toBeVisible();
    await filters.getByRole("link", { name: "Active", exact: true }).click();
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "Mark as official @zz_room_46" }).click();
    const official = page.getByRole("dialog");
    await page.route(
      "**/api/admin/streamers/*/official",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "The request failed. Please try again." },
        }),
      { times: 1 },
    );
    await official.getByRole("button", { name: "Mark as official", exact: true }).click();
    await expect(official.getByRole("alert")).toHaveText("The request failed. Please try again.");
    await official.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(row.getByRole("button", { name: "Mark as official @zz_room_46" })).toBeFocused();
    await row.getByRole("button", { name: "Freeze @zz_room_46" }).click();
    await page.getByRole("dialog").press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(row.getByRole("button", { name: "Freeze @zz_room_46" })).toBeFocused();
  } finally {
    await close(context);
  }
});

test("a page owner hides the posts of a blocked account and shows them again", async ({ browser }) => {
  const title: string = `Hidden topic ${Date.now()}`;
  const author = await signedIn(browser, "reporter", clientIp("moderation", 65));
  const owner = await signedIn(browser, "owner", clientIp("moderation", 63));
  const created = await author.request.post("/api/streamers/test_host", {
    data: { action: "create", kind: "topic", title, body: "Go away.", category: "Gaming" },
  });
  expect(created.status()).toBe(200);
  const { id } = z.object({ id: z.string() }).parse(await created.json());
  const topics = async (context: BrowserContext): Promise<string[]> =>
    boardSchema
      .parse(await (await context.request.get("/api/streamers/test_host?kind=topics")).json())
      .entries.map((entry) => entry.title);
  const page = await newPage(owner);
  try {
    await page.goto(`/@test_host?entry=${id}`);
    await page.getByRole("button", { name: /^Block .+ on this page$/ }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("checkbox", { name: /Also hide their topics, polls, and comments/ }).check();
    await dialog.getByRole("button", { name: "Block", exact: true }).click();
    // The dialog closes after the server saved the block. While it is open, it hides the headings of the page.
    await expect(dialog).toHaveCount(0);
    // The open page follows without a refresh.
    await expect(page.getByRole("heading", { name: title })).toHaveCount(0);
    expect(await topics(owner)).not.toContain(title);
    expect(await topics(author)).toContain(title);

    await page.goto("/tools?view=blocked");
    const row = page.locator(".blocked-row");
    await expect(row.getByText("Posts hidden", { exact: true })).toBeVisible();
    await row.getByRole("button", { name: /^Show the posts of/ }).click();
    await expect(row.getByRole("button", { name: /^Hide the posts of/ })).toBeVisible();
    expect(await topics(owner)).toContain(title);
    await row.getByRole("button", { name: /^Unblock/ }).click();
    await expect(row).toHaveCount(0);
  } finally {
    // A failed attempt can leave the block, and then the retry cannot post.
    const { blocks } = blocksSchema.parse(await (await owner.request.get("/api/page-blocks")).json());
    for (const { userId } of blocks) {
      await owner.request.post("/api/page-blocks", { data: { action: "unblock", userId } });
    }
    await author.request.post("/api/streamers/test_host", { data: { action: "delete", id } });
    await close(owner);
    await close(author);
  }
});
