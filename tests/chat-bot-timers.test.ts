import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quotaDay, type ActivityChat, type ActivityPlatform } from "../app/lib/activity";
import { YOUTUBE_REPLY_POOL } from "../app/server/channel-ingest-limits";
import { POST_SCOPES, TIMER_MESSAGES_MIN } from "../app/lib/chat-bot";
import type { ChannelIngest } from "../app/server/channel-ingest";
import { tokenStatement } from "../app/server/channel-tokens.server";
import { CONFIG_TTL_MS, RATE_LIMIT_WAIT_MS, TIMER_MARKS_KEY } from "../app/server/chat-bot-host";
import { READ_SCOPES, day, page, useChatBotHarness, type SettingsInput } from "./helpers/chat-bot";

vi.mock("cloudflare:workers", () => import("./helpers/room"));

/** The timers of the chatbot (docs/chat-bot.md#timers): when they post, where, and what stops them. */

const h = useChatBotHarness();
const { chat, state, posts, postText, addConnection, saveSettings } = h;

/** Delivers messages on their own platform and waits for the posts. */
const deliver = (events: ActivityChat[], platform: ActivityPlatform = events[0].platform): Promise<void> =>
  h.deliver(events, platform);
const MINUTE = 60_000;

beforeEach((): void => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-11-30T12:00:00Z") });
});

afterEach((): void => {
  vi.useRealTimers();
});

const POST_SCOPE: Record<ActivityPlatform, string[]> = {
  twitch: [...READ_SCOPES.twitch, ...POST_SCOPES.twitch],
  youtube: [...READ_SCOPES.youtube, ...POST_SCOPES.youtube],
  kick: [...READ_SCOPES.kick, ...POST_SCOPES.kick],
  instagram: READ_SCOPES.instagram,
};

/** Posting on the platforms, with one timer every 5 minutes. */
async function timer(platforms: ActivityPlatform[], settings: SettingsInput = {}): Promise<void> {
  for (const platform of platforms) await addConnection(platform, POST_SCOPE[platform]);
  const response = await saveSettings({
    platforms: Object.fromEntries(platforms.map((platform: ActivityPlatform) => [platform, true])),
    timers: { t1: { message: "Follow the page for the next stream", intervalMin: 5 } },
    ...settings,
  });
  expect(response.status).toBe(200);
  await state().drain();
}

/** `count` live messages of viewers on one platform. */
function viewers(count: number, platform: ActivityPlatform = "kick", user = "viewer"): ActivityChat[] {
  return Array.from({ length: count }, (_, index: number) =>
    chat(`hello ${index}`, { platform, user: `${user}-${index}` }),
  );
}

function room(): ChannelIngest {
  return h.ingest.entry(page).room;
}

