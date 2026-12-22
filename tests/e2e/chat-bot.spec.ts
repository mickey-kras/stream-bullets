import { randomUUID } from "node:crypto";
import type { WebSocketRoute } from "@playwright/test";
import { newPage, close, test, expect, type Page } from "./coverage";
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

/** Opens each closed part of the chatbot panel: its fields show only in an open part. */
async function openParts(page: Page): Promise<void> {
  const closed = page.locator("details[data-chat-bot-section]:not([open]) > summary");
  await expect(page.locator("details[data-chat-bot-section]")).toHaveCount(4);
  while ((await closed.count()) > 0) await closed.first().click();
}

test("the owner turns posting on, sees the reconnect it needs, and changes the wait of a command", async ({
  browser,
}) => {
  const owner = await signedIn(browser, "featureowner", clientIp("chat-bot", 38));
  try {
    const page = await newPage(owner);
    await page.goto("/tools?view=channels");
    await openParts(page);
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
    await openParts(page);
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

test("a change in one tab keeps the change of another tab, and the panel shows the saved settings", async ({
  browser,
}) => {
  const owner = await signedIn(browser, "featureowner", clientIp("chat-bot", 22));
  try {
    const first = await newPage(owner);
    const second = await newPage(owner);
    // The live connection can reload the page data of the second tab at any time. The reloads wait until that tab made
    // its change, so it still shows the settings from before the change of the first tab.
    let release = (): void => undefined;
    const changed = new Promise<void>((resolve) => {
      release = resolve;
    });
    await second.route("**/tools.data?*", async (route): Promise<void> => {
      await changed;
      await route.continue();
    });
    for (const page of [first, second]) await page.goto("/tools?view=channels");
    for (const page of [first, second]) await openParts(page);
    const one = first.getByRole("region", { name: "Chatbot" });
    const two = second.getByRole("region", { name: "Chatbot" });
    await one.getByRole("switch", { name: "Post in Kick chat" }).check();
    await expect(one.getByText("Reconnect Kick one time to allow posting.")).toBeVisible();
    // The second tab still shows posting off. It changes only !schedule, so posting stays on.
    await expect(two.getByRole("switch", { name: "Post in Kick chat" })).not.toBeChecked();
    const saved = second.waitForResponse("**/api/chat-bot");
    await two.getByRole("switch", { name: /!schedule/ }).uncheck();
    expect((await saved).status()).toBe(200);
    release();
    // Its save reloads the page data: the panel then shows the posting of the first tab.
    await expect(two.getByRole("switch", { name: "Post in Kick chat" })).toBeChecked();
    await expect(two.getByRole("switch", { name: /!schedule/ })).not.toBeChecked();
    // The first tab turns !schedule on again. An overlay change then reloads the page data of the second tab, and its
    // panel shows the change without a reload.
    await expect(one.getByRole("switch", { name: /!schedule/ })).toBeChecked();
    await first.reload();
    await openParts(first);
    await expect(one.getByRole("switch", { name: /!schedule/ })).not.toBeChecked();
    await one.getByRole("switch", { name: /!schedule/ }).check();
    await expect(one.getByRole("switch", { name: /!schedule/ })).toBeChecked();
    for (const orientation of ["vertical", "horizontal"]) {
      const status: number = await first.evaluate(async (value: string): Promise<number> => {
        const response = await fetch("/api/overlay", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "layers", orientation: value }),
        });
        return response.status;
      }, orientation);
      expect(status).toBe(200);
    }
    await expect(two.getByRole("switch", { name: /!schedule/ })).toBeChecked();
    await expect(two.getByRole("switch", { name: "Post in Kick chat" })).toBeChecked();
  } finally {
    await close(owner);
  }
});

