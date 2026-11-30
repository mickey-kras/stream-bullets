import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityChat, ActivityPlatform } from "../app/lib/activity";
import { MODERATION_SCOPES } from "../app/lib/chat-bot";
import { AUTO_ACTIONS_MAX, BLOCKED_WORDS_MAX } from "../app/lib/chat-filters";
import type { ProviderCall } from "./helpers/channels";
import { READ_SCOPES, page, useChatBotHarness, type SettingsInput } from "./helpers/chat-bot";

vi.mock("cloudflare:workers", () => import("./helpers/room"));

/** The automatic filters in the ingest object (issue #1044, docs/chat-bot.md#automatic-filters). */

const h = useChatBotHarness();
const { addConnection, saveSettings, state } = h;

beforeEach(async (): Promise<void> => {
  await h.env.DB.prepare("DELETE FROM moderation_actions").run();
});

const VIEWER_YOUTUBE = "UCviewerviewerviewer0001";
let next = 0;

/** A live message of a viewer, with a new message ID. */
function message(text: string, platform: ActivityPlatform = "twitch", more: Partial<ActivityChat> = {}): ActivityChat {
  next += 1;
  const id = `8c9d7a10-0000-4000-8000-${String(next).padStart(12, "0")}`;
  return { ...h.chat(text, { id, user: platform === "youtube" ? VIEWER_YOUTUBE : "222", platform }), ...more };
}

/** The moderation calls that reached the platforms. */
function calls(): ProviderCall[] {
  return h.fake.calls.filter(
    (item: ProviderCall): boolean =>
      /helix\/moderation|public\/v1\/chat\/|public\/v1\/moderation|liveChat\/bans/.test(item.url.pathname) ||
      (item.method === "DELETE" && item.url.pathname.endsWith("liveChat/messages")),
  );
}

/** A connection with the scopes of reading and moderation, moderation on, and these settings. */
async function filtering(platform: ActivityPlatform, settings: SettingsInput, moderation = true): Promise<void> {
  await addConnection(platform, [...READ_SCOPES[platform], ...MODERATION_SCOPES[platform]]);
  const response = await saveSettings({ moderation: { [platform]: moderation }, ...settings });
  expect(response.status).toBe(200);
  await state().drain();
}

async function audits(): Promise<{ action: string; metadata: string | null; reason: string; note: string }[]> {
  const { results } = await h.env.DB.prepare(
    `SELECT action, metadata, reason, note FROM moderation_actions
      WHERE streamer_id=? AND action IN ('chat_delete','chat_timeout','chat_ban') ORDER BY created_at, rowid`,
  )
    .bind(page)
    .all<{ action: string; metadata: string | null; reason: string; note: string }>();
  return results;
}

