import { beforeEach, describe, expect, it, vi } from "vitest";
import { MODERATION_SCOPES, POST_SCOPES } from "../app/lib/chat-bot";
import { chatModerationSchema, type ChatModeration } from "../app/lib/chat-moderation";
import { quotaDay, type ActivityPlatform } from "../app/lib/activity";
import { YOUTUBE_LOW_BUDGET_SHARE, YOUTUBE_PAGE_DAILY_BUDGET } from "../app/server/channel-ingest-limits";
import { tokenStatement } from "../app/server/channel-tokens.server";
import { RATE_LIMIT_WAIT_MS } from "../app/server/chat-bot-host";
import type { ProviderCall } from "./helpers/channels";
import { READ_SCOPES, day, page, useChatBotHarness } from "./helpers/chat-bot";

vi.mock("cloudflare:workers", () => import("./helpers/room"));

/** Moderation in Live chat (issue #1044, docs/chat-bot.md#moderation): delete, time out and ban as the owner. */

const h = useChatBotHarness();
const { call, state, addConnection, saveSettings, channelList, startConnect, callback } = h;

beforeEach(async (): Promise<void> => {
  await h.env.DB.prepare("DELETE FROM moderation_actions").run();
});

const VIEWER_YOUTUBE = "UCviewerviewerviewer0001";
const MESSAGE = "8c9d7a10-0000-4000-8000-000000000001";

function request(platform: ActivityPlatform, more: Partial<ChatModeration> = {}): Record<string, unknown> {
  return {
    platform,
    action: "delete",
    messageId: platform === "youtube" ? "LCC.Cg8KDQoLabc-def_1" : MESSAGE,
    userId: platform === "youtube" ? VIEWER_YOUTUBE : "222",
    ...more,
  };
}

function moderate(body: Record<string, unknown>, user = "owner"): Promise<Response> {
  return call("POST", "chat-bot/moderate", { user, body });
}

/** The moderation calls that reached the platforms. */
function calls(): ProviderCall[] {
  return h.fake.calls.filter(
    (item: ProviderCall): boolean =>
      /helix\/moderation|public\/v1\/chat\/|public\/v1\/moderation|liveChat\/bans/.test(item.url.pathname) ||
      (item.method === "DELETE" && item.url.pathname.endsWith("liveChat/messages")),
  );
}

async function code(response: Response): Promise<string | undefined> {
  return (await response.json<{ code?: string }>()).code;
}

/** A connection with the scopes of reading and moderation, and moderation on for the platform. */
async function moderating(platform: ActivityPlatform): Promise<void> {
  await addConnection(platform, [...READ_SCOPES[platform], ...MODERATION_SCOPES[platform]]);
  const response = await saveSettings({
    moderation: { twitch: platform === "twitch", youtube: platform === "youtube", kick: platform === "kick" },
  });
  expect(response.status).toBe(200);
  await state().drain();
}

async function youtubeLive(): Promise<void> {
  await state().storage.put("youtube", {
    liveChatId: "chat-1",
    pageToken: null,
    backoffMs: 0,
    nextPollAt: Date.now() + day,
    nameAt: Date.now(),
    live: true,
  });
}

/** The audit rows of chat moderation. Other rows (for example of a new dock key) are not these. */
async function audits(): Promise<{ action: string; metadata: string | null; reason: string; note: string }[]> {
  const { results } = await h.env.DB.prepare(
    `SELECT action, metadata, reason, note FROM moderation_actions
      WHERE streamer_id=? AND action IN ('chat_delete','chat_timeout','chat_ban') ORDER BY created_at, rowid`,
  )
    .bind(page)
    .all<{ action: string; metadata: string | null; reason: string; note: string }>();
  return results;
}