/** Delivers without waiting for the posts, which a held refresh keeps waiting. */
async function send(events: ActivityChat[], platform: ActivityPlatform = "kick"): Promise<void> {
  const response = await h.ingest
    .get(h.ingest.idFromName(page))
    .fetch(`https://channel-ingest.internal/event?${new URLSearchParams({ streamerId: page, platform })}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deliveryId: crypto.randomUUID(), channelId: events[0].channelId, events }),
    });
  expect(response.status).toBeLessThan(300);
}

/** The next token refresh of Kick waits until the returned function runs. */
async function holdRefresh(): Promise<() => void> {
  await h.env.DB.batch([
    await tokenStatement(
      h.env,
      "conn-kick",
      "kick",
      { accessToken: "kick-old-access", refreshToken: "kick-stored-refresh", expiresAt: Date.now() - 1_000 },
      100,
    ),
  ]);
  let release = (): void => undefined;
  const held = new Promise<void>((resolve): void => {
    release = resolve;
  });
  h.fake.duringRefresh = (): Promise<void> => held;
  return release;
}

/** Starts the timers with one message, then waits until the first timer is due. */
async function dueTimer(): Promise<void> {
  await deliver(viewers(1));
  vi.advanceTimersByTime(5 * MINUTE);
}

describe("the timers", (): void => {
  it("post after their interval and after 10 messages of viewers, on each platform where posting is on", async (): Promise<void> => {
    await timer(["twitch", "kick"]);
    await deliver(viewers(1, "twitch"));
    await deliver(viewers(1));
    // A new timer waits one interval first.
    await deliver(viewers(TIMER_MESSAGES_MIN));
    expect(posts()).toHaveLength(0);
    vi.advanceTimersByTime(5 * MINUTE);
    // Twitch had one message: its timer waits. Kick had more than 10.
    await deliver(viewers(1));
    expect(posts()).toHaveLength(1);
    expect(posts()[0].call.url.hostname).toBe("api.kick.com");
    expect(postText(0)).toBe("Follow the page for the next stream");
    expect(posts()[0].body).not.toHaveProperty("reply_to_message_id");
    await deliver(viewers(TIMER_MESSAGES_MIN, "twitch"));
    expect(posts()).toHaveLength(2);
    expect(posts()[1].call.url.hostname).toBe("api.twitch.tv");
    // The interval and the count start again after each post.
    await deliver(viewers(TIMER_MESSAGES_MIN));
    expect(posts()).toHaveLength(2);
  });

  it("counts no message of the streamer, also not the posts of the bot", async (): Promise<void> => {
    await timer(["kick"]);
    await dueTimer();
    // The streamer is the user with the id of the channel.
    await deliver(
      Array.from({ length: 12 }, (_, index: number) => chat(`mine ${index}`, { platform: "kick", user: "111" })),
    );
    expect(posts()).toHaveLength(0);
    await deliver(viewers(TIMER_MESSAGES_MIN - 1));
    expect(posts()).toHaveLength(0);
    await deliver(viewers(1, "kick", "late"));
    expect(posts()).toHaveLength(1);
  });

  it("posts from the alarm when chat already had its messages, and sets the alarm to the next timer", async (): Promise<void> => {
    await timer(["kick"]);
    const start: number = Date.now();
    await deliver(viewers(1));
    expect(await state().storage.getAlarm()).toBeLessThanOrEqual(start + 5 * MINUTE);
    await deliver(viewers(TIMER_MESSAGES_MIN));
    vi.advanceTimersByTime(5 * MINUTE);
    await room().alarm();
    await state().drain();
    expect(posts()).toHaveLength(1);
    expect(await state().storage.getAlarm()).toBeLessThanOrEqual(Date.now() + 5 * MINUTE);
    expect(await state().storage.get(TIMER_MARKS_KEY)).toEqual({ "t1:kick": Date.now() });
  });

  it("sets the alarm to the next timer again after an alarm for other work", async (): Promise<void> => {
    await timer(["kick"]);
    const due: number = Date.now() + 5 * MINUTE;
    // The first message starts the timer. The next 10 count for its first post.
    await deliver(viewers(1));
    await deliver(viewers(TIMER_MESSAGES_MIN));
    // The cleanup of the object fires first and sets its own later alarm.
    vi.advanceTimersByTime(MINUTE);
    await room().alarm();
    expect(await state().storage.getAlarm()).toBeLessThanOrEqual(due);
    vi.advanceTimersByTime(4 * MINUTE);
    await room().alarm();
    await state().drain();
    expect(posts()).toHaveLength(1);
  });

  it("keeps the time of the last post when the object starts again, and counts messages from the start", async (): Promise<void> => {
    await timer(["kick"]);
    await dueTimer();
    await deliver(viewers(TIMER_MESSAGES_MIN));
    expect(posts()).toHaveLength(1);
    h.ingest.restart(page);
    // Four minutes after the last post: the interval did not pass. The messages count from the start of the object.
    vi.advanceTimersByTime(4 * MINUTE);
    await deliver(viewers(TIMER_MESSAGES_MIN - 1));
    expect(posts()).toHaveLength(1);
    vi.advanceTimersByTime(MINUTE);
    await deliver(viewers(1, "kick", "late"));
    expect(posts()).toHaveLength(2);
  });

  it("counts the first messages after the object starts again", async (): Promise<void> => {
    await timer(["kick"]);
    await dueTimer();
    await deliver(viewers(TIMER_MESSAGES_MIN));
    expect(posts()).toHaveLength(1);
    vi.advanceTimersByTime(5 * MINUTE);
    h.ingest.restart(page);
    // The timer is due. The first batch after the start has the 10 messages, so the timer posts.
    await deliver(viewers(TIMER_MESSAGES_MIN));
    expect(posts()).toHaveLength(2);
  });

  it("waits one full interval after the owner turns a timer off and on again", async (): Promise<void> => {
    await timer(["kick"]);
    await dueTimer();
    await deliver(viewers(TIMER_MESSAGES_MIN));
    expect(posts()).toHaveLength(1);
    vi.advanceTimersByTime(5 * MINUTE);
    // Off and on again, with no message and no alarm between: the old mark must not count.
    expect((await saveSettings({ timers: { t1: { enabled: false } } })).status).toBe(200);
    expect((await saveSettings({ timers: { t1: { enabled: true } } })).status).toBe(200);
    await state().drain();
    await deliver(viewers(TIMER_MESSAGES_MIN));
    expect(posts()).toHaveLength(1);
    vi.advanceTimersByTime(5 * MINUTE);
    await deliver(viewers(TIMER_MESSAGES_MIN));
    expect(posts()).toHaveLength(2);
  });

  it("posts on YouTube only when the owner turns timers on there", async (): Promise<void> => {
    await timer(["youtube"]);
    await state().storage.put("youtube", {
      liveChatId: "chat-1",
      pageToken: null,
      backoffMs: 0,
      nextPollAt: Date.now() + day,
      nameAt: Date.now(),
      live: true,
    });
    await deliver(viewers(1, "youtube"), "youtube");
    vi.advanceTimersByTime(5 * MINUTE);
    await deliver(viewers(TIMER_MESSAGES_MIN, "youtube"), "youtube");
    expect(posts()).toHaveLength(0);
    expect((await saveSettings({ timersOnYoutube: true })).status).toBe(200);
    await state().drain();
    await deliver(viewers(1, "youtube"), "youtube");
    vi.advanceTimersByTime(5 * MINUTE);
    await deliver(viewers(TIMER_MESSAGES_MIN, "youtube"), "youtube");
    expect(posts()).toHaveLength(1);
    expect(posts()[0].body).toMatchObject({ snippet: { liveChatId: "chat-1" } });
  });

  it("posts on YouTube when the answers used up their part of the budget", async (): Promise<void> => {
    await timer(["youtube"], { timersOnYoutube: true });
    await state().storage.put("youtube", {
      liveChatId: "chat-1",
      pageToken: null,
      backoffMs: 0,
      nextPollAt: Date.now() + day,
      nameAt: Date.now(),
      live: true,
    });
    const { day: quota, resetAt } = quotaDay(Date.now());
    await h.env.DB.prepare("INSERT OR REPLACE INTO app_rate_limits (key,count,window_start) VALUES (?,?,?)")
      .bind(`youtube-pool:reply:${quota}:${page}`, YOUTUBE_REPLY_POOL.pageBudget, resetAt)
      .run();
    await deliver(viewers(1, "youtube"), "youtube");
    vi.advanceTimersByTime(5 * MINUTE);
    await deliver(viewers(TIMER_MESSAGES_MIN, "youtube"), "youtube");
    expect(posts()).toHaveLength(1);
  });

  it("posts nothing on a platform with posting off, and nothing for a timer that is off", async (): Promise<void> => {
    await timer(["kick"], { platforms: { kick: false } });
    await dueTimer();
    await deliver(viewers(TIMER_MESSAGES_MIN));
    expect(posts()).toHaveLength(0);
    expect((await saveSettings({ platforms: { kick: true }, timers: { t1: { enabled: false } } })).status).toBe(200);
    await state().drain();
    await dueTimer();
    await deliver(viewers(TIMER_MESSAGES_MIN));
    expect(posts()).toHaveLength(0);
  });

  it("sends no post that waited while the owner turned the timer off or changed it", async (): Promise<void> => {
    await timer(["kick"]);
    await dueTimer();
    let release: () => void = await holdRefresh();
    await send(viewers(TIMER_MESSAGES_MIN));
    expect((await saveSettings({ timers: { t1: { enabled: false } } })).status).toBe(200);
    release();
    await state().drain();
    expect(posts()).toHaveLength(0);
    expect((await saveSettings({ timers: { t1: { enabled: true } } })).status).toBe(200);
    await state().drain();
    await dueTimer();
    release = await holdRefresh();
    await send(viewers(TIMER_MESSAGES_MIN));
    expect((await saveSettings({ timers: { t1: { message: "A new message" } } })).status).toBe(200);
    release();
    await state().drain();
    expect(posts()).toHaveLength(0);
  });

  it("sends no post that waited while the owner turned the timer off and on again", async (): Promise<void> => {
    await timer(["kick"]);
    await dueTimer();
    const release: () => void = await holdRefresh();
    await send(viewers(TIMER_MESSAGES_MIN));
    // The post waits for the token refresh. The owner turns the timer off and on: it starts again.
    expect((await saveSettings({ timers: { t1: { enabled: false } } })).status).toBe(200);
    expect((await saveSettings({ timers: { t1: { enabled: true } } })).status).toBe(200);
    release();
    await state().drain();
    expect(posts()).toHaveLength(0);
  });

  it("sends no post that waited while the owner made the interval of the timer longer", async (): Promise<void> => {
    await timer(["kick"]);
    await dueTimer();
    const release: () => void = await holdRefresh();
    await send(viewers(TIMER_MESSAGES_MIN));
    // Five minutes passed, but the timer now waits an hour: the waiting post would be too early.
    expect((await saveSettings({ timers: { t1: { intervalMin: 60 } } })).status).toBe(200);
    release();
    await state().drain();
    expect(posts()).toHaveLength(0);
  });

  it("starts the interval and the count of a timer at its real send, also after a long wait", async (): Promise<void> => {
    await timer(["kick"]);
    await dueTimer();
    const release: () => void = await holdRefresh();
    // The post is queued at minute 5 and waits for a token refresh until minute 9. Chat goes on meanwhile.
    await send(viewers(TIMER_MESSAGES_MIN));
    vi.advanceTimersByTime(4 * MINUTE);
    await send(viewers(TIMER_MESSAGES_MIN, "kick", "waiting"));
    release();
    await state().drain();
    expect(posts()).toHaveLength(1);
    // Minute 10: five minutes after the queue, but one minute after the real send, and no message since then.
    vi.advanceTimersByTime(MINUTE);
    await deliver(viewers(1, "kick", "after"));
    expect(posts()).toHaveLength(1);
    // Minute 14: the interval from the real send passed, and 10 messages came after it.
    vi.advanceTimersByTime(4 * MINUTE);
    await deliver(viewers(TIMER_MESSAGES_MIN, "kick", "later"));
    expect(posts()).toHaveLength(2);
  });

  it("plans the timers again when its copy of the settings expires, also without a notice", async (): Promise<void> => {
    await timer(["kick"], { timers: {} });
    // No timer: the plan has no next timer.
    await deliver(viewers(1));
    // A save whose notice to the object failed: the row changes, and the object hears nothing.
    const row = await h.env.DB.prepare("SELECT settings FROM chat_bot_settings WHERE streamer_id=?")
      .bind(page)
      .first<{ settings: string }>();
    const stored = JSON.parse(row?.settings ?? "{}") as Record<string, unknown>;
    stored.timers = { t1: { message: "Follow the page", intervalMin: 5, enabled: true, startedAt: Date.now() } };
    await h.env.DB.prepare("UPDATE chat_bot_settings SET settings=? WHERE streamer_id=?")
      .bind(JSON.stringify(stored), page)
      .run();
    vi.advanceTimersByTime(CONFIG_TTL_MS + 1);
    await deliver(viewers(1));
    vi.advanceTimersByTime(5 * MINUTE);
    await deliver(viewers(TIMER_MESSAGES_MIN));
    expect(posts()).toHaveLength(1);
  });

  it("sends no post that waited while an admin suspended the page", async (): Promise<void> => {
    await timer(["kick"]);
    await dueTimer();
    const release: () => void = await holdRefresh();
    await send(viewers(TIMER_MESSAGES_MIN));
    await h.env.DB.prepare("UPDATE streamers SET status='suspended' WHERE id=?").bind(page).run();
    const query = new URLSearchParams({ streamerId: page, platform: "kick" });
    const changed = await h.ingest
      .get(h.ingest.idFromName(page))
      .fetch(`https://channel-ingest.internal/page-status?${query}`, { method: "POST" });
    expect(changed.status).toBeLessThan(300);
    release();
    await state().drain();
    expect(posts()).toHaveLength(0);
  });

  it("sends no waiting timer post while the platform asks to wait after a 429", async (): Promise<void> => {
    await timer(["kick"], {
      timers: {
        t1: { message: "Follow the page", intervalMin: 5 },
        t2: { message: "Join the poll", intervalMin: 5 },
      },
    });
    vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    await dueTimer();
    h.fake.chatPostStatus = 429;
    await deliver(viewers(TIMER_MESSAGES_MIN));
    // Both timers were due. The first post got a 429: the second one waits its turn and is not sent.
    expect(posts()).toHaveLength(1);
    h.fake.chatPostStatus = 200;
    vi.advanceTimersByTime(RATE_LIMIT_WAIT_MS + 5 * MINUTE);
    await deliver(viewers(TIMER_MESSAGES_MIN));
    expect(posts()).toHaveLength(3);
  });
});