describe("the automatic filters", (): void => {
  it("delete a Twitch message with a link as the broadcaster, and write an audit row without text or viewer", async (): Promise<void> => {
    await filtering("twitch", { filters: { links: { enabled: true } } });
    await h.deliver([message("visit example.com now")]);
    const [deleted] = calls();
    expect(calls()).toHaveLength(1);
    expect(deleted.method).toBe("DELETE");
    expect(deleted.url.pathname).toBe("/helix/moderation/chat");
    const rows = await audits();
    expect(rows).toEqual([
      {
        action: "chat_delete",
        metadata: JSON.stringify({ platform: "twitch", source: "filter", filter: "links" }),
        reason: "",
        note: "",
      },
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/example|222|8c9d7a10/);
  });

  it("time out on Kick in minutes, for the length of the filter", async (): Promise<void> => {
    await filtering("kick", { filters: { caps: { enabled: true, action: "timeout", durationSec: 600 } } });
    await h.deliver([message("THIS IS ALL IN CAPITALS", "kick")], "kick");
    const [timeout] = calls();
    expect(timeout.url.toString()).toBe("https://api.kick.com/public/v1/moderation/bans");
    expect(JSON.parse(timeout.body)).toEqual({ broadcaster_user_id: 111, user_id: 222, duration: 10 });
    expect((await audits()).map((row): unknown => JSON.parse(row.metadata ?? "{}"))).toEqual([
      { platform: "kick", source: "filter", filter: "caps", durationSec: 600 },
    ]);
  });

  it("delete a YouTube message with a blocked word", async (): Promise<void> => {
    await filtering("youtube", { filters: { words: { enabled: true } }, blockedWords: { "bad word": true } });
    await h.deliver([message("that is a Bad Word!", "youtube")], "youtube");
    expect(calls().map((item: ProviderCall) => item.method)).toEqual(["DELETE"]);
  });

  it("are off by default, also with moderation on", async (): Promise<void> => {
    await filtering("twitch", { blockedWords: { bad: true } });
    await h.deliver([message("bad example.com"), message("SPAM SPAM SPAM SPAM SPAM")]);
    expect(calls()).toEqual([]);
  });

  it("do nothing while moderation is off or the authorization has no moderation scopes", async (): Promise<void> => {
    await filtering("twitch", { filters: { links: { enabled: true } } }, false);
    await h.deliver([message("example.com")]);
    expect(calls()).toEqual([]);
    await h.env.DB.prepare("UPDATE channel_connections SET scopes=? WHERE streamer_id=?")
      .bind(READ_SCOPES.twitch.join(" "), page)
      .run();
    expect((await saveSettings({ moderation: { twitch: true } })).status).toBe(200);
    await state().drain();
    await h.deliver([message("example.com")]);
    expect(calls()).toEqual([]);
  });

  it("leave the streamer, the moderators, and messages that are not live", async (): Promise<void> => {
    await filtering("twitch", { filters: { links: { enabled: true } } });
    await h.deliver([
      message("example.com", "twitch", { user: { id: "111", displayName: "Host" } }),
      message("example.com", "twitch", { badges: [{ id: "moderator", label: "moderator" }] }),
      message("example.com", "twitch", { badges: [{ id: "broadcaster", label: "broadcaster" }] }),
      message("example.com", "twitch", { live: false }),
    ]);
    expect(calls()).toEqual([]);
  });

  it(`take at most ${AUTO_ACTIONS_MAX} actions on a platform each minute`, async (): Promise<void> => {
    await filtering("twitch", { filters: { links: { enabled: true } } });
    await h.deliver(Array.from({ length: AUTO_ACTIONS_MAX + 5 }, () => message("example.com")));
    expect(calls()).toHaveLength(AUTO_ACTIONS_MAX);
  });

  it("stop when the owner turned the filter off after the copy of the settings was read", async (): Promise<void> => {
    await filtering("twitch", { filters: { links: { enabled: true } } });
    // The copy of the object says on; the stored settings say off, as after a save whose notice did not arrive.
    await h.deliver([message("hello")]);
    const row = await h.env.DB.prepare("SELECT settings FROM chat_bot_settings WHERE streamer_id=?")
      .bind(page)
      .first<{ settings: string }>();
    const stored = JSON.parse(row?.settings ?? "{}") as { filters: { links: { enabled: boolean } } };
    stored.filters.links.enabled = false;
    await h.env.DB.prepare("UPDATE chat_bot_settings SET settings=? WHERE streamer_id=?")
      .bind(JSON.stringify(stored), page)
      .run();
    await h.deliver([message("example.com")]);
    expect(calls()).toEqual([]);
  });

  it("remove a deleted Kick message from the feed", async (): Promise<void> => {
    await filtering("kick", { filters: { links: { enabled: true } } });
    const spam: ActivityChat = message("example.com", "kick");
    await h.deliver([spam], "kick");
    const feed = state()
      .storage.sql.exec<{ message_id: string }>("SELECT message_id FROM events WHERE platform='kick'")
      .toArray();
    expect(feed).toEqual([]);
  });
});

describe("the blocked words in the settings", (): void => {
  it("change one word with each patch, and take only stored forms", async (): Promise<void> => {
    expect((await saveSettings({ blockedWords: { bad: true } })).status).toBe(200);
    const second = await saveSettings({ blockedWords: { "bad word": true } });
    expect((await second.json<{ blockedWords: Record<string, true> }>()).blockedWords).toEqual({
      bad: true,
      "bad word": true,
    });
    const removed = await saveSettings({ blockedWords: { bad: null } });
    expect((await removed.json<{ blockedWords: Record<string, true> }>()).blockedWords).toEqual({ "bad word": true });
    for (const key of ["Bad", " bad", "bad  word", "a.b", "x".repeat(41)])
      expect((await saveSettings({ blockedWords: { [key]: true } })).status, key).toBe(400);
    // The schema leaves a `__proto__` key out: nothing is stored.
    const proto = await saveSettings(JSON.parse('{"blockedWords":{"__proto__":true}}') as SettingsInput);
    expect(Object.keys((await proto.json<{ blockedWords: Record<string, true> }>()).blockedWords)).toEqual([
      "bad word",
    ]);
  });

  it(`take at most ${BLOCKED_WORDS_MAX} words`, async (): Promise<void> => {
    const words = Object.fromEntries(
      Array.from({ length: BLOCKED_WORDS_MAX }, (_, index: number) => [`word${index}`, true as const]),
    );
    expect((await saveSettings({ blockedWords: words })).status).toBe(200);
    expect((await saveSettings({ blockedWords: { more: true } })).status).toBe(400);
  });
});
