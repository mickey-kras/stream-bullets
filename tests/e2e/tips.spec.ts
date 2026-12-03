import { randomUUID } from "node:crypto";
import type { APIRequestContext, BrowserContext, Locator, Page, WebSocket } from "@playwright/test";
import { newPage, close, test, expect } from "./coverage";
import { origin, runSql } from "./fixtures";
import { signedIn } from "./live-helpers";
import { clientIp } from "./client-ips";
import { selectLayer } from "./grid-helpers";

/**
 * The Tips part of the Channels section (docs/tip-services.md#owner-setup): the owner makes a Ko-fi URL, copies it,
 * saves the token, makes a new URL, and disconnects. A signed Ko-fi notice then shows in Activity and plays the alert.
 */

const OWNER_IP: number = clientIp("tips", 192);
const PHONE_IP: number = clientIp("tips", 193);
const HOST = "(SELECT id FROM streamers WHERE handle='other_host')";
const OWNER = "(SELECT id FROM user WHERE email='otherowner@example.test')";
/** The phone test has its own owner: the content quota allows 6 changes of one account each minute. */
const PHONE_HOST = "(SELECT id FROM streamers WHERE handle='pagination_host')";
const PHONE_OWNER = "(SELECT id FROM user WHERE email='paginationowner@example.test')";
const KOFI_TOKEN = "test-kofi-token";
const URL_PATTERN = /^http:\/\/localhost:5173\/hooks\/tips\/(kofi|bmc)\/[\w-]{43}$/;
/** The alerts layer on stream in the horizontal output, so a tip plays its alert. */
const LAYERS: string = JSON.stringify({
  v: 3,
  alerts: { enabled: true },
  cells: { horizontal: { alerts: { c: 0, r: 0, w: 16, h: 3 } } },
});

test.beforeEach(async () => {
  await runSql("tips-seed", [
    `DELETE FROM tip_connections WHERE streamer_id IN (${HOST}, ${PHONE_HOST});`,
    `DELETE FROM tip_ledger WHERE streamer_id=${HOST};`,
    // Each test starts with the content quota of its owner unused: earlier tests of the same owner in the same
    // minute can use it up, and a refused change (429) then keeps the card as it was.
    `DELETE FROM app_rate_limits WHERE key IN ('content:'||${OWNER}, 'content:'||${PHONE_OWNER});`,
    // A change needs a sign-in from the last 10 minutes, also late in a long run.
    `UPDATE session SET created_at=${Date.now() + 3_600_000} WHERE user_id IN (${OWNER}, ${PHONE_OWNER});`,
    `INSERT INTO overlay_state (streamer_id, layers, revision, updated_at) SELECT id, '${LAYERS}', 0, 0 FROM streamers
      WHERE handle='other_host' ON CONFLICT(streamer_id) DO UPDATE SET layers=excluded.layers, revision=revision+1;`,
  ]);
});

test.afterAll(async () => {
  await runSql("tips-cleanup", [
    `DELETE FROM tip_connections WHERE streamer_id IN (${HOST}, ${PHONE_HOST});`,
    `DELETE FROM tip_ledger WHERE streamer_id=${HOST};`,
    `DELETE FROM overlay_state WHERE streamer_id=${HOST};`,
  ]);
});

/** A Ko-fi notice, as Ko-fi sends it: a form with one `data` field that holds JSON. */
function kofi(request: APIRequestContext, url: string, fields: Record<string, unknown>): Promise<number> {
  const data: Record<string, unknown> = {
    verification_token: KOFI_TOKEN,
    message_id: randomUUID(),
    timestamp: new Date().toISOString(),
    type: "Donation",
    is_public: true,
    from_name: "Ada Supporter",
    message: "Keep the lights on",
    amount: "4.99",
    currency: "USD",
    ...fields,
  };
  return request.post(url, { form: { data: JSON.stringify(data) } }).then((response) => response.status());
}

/** The Tips part and the card of one service. */
function card(page: Page, service: "kofi" | "bmc"): Locator {
  return page.getByRole("region", { name: "Tips" }).locator(`[data-tip-service="${service}"]`);
}

/** Opens the Channels section and waits for the hydrated Tips part. */
async function channels(owner: BrowserContext): Promise<Page> {
  const page = await newPage(owner);
  await page.goto("/tools?view=channels");
  await hydrated(page);
  return page;
}

/**
 * Waits until React has hydrated the page. The server sends the cards first, and a click before React commits the
 * hydration can be lost. The root of React keeps `isDehydrated` in its state until that commit.
 */