test("the owner adds, changes and deletes a custom command and a timer", async ({ browser }) => {
  const owner = await signedIn(browser, "featureowner", clientIp("chat-bot", 24));
  try {
    const page = await newPage(owner);
    await page.goto("/tools?view=channels");
    await openParts(page);
    const bot = page.getByRole("region", { name: "Chatbot" });
    await expect(bot.getByText("No custom commands yet.")).toBeVisible();
    // A name of a built-in command is refused before the save.
    await bot.getByRole("textbox", { name: "Name of the new command" }).fill("!topic");
    await bot.getByRole("textbox", { name: "Reply of the new command" }).fill("Be kind in chat");
    await bot.getByRole("button", { name: "Add command" }).click();
    await expect(page.locator(".sb-toast")).toContainText("!topic is a command already.");
    await bot.getByRole("textbox", { name: "Name of the new command" }).fill("!Rules");
    await bot.getByRole("button", { name: "Add command" }).click();
    await expect(bot.getByRole("switch", { name: "!rules answers in chat" })).toBeChecked();
    await expect(bot.getByText("1 of 20")).toBeVisible();
    const reply = bot.getByRole("textbox", { name: "Reply of !rules" });
    await expect(reply).toHaveValue("Be kind in chat");
    await reply.fill("Be kind, always");
    await reply.press("Enter");
    const wait = bot.getByRole("spinbutton", { name: "Seconds before !rules answers again" });
    await wait.fill("45");
    await wait.press("Enter");
    // A timer message that could run a command is refused.
    await bot.getByRole("textbox", { name: "Message of the new timer" }).fill("!so everyone");
    await bot.getByRole("button", { name: "Add timer" }).click();
    await expect(page.locator(".sb-toast").last()).toContainText("A text cannot start with !, ！ or /.");
    await bot.getByRole("textbox", { name: "Message of the new timer" }).fill("Follow the page for the next stream");
    await bot.getByRole("spinbutton", { name: "Minutes between posts of the new timer" }).fill("10");
    await bot.getByRole("button", { name: "Add timer" }).click();
    await expect(bot.getByRole("textbox", { name: "Message of timer 1" })).toHaveValue(
      "Follow the page for the next stream",
    );
    // Only a connected YouTube channel shows the switch for timers on YouTube.
    await expect(bot.getByRole("switch", { name: "Timers also post on YouTube" })).toHaveCount(0);
    await page.reload();
    await openParts(page);
    await expect(bot.getByRole("textbox", { name: "Reply of !rules" })).toHaveValue("Be kind, always");
    await expect(bot.getByRole("spinbutton", { name: "Seconds before !rules answers again" })).toHaveValue("45");
    await expect(bot.getByRole("spinbutton", { name: "Minutes between posts of timer 1" })).toHaveValue("10");
    await bot.getByRole("switch", { name: "Timer 1" }).uncheck();
    await expect(bot.getByRole("switch", { name: "Timer 1" })).not.toBeChecked();
    // Delete asks one time.
    await bot.getByRole("button", { name: "Delete !rules" }).click();
    const confirm = bot.getByRole("group", { name: "Delete !rules?" });
    await confirm.getByRole("button", { name: "Delete" }).click();
    await expect(bot.getByText("No custom commands yet.")).toBeVisible();
    await bot.getByRole("button", { name: "Delete timer 1" }).click();
    await bot.getByRole("group", { name: "Delete timer 1?" }).getByRole("button", { name: "Delete" }).click();
    await expect(bot.getByText("No timers yet.")).toBeVisible();
  } finally {
    await close(owner);
  }
});

test("the owner turns a filter on, picks its action, and adds and deletes a blocked word", async ({ browser }) => {
  const owner = await signedIn(browser, "featureowner", clientIp("chat-bot", 158));
  try {
    const page = await newPage(owner);
    await page.goto("/tools?view=channels");
    await openParts(page);
    const bot = page.getByRole("region", { name: "Chatbot" });
    const filters = bot.getByRole("group", { name: "Automatic filters" });
    // Each filter is off until the owner turns it on.
    for (const name of ["Blocked words", "Links", "The same message 3 times in one minute"])
      await expect(filters.getByRole("switch", { name })).not.toBeChecked();
    await filters.getByRole("switch", { name: "Links" }).check();
    await expect(filters.getByRole("switch", { name: "Links" })).toBeChecked();
    await filters.getByRole("combobox", { name: "Action of the filter Links" }).selectOption("timeout:600");
    await expect(filters.getByRole("combobox", { name: "Action of the filter Links" })).toHaveValue("timeout:600");
    // The list of blocked words shows with its filter.
    await expect(bot.getByRole("group", { name: /^Blocked words/ })).toHaveCount(0);
    await filters.getByRole("switch", { name: "Blocked words" }).check();
    const words = bot.getByRole("group", { name: /^Blocked words/ });
    await expect(words.getByText("No blocked words yet.")).toBeVisible();
    // The list keeps the stored form: lowercase, one space between words.
    await words.getByRole("textbox", { name: "New blocked word or phrase" }).fill("  Bad   WORD ");
    await words.getByRole("button", { name: "Add word" }).click();
    await expect(words.getByText("bad word", { exact: true })).toBeVisible();
    await expect(words.getByText("1 of 50")).toBeVisible();
    // The finished save clears the field. A text from before that would go away with it.
    await expect(words.getByRole("textbox", { name: "New blocked word or phrase" })).toHaveValue("");
    await words.getByRole("textbox", { name: "New blocked word or phrase" }).fill("bad word");
    await words.getByRole("button", { name: "Add word" }).click();
    await expect(page.locator(".sb-toast").last()).toContainText("bad word is on the list already.");
    await page.reload();
    await openParts(page);
    await expect(filters.getByRole("switch", { name: "Links" })).toBeChecked();
    await expect(filters.getByRole("combobox", { name: "Action of the filter Links" })).toHaveValue("timeout:600");
    // Delete asks one time.
    await words.getByRole("button", { name: "Delete bad word" }).click();
    await words.getByRole("group", { name: "Delete bad word?" }).getByRole("button", { name: "Delete" }).click();
    await expect(words.getByText("No blocked words yet.")).toBeVisible();
  } finally {
    await close(owner);
  }
});