describe("the moderation request", (): void => {
  it("takes the fixed timeout lengths only, and ids in the form of each platform", (): void => {
    const ok = (value: Record<string, unknown>): boolean => chatModerationSchema.safeParse(value).success;
    expect(ok(request("twitch"))).toBe(true);
    expect(ok(request("youtube", { action: "ban" }))).toBe(true);
    for (const durationSec of [60, 600, 3600, 86_400])
      expect(ok(request("kick", { action: "timeout", durationSec } as Partial<ChatModeration>))).toBe(true);
    expect(ok(request("kick", { action: "timeout", durationSec: 120 } as unknown as Partial<ChatModeration>))).toBe(
      false,
    );
    expect(ok(request("kick", { action: "timeout" }))).toBe(false);
    // A delete and a ban have no length.
    expect(ok({ ...request("twitch", { action: "ban" }), durationSec: 600 })).toBe(false);
    expect(ok(request("twitch", { userId: "viewer-1" }))).toBe(false);
    expect(ok(request("youtube", { userId: "222" }))).toBe(false);
    expect(ok(request("twitch", { messageId: "a/b" }))).toBe(false);
    expect(ok(request("twitch", { messageId: "x".repeat(129) }))).toBe(false);
    expect(ok({ ...request("twitch"), reason: "spam" })).toBe(false);
  });
});