async function hydrated(page: Page): Promise<void> {
  await expect(page.getByRole("region", { name: "Tips" })).toBeVisible();
  await page.waitForFunction((): boolean => {
    type Root = { stateNode?: { current?: { memoizedState?: { isDehydrated?: boolean } } } };
    const key: string | undefined = Object.keys(document).find((name: string): boolean =>
      name.startsWith("__reactContainer$"),
    );
    const root: Root | undefined = key ? (document as unknown as Record<string, Root>)[key] : undefined;
    return root?.stateNode?.current?.memoizedState?.isDehydrated === false;
  });
  await page.waitForLoadState("networkidle");
}

test("the owner connects Ko-fi, copies the URL, saves the token, makes a new URL, and disconnects", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const owner = await signedIn(browser, "otherowner", OWNER_IP);
  await owner.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  try {
    const page = await channels(owner);
    const kofiCard = card(page, "kofi");
    await expect(kofiCard.getByRole("button", { name: "Connect Ko-fi" })).toBeVisible();
    await expect(kofiCard.getByLabel("Ko-fi verification token")).toHaveCount(0);

    // Connect: the URL shows one time, with focus on it, and the copy button copies it.
    await kofiCard.getByRole("button", { name: "Connect Ko-fi" }).click();
    const field = kofiCard.getByRole("textbox", { name: "Webhook URL for Ko-fi" });
    await expect(field).toBeFocused();
    const first: string = await field.inputValue();
    expect(first).toMatch(URL_PATTERN);
    await expect(page.locator(".sb-toast").last()).toHaveText("URL ready. Paste it into Ko-fi.");
    await expect(kofiCard.getByText("Copy this URL now. It shows only once.")).toBeVisible();
    await kofiCard.getByRole("button", { name: "Copy the webhook URL for Ko-fi" }).click();
    await expect(page.locator(".sb-toast").last()).toHaveText("Webhook URL copied.");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(first);
    const state = kofiCard.locator("[data-tip-state]");
    await expect(state).toHaveAttribute("title", "Paste the verification token of Ko-fi to finish.");
    // Without a saved token, the URL takes no notice.
    expect(await kofi(owner.request, first, {})).toBe(401);

    // The token: a password field that the page never fills. A value that is not whole is refused on the page.
    const token = kofiCard.getByLabel("Ko-fi verification token");
    await expect(token).toHaveAttribute("type", "password");
    await token.fill("short");
    await kofiCard.getByRole("button", { name: "Save token" }).click();
    await expect(kofiCard.getByText("Paste the whole value: 8 to 256 characters, without spaces.")).toBeVisible();
    await expect(token).toHaveAttribute("aria-invalid", "true");
    await expect(token).toBeFocused();
    await token.fill(KOFI_TOKEN);
    await token.press("Enter");
    await expect(page.locator(".sb-toast").last()).toHaveText("Verification token saved.");
    await expect(token).toHaveValue("");
    await expect(state).toHaveAttribute("title", "Ready. Tips from Ko-fi reach your page.");
    await expect(kofiCard.locator("[data-tip-missing]")).toHaveCount(0);

    // After a reload, the URL is hidden and the field is empty: the page has neither the key nor the token.
    await page.reload();
    await hydrated(page);
    await expect(kofiCard.getByText("Your webhook URL is hidden.", { exact: false })).toBeVisible();
    await expect(kofiCard.getByLabel("Ko-fi verification token")).toHaveValue("");
    const html: string = await page.content();
    expect(html).not.toContain(first.split("/").at(-1) ?? "");
    expect(html).not.toContain(KOFI_TOKEN);

    // New URL asks first. A cancel keeps the URL and gives focus back to the button.
    const rotate = kofiCard.getByRole("button", { name: "Make a new URL for Ko-fi" });
    await rotate.click();
    const dialog = page.getByRole("dialog", { name: "Make a new URL for Ko-fi?" });
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(rotate).toBeFocused();
    expect(await kofi(owner.request, first, { type: "Subscription" })).toBe(200);
    await rotate.click();
    await dialog.getByRole("button", { name: "Make a new URL for Ko-fi" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(field).toBeFocused();
    const second: string = await field.inputValue();
    expect(second).toMatch(URL_PATTERN);
    expect(second).not.toBe(first);
    await expect(page.locator(".sb-toast").last()).toHaveText("New URL ready. Paste it into Ko-fi.");
    // The old URL stops at once. The new URL keeps the saved token.
    expect(await kofi(owner.request, first, { type: "Subscription" })).toBe(404);
    expect(await kofi(owner.request, second, { type: "Subscription" })).toBe(200);

    // Disconnect asks first. Then the URL stops, and focus goes to Connect.
    await kofiCard.getByRole("button", { name: "Disconnect Ko-fi" }).click();
    const confirm = page.getByRole("dialog", { name: "Disconnect Ko-fi?" });
    await confirm.getByRole("button", { name: "Disconnect Ko-fi" }).click();
    await expect(page.locator(".sb-toast").last()).toHaveText("Ko-fi disconnected.");
    await expect(kofiCard.getByRole("button", { name: "Connect Ko-fi" })).toBeFocused();
    await expect(kofiCard.locator("[data-tip-url]")).toHaveCount(0);
    expect(await kofi(owner.request, second, { type: "Subscription" })).toBe(404);
  } finally {
    await close(owner);
  }
});

test("a signed Ko-fi tip shows in Activity and plays its alert, and a private tip shows no name and no message", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const owner = await signedIn(browser, "otherowner", OWNER_IP);
  try {
    // The owner connects Ko-fi and saves the token through the API of the page.
    const made = await owner.request.post("/api/tips/kofi/connect", { data: {} });
    expect(made.status()).toBe(200);
    const url: string = ((await made.json()) as { url: string }).url;
    const saved = await owner.request.put("/api/tips/kofi/secret", { data: { secret: KOFI_TOKEN } });
    expect(saved.status()).toBe(200);

    // Live opens the activity socket of the owner. The alert of a tip plays only for an open socket.
    const live = await newPage(owner);
    await live.setViewportSize({ width: 1440, height: 1000 });
    const socket: Promise<WebSocket> = live.waitForEvent("websocket", (ws: WebSocket) =>
      ws.url().includes("/api/activity/other_host"),
    );
    await live.goto("/tools?view=live");
    await (await socket).waitForEvent("framereceived");
    const activity = live.locator('[data-live-part="activity"]');
    await expect(activity.getByRole("heading", { level: 2, name: "Activity" })).toBeVisible();
    // The alert on stream shows in the details panel of the Alerts layer. The layer is on the grid of this owner.
    const alertsPanel: Locator = await selectLayer(live, "alerts");

    expect(await kofi(owner.request, url, {})).toBe(200);
    const rows = activity.locator("[data-activity-row]");
    await expect(rows.first()).toContainText("Ada Supporter tip: $4.99");
    await expect(rows.first()).toContainText("Your tip page");
    await expect(alertsPanel.locator("[data-live-alert-now]")).toContainText(
      "On stream now: Ada Supporter tip: $4.99",
    );
    // The supporter's message shows to the owner in the chat of Live Studio, never in the alert.
    await expect(alertsPanel.locator("[data-live-alert-now]")).not.toContainText("Keep the lights on");
    await expect(live.locator('[data-live-part="chat"] [data-support="tip"]').first()).toContainText(
      "Keep the lights on",
    );

    // A private tip: Ko-fi says `is_public: false`. The rows show the word for Anonymous, and no message. The ingest
    // object of the page keeps the tips of an earlier run (a retry), so the check counts from the rows of now.
    const shown: number = await rows.count();
    const status: number = await kofi(owner.request, url, {
      is_public: false,
      from_name: "Hidden Person",
      message: "Secret words",
      amount: "2.50",
      currency: "EUR",
    });
    expect(status).toBe(200);
    await expect(rows).toHaveCount(shown + 1);
    await expect(rows.first()).toContainText("Anonymous tip: €2.50");
    await expect(live.locator("body")).not.toContainText("Hidden Person");
    await expect(live.locator("body")).not.toContainText("Secret words");
  } finally {
    await close(owner);
  }
});

test("the Tips cards fit a phone, and Buy Me a Coffee asks for its events and its signing secret", async ({
  browser,
}) => {
  const owner = await signedIn(browser, "paginationowner", PHONE_IP);
  try {
    const page = await newPage(owner);
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto("/tools?view=channels");
    await hydrated(page);
    const bmc = card(page, "bmc");
    // The keyboard reaches Connect.
    const connect = bmc.getByRole("button", { name: "Connect Buy Me a Coffee" });
    await connect.focus();
    await expect(connect).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(bmc.getByRole("textbox", { name: "Webhook URL for Buy Me a Coffee" })).toBeFocused();
    await expect(bmc).toContainText("donation.created");
    await expect(bmc).toContainText("donation.refunded");
    await expect(bmc.getByLabel("Buy Me a Coffee signing secret")).toHaveAttribute("type", "password");
    await expect(bmc.getByRole("button", { name: "Save secret" })).toBeVisible();
    const sideways: boolean = await page.evaluate(
      (): boolean => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(sideways).toBe(false);
  } finally {
    await close(owner);
  }
});