test("the panel fits a phone without sideways scroll", async ({ browser }) => {
  const owner = await signedIn(browser, "featureowner", clientIp("chat-bot", 39));
  try {
    const page = await newPage(owner);
    // Lists with long texts: each row must fit the phone too.
    const long = "Thanks for watching! Follow the page and join the poll on the page with a link in the panel below.";
    const settings = JSON.stringify({
      custom: { a1: { name: "a_long_command_name_for_the_test", reply: long } },
      timers: { t1: { message: long, intervalMin: 30 } },
    }).replaceAll("'", "''");
    await runSql("chat-bot-phone", [
      `INSERT INTO chat_bot_settings(streamer_id,settings,updated_at) VALUES (${FEATURE_HOST},'${settings}',${Date.now()});`,
    ]);
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto("/tools?view=channels");
    await openParts(page);
    const bot = page.getByRole("region", { name: "Chatbot" });
    await bot.scrollIntoViewIfNeeded();
    await expect(bot).toBeVisible();
    const box = (await bot.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
    await expect(bot.getByRole("textbox", { name: "Reply of !a_long_command_name_for_the_test" })).toBeVisible();
    for (const field of await bot.locator("input").all()) {
      const place = await field.boundingBox();
      if (place) expect(place.x + place.width).toBeLessThanOrEqual(360);
    }
    const sideways: boolean = await page.evaluate(
      (): boolean => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(sideways).toBe(false);
  } finally {
    await close(owner);
  }
});

/** A Twitch chat message of the activity feed. The channel of the test connection is `mod-twitch`. */
function twitchChat(messageId: string, userId: string, name: string, text: string): Record<string, unknown> {
  return {
    kind: "chat",
    id: `twitch:${messageId}`,
    platform: "twitch",
    channelId: "mod-twitch",
    messageId,
    user: { id: userId, displayName: name },
    text,
    fragments: [{ type: "text", text }],
    badges: [],
    sentAt: null,
    receivedAt: Date.now(),
    live: true,
  };
}

test("the owner deletes, times out and bans in Live chat and in the dock, and sees a refusal", async ({ browser }) => {
  const moderationId: string = randomUUID();
  const now: number = Date.now();
  const scopes = "user:read:chat user:bot channel:bot moderator:manage:chat_messages moderator:manage:banned_users";
  await runSql("chat-bot-moderation-seed", [
    `INSERT INTO channel_connections(id,streamer_id,platform,external_id,display_name,scopes,status,status_code,created_at,updated_at,last_event_at,support_events) VALUES ('${moderationId}',${FEATURE_HOST},'twitch','mod-twitch','Mod Twitch','${scopes}','active',NULL,${now},${now},NULL,1);`,
    `INSERT INTO chat_bot_settings(streamer_id,settings,updated_at) VALUES (${FEATURE_HOST},'{"moderation":{"twitch":true}}',${now});`,
  ]);
  const owner = await signedIn(browser, "featureowner", clientIp("chat-bot", 156));
  let dockPage: Page | null = null;
  try {
    const page = await newPage(owner);
    const messageId: string = randomUUID();
    const events = [
      twitchChat(messageId, "222", "Viewer Two", "buy followers here"),
      twitchChat(randomUUID(), "mod-twitch", "Mod Twitch", "welcome all"),
    ];
    const sockets: WebSocketRoute[] = [];
    await page.routeWebSocket("**/api/activity/**", (socket: WebSocketRoute) => {
      sockets.push(socket);
      socket.send(JSON.stringify({ type: "snapshot", events, replay: true }));
    });
    const sent: Record<string, unknown>[] = [];
    let answer: { status: number; body: Record<string, unknown> } = { status: 200, body: { result: "done" } };
    await page.route("**/api/chat-bot/moderate", async (route) => {
      sent.push(route.request().postDataJSON() as Record<string, unknown>);
      await route.fulfill({ status: answer.status, json: answer.body });
    });
    await page.goto("/tools?view=live");
    const log = page.locator('[data-live-part="chat"]').getByRole("log", { name: "Chat" });
    await expect(log.locator("[data-chat-row]")).toHaveCount(2);
    // The streamer's own message has no moderation button.
    await expect(log.locator("[data-chat-mod-open]")).toHaveCount(1);
    const open = log.getByRole("button", { name: "Moderate the message of Viewer Two" });
    await open.click();
    const bar = log.getByRole("group", { name: "Moderation of the message of Viewer Two" });
    await bar.getByRole("button", { name: "Delete message" }).click();
    await expect(bar).toHaveCount(0);
    expect(sent[0]).toEqual({ platform: "twitch", action: "delete", messageId, userId: "222" });
    // The platform's moderation event removes the message, as for a delete in the platform's own chat.
    sockets[0].send(
      JSON.stringify({
        type: "event",
        event: { kind: "delete", platform: "twitch", messageId, receivedAt: Date.now() },
      }),
    );
    await expect(log.locator("[data-chat-row][data-removed]")).toContainText("message removed by a moderator");
    await expect(log.locator("[data-chat-mod-open]")).toHaveCount(0);

    const second: string = randomUUID();
    sockets[0].send(JSON.stringify({ type: "event", event: twitchChat(second, "333", "Viewer Three", "spam spam") }));
    await log.getByRole("button", { name: "Moderate the message of Viewer Three" }).click();
    const next = log.getByRole("group", { name: "Moderation of the message of Viewer Three" });
    await next.getByRole("combobox", { name: "Length of the timeout" }).selectOption({ label: "1 hour" });
    await next.getByRole("button", { name: "Time out" }).click();
    await expect(next).toHaveCount(0);
    expect(sent[1]).toEqual({
      platform: "twitch",
      action: "timeout",
      messageId: second,
      userId: "333",
      durationSec: 3600,
    });
    // Ban asks one time. The platform refuses: the bar says why and stays open.
    answer = { status: 409, body: { error: "refused", code: "moderation_refused" } };
    await log.getByRole("button", { name: "Moderate the message of Viewer Three" }).click();
    await next.getByRole("button", { name: "Ban" }).click();
    await next.getByRole("group", { name: "Ban Viewer Three on Twitch?" }).getByRole("button", { name: "Ban" }).click();
    await expect(next.getByRole("alert")).toHaveText(
      "The platform refused this action. For example, it does not allow it for a moderator.",
    );
    expect(sent[2]).toEqual({ platform: "twitch", action: "ban", messageId: second, userId: "333" });

    // The real endpoint reads the switches from the database: moderation is off for Kick, so nothing goes out.
    await page.unroute("**/api/chat-bot/moderate");
    const real = await page.evaluate(
      async (body: string): Promise<{ status: number; code: string }> => {
        const response = await fetch("/api/chat-bot/moderate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        });
        return { status: response.status, code: (await response.json<{ code: string }>()).code };
      },
      JSON.stringify({ platform: "kick", action: "delete", messageId, userId: "222" }),
    );
    expect(real).toEqual({ status: 409, code: "moderation_off" });

    // The dock has the same moderation, with the dock key in the header.
    const made = await owner.request.post("/api/dock/key", { data: {} });
    expect(made.status()).toBe(200);
    dockPage = await newPage(browser, {
      viewport: { width: 300, height: 720 },
      extraHTTPHeaders: { "CF-Connecting-IP": `192.0.2.${clientIp("chat-bot", 157)}` },
    });
    await dockPage.routeWebSocket("**/api/activity/**", (socket: WebSocketRoute) => {
      socket.send(JSON.stringify({ type: "snapshot", events, replay: true }));
    });
    const dockSent: { key: string | null; body: Record<string, unknown> }[] = [];
    await dockPage.route("**/api/dock/*/moderate", async (route) => {
      dockSent.push({
        key: route.request().headers()["x-sb-dock-key"] ?? null,
        body: route.request().postDataJSON() as Record<string, unknown>,
      });
      await route.fulfill({ status: 200, json: { result: "done" } });
    });
    const link = new URL(((await made.json()) as { url: string }).url);
    await dockPage.goto(link.toString());
    const dockLog = dockPage.locator('[data-live-part="chat"]').getByRole("log", { name: "Chat" });
    await expect(dockLog.locator("[data-chat-mod-open]")).toHaveCount(1);
    await dockLog.getByRole("button", { name: "Moderate the message of Viewer Two" }).click();
    await dockLog.getByRole("button", { name: "Delete message" }).click();
    await expect(dockLog.locator("[data-chat-mod]")).toHaveCount(0);
    expect(dockSent).toEqual([
      { key: link.searchParams.get("key"), body: { platform: "twitch", action: "delete", messageId, userId: "222" } },
    ]);
  } finally {
    if (dockPage) await close(dockPage);
    await close(owner);
    await runSql("chat-bot-moderation-cleanup", [
      `DELETE FROM channel_connections WHERE id='${moderationId}';`,
      `DELETE FROM dock_keys WHERE streamer_id=${FEATURE_HOST};`,
    ]);
  }
});