describe("POST /api/chat-bot/moderate", (): void => {
  it("is for the owner of a page, and refuses a body that is not a moderation", async (): Promise<void> => {
    expect((await call("POST", "chat-bot/moderate", { body: request("twitch") })).status).toBe(401);
    expect((await moderate(request("twitch"), "viewer")).status).toBe(404);
    expect((await moderate({ ...request("twitch"), action: "unban" })).status).toBe(400);
    expect(calls()).toHaveLength(0);
  });

  it("deletes a Twitch message, and times out and bans its sender, as the broadcaster", async (): Promise<void> => {
    await moderating("twitch");
    expect((await moderate(request("twitch"))).status).toBe(200);
    expect((await moderate(request("twitch", { action: "timeout", durationSec: 600 }))).status).toBe(200);
    expect((await moderate(request("twitch", { action: "ban" }))).status).toBe(200);
    const [deleted, timeout, ban] = calls();
    expect(deleted.method).toBe("DELETE");
    expect(`${deleted.url.origin}${deleted.url.pathname}`).toBe("https://api.twitch.tv/helix/moderation/chat");
    expect(Object.fromEntries(deleted.url.searchParams)).toEqual({
      broadcaster_id: "111",
      moderator_id: "111",
      message_id: MESSAGE,
    });
    expect(deleted.headers.get("Authorization")).toBe("Bearer twitch-stored-access");
    expect(deleted.headers.get("Client-Id")).toBe("twitch-client");
    expect(timeout.url.pathname).toBe("/helix/moderation/bans");
    expect(Object.fromEntries(timeout.url.searchParams)).toEqual({ broadcaster_id: "111", moderator_id: "111" });
    expect(JSON.parse(timeout.body)).toEqual({ data: { user_id: "222", duration: 600 } });
    // A ban has no length, and no call sends a reason.
    expect(JSON.parse(ban.body)).toEqual({ data: { user_id: "222" } });
  });

  it("deletes a Kick message, and times out in minutes and bans on Kick", async (): Promise<void> => {
    await moderating("kick");
    expect((await moderate(request("kick"))).status).toBe(200);
    expect((await moderate(request("kick", { action: "timeout", durationSec: 60 }))).status).toBe(200);
    expect((await moderate(request("kick", { action: "ban" }))).status).toBe(200);
    const [deleted, timeout, ban] = calls();
    expect(deleted.method).toBe("DELETE");
    expect(deleted.url.toString()).toBe(`https://api.kick.com/public/v1/chat/${MESSAGE}`);
    expect(timeout.url.toString()).toBe("https://api.kick.com/public/v1/moderation/bans");
    expect(JSON.parse(timeout.body)).toEqual({ broadcaster_user_id: 111, user_id: 222, duration: 1 });
    expect(JSON.parse(ban.body)).toEqual({ broadcaster_user_id: 111, user_id: 222 });
  });

  it("removes a deleted Kick message from the feed itself, as Kick sends no event for a delete", async (): Promise<void> => {
    await moderating("kick");
    const feed = (): string[] =>
      state()
        .storage.sql.exec<{ message_id: string }>("SELECT message_id FROM events WHERE platform='kick'")
        .toArray()
        .map((row: { message_id: string }): string => row.message_id);
    await h.deliver([h.chat("hello", { id: MESSAGE, user: "222", platform: "kick" })], "kick");
    expect(feed()).toEqual([MESSAGE]);
    expect((await moderate(request("kick"))).status).toBe(200);
    await state().drain();
    expect(feed()).toEqual([]);
    // A late copy of the deleted message never enters again.
    await h.deliver([h.chat("hello", { id: MESSAGE, user: "222", platform: "kick" })], "kick");
    expect(feed()).toEqual([]);
  });

  it("deletes a YouTube message and bans in the live chat, and spends 20 and 200 units", async (): Promise<void> => {
    await moderating("youtube");
    await youtubeLive();
    expect((await moderate(request("youtube"))).status).toBe(200);
    expect((await moderate(request("youtube", { action: "timeout", durationSec: 3600 }))).status).toBe(200);
    expect((await moderate(request("youtube", { action: "ban" }))).status).toBe(200);
    const [deleted, timeout, ban] = calls();
    expect(deleted.method).toBe("DELETE");
    expect(deleted.url.toString()).toBe(
      "https://www.googleapis.com/youtube/v3/liveChat/messages?id=LCC.Cg8KDQoLabc-def_1",
    );
    expect(timeout.url.toString()).toBe("https://www.googleapis.com/youtube/v3/liveChat/bans?part=snippet");
    expect(JSON.parse(timeout.body)).toEqual({
      snippet: {
        liveChatId: "chat-1",
        type: "temporary",
        bannedUserDetails: { channelId: VIEWER_YOUTUBE },
        banDurationSeconds: 3600,
      },
    });
    expect(JSON.parse(ban.body)).toEqual({
      snippet: { liveChatId: "chat-1", type: "permanent", bannedUserDetails: { channelId: VIEWER_YOUTUBE } },
    });
    const { day: quota } = quotaDay(Date.now());
    const row = await h.env.DB.prepare("SELECT count FROM app_rate_limits WHERE key=?")
      .bind(`youtube-quota:${quota}:${page}`)
      .first<{ count: number }>();
    expect(row?.count).toBe(20 + 200 + 200);
  });

  it("writes an audit row with the platform, the action and the length, and no message, viewer or token", async (): Promise<void> => {
    await moderating("twitch");
    expect((await moderate(request("twitch", { action: "timeout", durationSec: 86_400 }))).status).toBe(200);
    const dock = await call("POST", "dock/key", { user: "owner", body: {} });
    const key: string = new URL((await dock.json<{ url: string }>()).url).searchParams.get("key") ?? "";
    const fromDock = await call("POST", "dock/host_page/moderate", {
      body: request("twitch"),
      headers: { "X-SB-Dock-Key": key },
    });
    expect(fromDock.status).toBe(200);
    const rows = await audits();
    expect(rows.map((row) => row.action)).toEqual(["chat_timeout", "chat_delete"]);
    expect(JSON.parse(rows[0].metadata ?? "null")).toEqual({
      platform: "twitch",
      source: "tools",
      durationSec: 86_400,
    });
    expect(JSON.parse(rows[1].metadata ?? "null")).toEqual({ platform: "twitch", source: "dock" });
    const text: string = JSON.stringify(rows);
    for (const secret of ["222", MESSAGE, "twitch-stored-access"]) expect(text).not.toContain(secret);
  });

  it("puts the moderation in the export as an action of the owner, not as a moderation of the page", async (): Promise<void> => {
    await moderating("twitch");
    expect((await moderate(request("twitch", { action: "ban" }))).status).toBe(200);
    const response = await call("GET", "account/export", { user: "owner" });
    expect(response.status).toBe(200);
    const data = await response.json<{
      streamerPage: { moderation: { action: string }[] } | null;
      moderationActions: { action: string; targetKind: string }[];
    }>();
    expect(data.moderationActions.map((row) => row.action)).toContain("chat_ban");
    expect(data.streamerPage?.moderation).toEqual([]);
  });

  it("does nothing while moderation is off, also when the authorization allows it", async (): Promise<void> => {
    await addConnection("twitch", [...READ_SCOPES.twitch, ...MODERATION_SCOPES.twitch]);
    const response = await moderate(request("twitch"));
    expect(response.status).toBe(409);
    expect(await code(response)).toBe("moderation_off");
    // The switch turned off after a moderation: the next one stops at once, without the copy of the settings.
    expect((await saveSettings({ moderation: { twitch: true } })).status).toBe(200);
    expect((await moderate(request("twitch"))).status).toBe(200);
    await h.env.DB.prepare("UPDATE chat_bot_settings SET settings=? WHERE streamer_id=?")
      .bind(JSON.stringify({ moderation: { twitch: false } }), page)
      .run();
    expect(await code(await moderate(request("twitch")))).toBe("moderation_off");
    expect(calls()).toHaveLength(1);
  });

  it("asks for a reconnect when the authorization has no moderation scopes", async (): Promise<void> => {
    // The scopes of posting are not those of moderation.
    await addConnection("kick", [...READ_SCOPES.kick, ...POST_SCOPES.kick, "moderation:ban"]);
    expect((await saveSettings({ moderation: { kick: true } })).status).toBe(200);
    const response = await moderate(request("kick"));
    expect(response.status).toBe(409);
    expect(await code(response)).toBe("moderation_reconnect");
    expect(calls()).toHaveLength(0);
  });

  it("asks for a reconnect when the connection needs a new authorization", async (): Promise<void> => {
    await moderating("twitch");
    await h.env.DB.prepare("UPDATE channel_connections SET status='needs_reauth' WHERE id='conn-twitch'").run();
    await state().drain();
    const stub = h.ingest.get(h.ingest.idFromName(page));
    await stub.fetch(
      `https://channel-ingest.internal/status?${new URLSearchParams({ streamerId: page, platform: "twitch" })}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "needs_reauth", code: "authorization_revoked" }),
      },
    );
    expect(await code(await moderate(request("twitch")))).toBe("moderation_reconnect");
    expect(calls()).toHaveLength(0);
  });

  it("refuses a moderation of the streamer's own messages before any call", async (): Promise<void> => {
    await moderating("twitch");
    const response = await moderate(request("twitch", { userId: "111", action: "ban" }));
    expect(response.status).toBe(400);
    expect(await code(response)).toBe("moderation_own");
    expect(calls()).toHaveLength(0);
  });

  it("stops YouTube moderation at 80% of a budget, and spends nothing for a refused one", async (): Promise<void> => {
    await moderating("youtube");
    await youtubeLive();
    expect((await channelList()).youtube).toBe("off");
    const list = await call("GET", "channels", { user: "owner" });
    const { channels } = await list.json<{ channels: { platform: string; moderation: string }[] }>();
    expect(channels.find((item) => item.platform === "youtube")?.moderation).toBe("ready");
    const { day: quota, resetAt } = quotaDay(Date.now());
    const key = `youtube-quota:${quota}:${page}`;
    // A ban costs 200 units: 199 below the line is too little for it, but enough for a delete.
    await h.env.DB.prepare("INSERT INTO app_rate_limits (key,count,window_start) VALUES (?,?,?)")
      .bind(key, YOUTUBE_PAGE_DAILY_BUDGET * YOUTUBE_LOW_BUDGET_SHARE - 199, resetAt)
      .run();
    const refused = await moderate(request("youtube", { action: "ban" }));
    expect(refused.status).toBe(409);
    expect(await code(refused)).toBe("moderation_paused");
    expect(calls()).toHaveLength(0);
    const row = await h.env.DB.prepare("SELECT count FROM app_rate_limits WHERE key=?")
      .bind(key)
      .first<{ count: number }>();
    expect(row?.count).toBe(YOUTUBE_PAGE_DAILY_BUDGET * YOUTUBE_LOW_BUDGET_SHARE - 199);
    expect((await moderate(request("youtube"))).status).toBe(200);
    expect(calls()).toHaveLength(1);
  });

  it("needs the live chat of a YouTube stream for a timeout or a ban", async (): Promise<void> => {
    await moderating("youtube");
    expect(await code(await moderate(request("youtube", { action: "ban" })))).toBe("moderation_no_chat");
    expect(calls()).toHaveLength(0);
  });

  it("waits after a 429, for moderation as for posts", async (): Promise<void> => {
    await moderating("twitch");
    vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    h.fake.moderationStatus = 429;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      expect(await code(await moderate(request("twitch")))).toBe("moderation_rate");
      h.fake.moderationStatus = null;
      vi.advanceTimersByTime(RATE_LIMIT_WAIT_MS - 1_000);
      expect(await code(await moderate(request("twitch")))).toBe("moderation_rate");
      expect(calls()).toHaveLength(1);
      vi.advanceTimersByTime(2_000);
      expect((await moderate(request("twitch"))).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks the connection for a new authorization after a 401", async (): Promise<void> => {
    await moderating("twitch");
    vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    h.fake.moderationStatus = 401;
    expect(await code(await moderate(request("twitch")))).toBe("moderation_reconnect");
    const row = await h.env.DB.prepare("SELECT status FROM channel_connections WHERE id='conn-twitch'").first<{
      status: string;
    }>();
    expect(row?.status).toBe("needs_reauth");
  });

  it("keeps the authorization after a refusal of one action, and says so", async (): Promise<void> => {
    await moderating("youtube");
    await youtubeLive();
    vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    h.fake.moderationStatus = 403;
    const refused = await moderate(request("youtube", { action: "ban" }));
    expect(refused.status).toBe(409);
    expect(await code(refused)).toBe("moderation_refused");
    h.fake.moderationStatus = 404;
    expect(await code(await moderate(request("youtube")))).toBe("moderation_gone");
    const row = await h.env.DB.prepare("SELECT status, scopes FROM channel_connections WHERE id='conn-youtube'").first<{
      status: string;
      scopes: string;
    }>();
    expect(row?.status).toBe("active");
    expect(row?.scopes).toContain("youtube.force-ssl");
    expect(await audits()).toHaveLength(0);
  });

  it("stops before the call when an admin suspends the page while the token refreshes", async (): Promise<void> => {
    await moderating("kick");
    await h.env.DB.batch([
      await tokenStatement(
        h.env,
        "conn-kick",
        "kick",
        { accessToken: "kick-old-access", refreshToken: "kick-stored-refresh", expiresAt: Date.now() - 1_000 },
        100,
      ),
    ]);
    const stub = h.ingest.get(h.ingest.idFromName(page));
    h.fake.duringRefresh = async (): Promise<void> => {
      await h.env.DB.prepare("UPDATE streamers SET status='suspended' WHERE id=?").bind(page).run();
      await stub.fetch(`https://channel-ingest.internal/page-status?${new URLSearchParams({ streamerId: page })}`, {
        method: "POST",
      });
    };
    const response = await stub.fetch(
      `https://channel-ingest.internal/chat-moderate?${new URLSearchParams({ streamerId: page })}`,
      { method: "POST", body: JSON.stringify(request("kick", { action: "ban" })) },
    );
    expect(await response.json()).toEqual({ result: "unavailable" });
    expect(calls()).toHaveLength(0);
  });

  it("stops before the call when the connection loses its authorization while the token refreshes", async (): Promise<void> => {
    await moderating("kick");
    await h.env.DB.batch([
      await tokenStatement(
        h.env,
        "conn-kick",
        "kick",
        { accessToken: "kick-old-access", refreshToken: "kick-stored-refresh", expiresAt: Date.now() - 1_000 },
        100,
      ),
    ]);
    const stub = h.ingest.get(h.ingest.idFromName(page));
    const query = new URLSearchParams({ streamerId: page, platform: "kick" });
    h.fake.duringRefresh = async (): Promise<void> => {
      await h.env.DB.prepare("UPDATE channel_connections SET status='needs_reauth' WHERE id='conn-kick'").run();
      await stub.fetch(`https://channel-ingest.internal/status?${query}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "needs_reauth", code: "authorization_revoked" }),
      });
    };
    const response = await stub.fetch(`https://channel-ingest.internal/chat-moderate?${query}`, {
      method: "POST",
      body: JSON.stringify(request("kick")),
    });
    expect(await response.json()).toEqual({ result: "reconnect" });
    expect(calls()).toHaveLength(0);
  });

  it("is not available in the test deployment", async (): Promise<void> => {
    await moderating("twitch");
    h.env.APP_ENV = "test";
    const response = await moderate(request("twitch"));
    expect(response.status).toBe(503);
    expect(await code(response)).toBe("moderation_unavailable");
    expect(calls()).toHaveLength(0);
  });
});

