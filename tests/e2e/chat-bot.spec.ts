import { randomUUID } from "node:crypto";
import { newPage, close, test, expect } from "./coverage";
import { runSql } from "./fixtures";
import { signedIn } from "./live-helpers";
import { clientIp } from "./client-ips";
import { FEATURE_HOST } from "./grid-helpers";

/** The chatbot panel in the Channels section (docs/chat-bot.md). The test deployment calls no platform. */

const connectionId: string = randomUUID();

test.beforeEach(async () => {
  const now: number = Date.now();
  await runSql("chat-bot-seed", [
    `DELETE FROM chat_bot_settings WHERE streamer_id=${FEATURE_HOST};`,
    `DELETE FROM channel_connections WHERE id='${connectionId}';`,
    // A Kick channel from before the chatbot: its authorization has no scope to post.
    `INSERT INTO channel_connections(id,streamer_id,platform,external_id,display_name,scopes,status,status_code,created_at,updated_at,last_event_at,support_events) VALUES ('${connectionId}',${FEATURE_HOST},'kick','bot-kick','Bot Kick','user:read channel:read events:subscribe','active',NULL,${now},${now},NULL,1);`,
  ]);
});

test.afterAll(async () => {
  await runSql("chat-bot-cleanup", [
    `DELETE FROM chat_bot_settings WHERE streamer_id=${FEATURE_HOST};`,
    `DELETE FROM channel_connections WHERE id='${connectionId}';`,
  ]);
});

test("the owner turns posting on, sees the reconnect it needs, and changes the wait of a command", async ({ browser }) => {
  const owner = await signedIn(browser, "featureowner", clientIp("chat-bot", 38));
  try {
    const page = await newPage(owner);
    await page.goto("/tools?view=channels");
    const bot = page.getByRole("region", { name: "Chatbot" });
    await expect(bot).toBeVisible();
    const post = bot.getByRole("switch", { name: "Post in Kick chat" });
    await expect(post).not.toBeChecked();
    await expect(bot.getByRole("switch", { name: /Post in (Twitch|YouTube) chat/ })).toHaveCount(0);
    // Posting on: the Kick authorization has no scope to post, so the panel asks for one reconnect.
    await post.check();
    await expect(bot.getByText("Reconnect Kick one time to allow posting.")).toBeVisible();
    await expect(bot.getByRole("button", { name: "Reconnect Kick" })).toBeEnabled();
    // A wait outside 5 to 600 seconds is refused, and a valid one saves.
    const wait = bot.getByRole("spinbutton", { name: "Seconds before !poll answers again" });
    await wait.fill("2");
    await wait.press("Enter");
    await expect(page.locator(".sb-toast")).toContainText("Use a whole number of seconds from 5 to 600.");
    await expect(wait).toHaveValue("30");
    await wait.fill("45");
    await wait.press("Enter");
    const schedule = bot.getByRole("switch", { name: /!schedule/ });
    await schedule.uncheck();
    await expect(schedule).not.toBeChecked();
    await page.reload();
    await expect(bot.getByRole("switch", { name: "Post in Kick chat" })).toBeChecked();
    await expect(bot.getByRole("spinbutton", { name: "Seconds before !poll answers again" })).toHaveValue("45");
    await expect(bot.getByRole("switch", { name: /!schedule/ })).not.toBeChecked();
    // Posting off again: no reconnect is needed.
    await bot.getByRole("switch", { name: "Post in Kick chat" }).uncheck();
    await expect(bot.getByText("Reconnect Kick one time to allow posting.")).toHaveCount(0);
  } finally {
    await close(owner);
  }
});

test("the panel fits a phone without sideways scroll", async ({ browser }) => {
  const owner = await signedIn(browser, "featureowner", clientIp("chat-bot", 39));
  try {
    const page = await newPage(owner);
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto("/tools?view=channels");
    const bot = page.getByRole("region", { name: "Chatbot" });
    await bot.scrollIntoViewIfNeeded();
    await expect(bot).toBeVisible();
    const box = (await bot.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
    const sideways: boolean = await page.evaluate(
      (): boolean => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(sideways).toBe(false);
  } finally {
    await close(owner);
  }
});