describe("POST /api/dock/:handle/moderate", (): void => {
  it("needs the dock key of the page", async (): Promise<void> => {
    await moderating("twitch");
    const none = await call("POST", "dock/host_page/moderate", { body: request("twitch") });
    expect(none.status).toBe(403);
    const wrong = await call("POST", "dock/host_page/moderate", {
      body: request("twitch"),
      headers: { "X-SB-Dock-Key": "a".repeat(43) },
    });
    expect(wrong.status).toBe(403);
    expect(calls()).toHaveLength(0);
  });
});

describe("the scopes of moderation", (): void => {
  it("asks for the moderation scopes only when moderation is on, with the posting scopes once", async (): Promise<void> => {
    const scopes = async (platform: ActivityPlatform): Promise<string[]> =>
      ((await startConnect(platform)).searchParams.get("scope") ?? "").split(" ");
    expect(await scopes("twitch")).not.toContain("moderator:manage:banned_users");
    expect((await saveSettings({ moderation: { twitch: true, youtube: true } })).status).toBe(200);
    expect(await scopes("twitch")).toEqual(expect.arrayContaining([...MODERATION_SCOPES.twitch]));
    expect(await scopes("twitch")).not.toContain("user:write:chat");
    expect((await saveSettings({ platforms: { youtube: true } })).status).toBe(200);
    const youtube: string[] = await scopes("youtube");
    expect(youtube.filter((scope: string): boolean => scope.endsWith("youtube.force-ssl"))).toHaveLength(1);
  });

  it("gives chat_denied when moderation is on and the provider did not give its scopes", async (): Promise<void> => {
    expect((await saveSettings({ moderation: { kick: true } })).status).toBe(200);
    // The provider grants the scopes of chat only.
    h.fake.grantedScopes = READ_SCOPES.kick;
    const url: URL = await startConnect("kick");
    expect(await callback("kick", url.searchParams.get("state") ?? "")).toBe("chat_denied");
    const list = await call("GET", "channels", { user: "owner" });
    const { channels } = await list.json<{ channels: { platform: string; moderation: string }[] }>();
    expect(channels.find((item) => item.platform === "kick")?.moderation).toBe("reconnect");
  });
});
