import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../app/env";
import type { Publication } from "../app/lib/schedule-publish";
import { ChannelIngest } from "../app/server/channel-ingest";
import { tokenStatement } from "../app/server/channel-tokens.server";
import { HttpError } from "../app/server/http.server";
import { createEvents, deleteEvent, listEvents, patchEvent, scheduleCalendar } from "../app/server/schedule.server";
import { syncPlatform } from "../app/server/schedule-import.server";
import {
  TEST_GAMES,
  assertPublishTargets,
  listPublications,
  patchPublishSettings,
  publishEvent,
  publishView,
  scheduleScopes,
  searchGames,
  syncEvent,
} from "../app/server/schedule-publish.server";
import { installFakeProviders, type FakeProviders, type ProviderCall } from "./helpers/channels";
import { createTestDatabase, type TestDatabase } from "./helpers/database";
import { installWorkersRuntime, RoomNamespace, type RoomState } from "./helpers/room";

vi.mock("cloudflare:workers", () => import("./helpers/room"));

const page = "60000000-0000-4000-8000-000000000001";
const tokenKeys = `k1:${btoa(String.fromCodePoint(...new Uint8Array(32).fill(9)))}`;
const day = 86_400_000;
const twitchScope = "channel:manage:schedule";
const youtubeScope = "https://www.googleapis.com/auth/youtube.force-ssl";
const game = { id: "33214", name: "Fortnite" };

let database: TestDatabase;
let env: AppEnv;
let fake: FakeProviders;

async function addConnection(platform: "twitch" | "youtube", scopes: string, status = "active"): Promise<void> {
  const id = `conn-${platform}`;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO channel_connections (id,streamer_id,platform,external_id,display_name,scopes,status,created_at,updated_at)
        VALUES (?,?,?,?,'Host',?,?,1,1)`,
    ).bind(id, page, platform, platform === "twitch" ? "111" : "UCchannel1", scopes, status),
    await tokenStatement(
      env,
      id,
      platform,
      { accessToken: `${platform}-access`, refreshToken: `${platform}-refresh`, expiresAt: Date.now() + 3_600_000 },
      100,
    ),
  ]);
}

async function turnOn(): Promise<void> {
  await patchPublishSettings(env, "owner", { twitch: true, youtube: true });
  await addConnection("twitch", `user:read:chat ${twitchScope}`);
  await addConnection("youtube", youtubeScope);
}

function input(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "Ranked night",
    notes: "Bring snacks",
    date: new Date(Date.now() + 2 * day).toISOString().slice(0, 10),
    time: "18:00",
    tz: "UTC",
    durationMin: 120,
    platform: "twitch",
    url: "https://twitch.tv/host",
    ...extra,
  };
}

/** The calls that change a platform. */
function publishCalls(): ProviderCall[] {
  return fake.calls.filter(
    (call: ProviderCall): boolean =>
      call.method !== "GET" &&
      ["/helix/schedule/segment", "/youtube/v3/liveBroadcasts", "/youtube/v3/videos"].includes(call.url.pathname),
  );
}

function sent(call: ProviderCall): Record<string, unknown> {
  return JSON.parse(call.body) as Record<string, unknown>;
}

async function created(extra: Record<string, unknown> = {}): Promise<{ id: string; publications: Publication[] }> {
  const event = await createEvents(env, "owner", input({ publishTo: ["twitch", "youtube"], ...extra }));
  return { id: event.id, publications: await syncEvent(env, event.id, ["twitch", "youtube"]) };
}

async function sources(): Promise<{ platform: string; external_id: string; event_id: string }[]> {
  const { results } = await env.DB.prepare(
    "SELECT platform, external_id, event_id FROM stream_event_sources WHERE streamer_id=? ORDER BY platform",
  )
    .bind(page)
    .all<{ platform: string; external_id: string; event_id: string }>();
  return results;
}

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
});

afterAll(async (): Promise<void> => database.dispose());

beforeEach(async (): Promise<void> => {
  installWorkersRuntime();
  fake = installFakeProviders();
  env = {
    DB: database.db,
    IMAGES: database.bucket,
    POLL_ROOMS: {} as DurableObjectNamespace,
    CHANNEL_INGEST: {} as DurableObjectNamespace,
    REQUEST_LIMITER: {} as RateLimit,
    APP_ORIGIN: "https://app.example.test",
    BETTER_AUTH_SECRET: "x".repeat(40),
    TWITCH_CLIENT_ID: "twitch-client",
    TWITCH_CLIENT_SECRET: "twitch-secret",
    TWITCH_EVENTSUB_SECRET: "eventsub-secret-0123456789abcdef0123",
    GOOGLE_CLIENT_ID: "google-client",
    GOOGLE_CLIENT_SECRET: "google-secret",
    KICK_CLIENT_ID: "kick-client",
    KICK_CLIENT_SECRET: "kick-secret",
    CHANNEL_TOKEN_KEYS: tokenKeys,
  };
  env.CHANNEL_INGEST = new RoomNamespace(
    (state: RoomState) => new ChannelIngest(state as unknown as DurableObjectState, env),
  ) as unknown as DurableObjectNamespace;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare("DELETE FROM app_rate_limits"),
    env.DB.prepare(
      "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('owner','O','o@x.test',1,1,1)",
    ),
    env.DB.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES (?,'owner','host_page','Host')").bind(page),
  ]);
});

afterEach((): void => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("publish settings", (): void => {
  it("are off by default and need the scope to be ready", async (): Promise<void> => {
    expect(await publishView(env, page)).toEqual({
      settings: { twitch: false, youtube: false, youtubeGameText: true },
      states: { twitch: "off", youtube: "off" },
    });
    await patchPublishSettings(env, "owner", { twitch: true, youtube: true });
    await addConnection("twitch", "user:read:chat");
    expect((await publishView(env, page)).states).toEqual({ twitch: "reconnect", youtube: "reconnect" });
    await addConnection("youtube", youtubeScope);
    expect((await publishView(env, page)).states.youtube).toBe("ready");
  });

  it("ask for the schedule scope only on platforms with publishing on", (): void => {
    const settings = { twitch: true, youtube: false, youtubeGameText: true };
    expect(scheduleScopes(settings, "twitch")).toEqual([twitchScope]);
    expect(scheduleScopes(settings, "youtube")).toEqual([]);
    expect(scheduleScopes(settings, "kick")).toEqual([]);
  });

  it("refuse a save to a platform with publishing off", async (): Promise<void> => {
    await expect(assertPublishTargets(env, "owner", ["twitch"])).rejects.toMatchObject({ status: 409 });
    await expect(assertPublishTargets(env, "owner", [])).resolves.toBeUndefined();
  });
});

describe("publishing a stream", (): void => {
  it("creates it on both platforms with the game, and links the sources", async (): Promise<void> => {
    await turnOn();
    const { id, publications } = await created({ game });
    expect(publications.map((item: Publication) => [item.platform, item.state, item.failure])).toEqual([
      ["twitch", "published", null],
      ["youtube", "published", null],
    ]);
    expect(publications[0].url).toBe("https://www.twitch.tv/twitchhost");
    expect(publications[1].studioUrl).toMatch(/^https:\/\/studio\.youtube\.com\/video\/yt\d+\/livestreaming$/);
    const [segment, broadcast, video] = publishCalls();
    expect(segment.method).toBe("POST");
    expect(sent(segment)).toMatchObject({ category_id: game.id, is_recurring: false, duration: 120, timezone: "UTC" });
    expect(broadcast.method).toBe("POST");
    expect(sent(broadcast)).toMatchObject({
      snippet: { title: "Ranked night", description: "Bring snacks\n\nFortnite" },
      status: { privacyStatus: "public" },
    });
    expect(video.method).toBe("PUT");
    // The owner's tag and audio language stay: videos.update clears each field that it does not get.
    expect(sent(video)).toMatchObject({
      snippet: { categoryId: "20", tags: ["speedrun", "Fortnite"], defaultAudioLanguage: "de" },
    });
    expect((await sources()).map((row) => [row.platform, row.event_id])).toEqual([
      ["twitch", id],
      ["youtube", id],
    ]);
    const [event] = await listEvents(env, page, Date.now(), Date.now() + 10 * day, Date.now());
    expect(event.game).toEqual(game);
  });

  it("links the published stream of the primary platform in public, and keeps the entered URL", async (): Promise<void> => {
    await turnOn();
    const channel = "https://www.youtube.com/@host";
    const { id, publications } = await created({ platform: "youtube", url: channel });
    const broadcast: string | null = publications[1].url;
    expect(broadcast).toMatch(/^https:\/\/www\.youtube\.com\/watch\?v=/);
    const listed = async () => (await listEvents(env, page, 0, Date.now() + 30 * day)).find((item) => item.id === id);
    expect(await listed()).toMatchObject({ url: channel, publishedUrl: broadcast });
    const calendar = (): Promise<string> =>
      scheduleCalendar(env, { id: page, name: "Host", handle: "host" }, "https://x.test");
    expect(await calendar()).toContain(`URL:${broadcast}`);
    await patchEvent(env, "owner", id, { action: "cancel" });
    await syncEvent(env, id);
    expect((await listed())?.publishedUrl).toBeNull();
    expect(await calendar()).toContain(`URL:${channel}`);
  });

  it("leaves the game out of the YouTube text when the owner turned that off", async (): Promise<void> => {
    await turnOn();
    await patchPublishSettings(env, "owner", { youtubeGameText: false });
    await created({ game });
    const video = publishCalls().find((call: ProviderCall): boolean => call.url.pathname === "/youtube/v3/videos")!;
    expect(sent(video).snippet).toEqual({
      title: "Ranked night",
      description: "Bring snacks",
      categoryId: "20",
      tags: ["speedrun"],
      defaultAudioLanguage: "de",
    });
  });

  it("sends edits as updates and the import adds no second entry", async (): Promise<void> => {
    await turnOn();
    const { id } = await created();
    fake.calls.length = 0;
    await patchEvent(env, "owner", id, { action: "edit", ...input({ title: "Ranked finals", game }) });
    const publications = await syncEvent(env, id);
    expect(publications.every((item: Publication): boolean => item.state === "published")).toBe(true);
    expect(publishCalls().map((call: ProviderCall) => [call.method, call.url.pathname])).toEqual([
      ["PATCH", "/helix/schedule/segment"],
      ["PUT", "/youtube/v3/liveBroadcasts"],
      ["PUT", "/youtube/v3/videos"],
    ]);
    const twitch = (await sources()).find((row) => row.platform === "twitch")!;
    const startsAt = (await listEvents(env, page, Date.now(), Date.now() + 10 * day, Date.now()))[0].startsAt;
    await syncPlatform(
      env,
      page,
      "twitch",
      [
        {
          externalId: twitch.external_id,
          title: "Ranked finals",
          startsAt,
          durationMin: 120,
          url: "https://www.twitch.tv/twitchhost",
        },
      ],
      Date.now(),
    );
    expect(await listEvents(env, page, Date.now(), Date.now() + 10 * day, Date.now())).toHaveLength(1);
  });

  it("cancels on Twitch, deletes on YouTube, and removes the Twitch segment with the stream", async (): Promise<void> => {
    await turnOn();
    const { id } = await created();
    fake.calls.length = 0;
    await patchEvent(env, "owner", id, { action: "cancel" });
    const publications = await syncEvent(env, id);
    expect(publications.map((item: Publication) => item.state)).toEqual(["cancelled", "cancelled"]);
    expect(publishCalls().map((call: ProviderCall) => call.method)).toEqual(["PATCH", "DELETE"]);
    expect(sent(publishCalls()[0])).toEqual({ is_canceled: true });
    expect(await sources()).toEqual([]);
    fake.calls.length = 0;
    expect(await deleteEvent(env, "owner", id, {})).toEqual([]);
    expect(publishCalls().map((call: ProviderCall) => [call.method, call.url.pathname])).toEqual([
      ["DELETE", "/helix/schedule/segment"],
    ]);
  });

  it("deletes a published stream on both platforms and reports those that refused", async (): Promise<void> => {
    await turnOn();
    const { id } = await created();
    fake.publishStatus = 500;
    expect(await deleteEvent(env, "owner", id, {})).toEqual(["twitch", "youtube"]);
  });
});

describe("the YouTube game", (): void => {
  it("restores the category and removes only its own tag when the game goes", async (): Promise<void> => {
    await turnOn();
    const { id } = await created({ game });
    expect(fake.video).toMatchObject({ categoryId: "20", tags: ["speedrun", "Fortnite"] });
    await patchEvent(env, "owner", id, { action: "edit", ...input({ game: null }) });
    expect((await syncEvent(env, id)).map((item: Publication) => item.state)).toEqual(["published", "published"]);
    expect(fake.video).toEqual({
      title: "Ranked night",
      description: "Bring snacks",
      categoryId: "22",
      tags: ["speedrun"],
      defaultAudioLanguage: "de",
    });
    // Nothing of the app is left on the video: the next save does not touch it.
    fake.calls.length = 0;
    await syncEvent(env, id);
    expect(fake.calls.some((call: ProviderCall): boolean => call.url.pathname === "/youtube/v3/videos")).toBe(false);
  });

  it("leaves a game tag that the owner added", async (): Promise<void> => {
    await turnOn();
    fake.video = { categoryId: "22", tags: ["speedrun", "Fortnite"] };
    const { id } = await created({ game });
    expect(fake.video.tags).toEqual(["speedrun", "Fortnite"]);
    await patchEvent(env, "owner", id, { action: "edit", ...input({ game: null }) });
    await syncEvent(env, id);
    expect(fake.video).toMatchObject({ categoryId: "22", tags: ["speedrun", "Fortnite"] });
  });

  it("keeps a broadcast whose game failed, and the retry sets the game on it", async (): Promise<void> => {
    await turnOn();
    fake.videoStatus = 403;
    const { id, publications } = await created({ game });
    expect([publications[1].state, publications[1].failure]).toEqual(["failed", "refused"]);
    expect(publications[1].studioUrl).not.toBeNull();
    fake.videoStatus = null;
    fake.calls.length = 0;
    const [, youtube] = await publishEvent(env, "owner", id, { platforms: ["youtube"] });
    expect(youtube.state).toBe("published");
    // No second broadcast: the retry updates the one that exists.
    expect(publishCalls().map((call: ProviderCall) => [call.method, call.url.pathname])).toEqual([
      ["PATCH", "/helix/schedule/segment"],
      ["PUT", "/youtube/v3/liveBroadcasts"],
      ["PUT", "/youtube/v3/videos"],
    ]);
    expect(fake.video.categoryId).toBe("20");
  });
});

describe("publish failures", (): void => {
  it("shows a Twitch refusal and publishes on a retry", async (): Promise<void> => {
    await turnOn();
    const event = await createEvents(env, "owner", input({ publishTo: ["twitch"] }));
    fake.publishStatus = 403;
    const [failed] = await syncEvent(env, event.id, ["twitch"]);
    expect([failed.state, failed.failure, failed.url]).toEqual(["failed", "refused", null]);
    fake.publishStatus = null;
    const [published] = await publishEvent(env, "owner", event.id, { platforms: ["twitch"] });
    expect(published.state).toBe("published");
    expect(publishCalls().filter((call: ProviderCall): boolean => call.method === "POST")).toHaveLength(2);
  });

  it("names a rejected value, a spent quota and a missing scope", async (): Promise<void> => {
    await turnOn();
    const event = await createEvents(env, "owner", input());
    fake.publishStatus = 400;
    expect((await syncEvent(env, event.id, ["twitch"]))[0].failure).toBe("rejected");
    fake.publishStatus = 403;
    fake.publishReason = "quotaExceeded";
    expect((await syncEvent(env, event.id, ["youtube"]))[1].failure).toBe("quota");
    fake.publishStatus = 401;
    expect((await syncEvent(env, event.id))[0].failure).toBe("reconnect");
  });

  it("does not call a platform without the scope", async (): Promise<void> => {
    await patchPublishSettings(env, "owner", { twitch: true });
    await addConnection("twitch", "user:read:chat");
    const event = await createEvents(env, "owner", input());
    const [publication] = await syncEvent(env, event.id, ["twitch"]);
    expect(publication.failure).toBe("reconnect");
    expect(publishCalls()).toEqual([]);
  });

  it("creates one stream when two syncs overlap, and a stale claim does not block a retry", async (): Promise<void> => {
    await turnOn();
    const event = await createEvents(env, "owner", input());
    await Promise.all([syncEvent(env, event.id, ["youtube"]), syncEvent(env, event.id, ["youtube"])]);
    const creates = (): number => publishCalls().filter((call: ProviderCall): boolean => call.method === "POST").length;
    expect(creates()).toBe(1);
    const second = await createEvents(env, "owner", input({ title: "Second night" }));
    const old: number = Date.now() - 10 * 60_000;
    await env.DB.prepare(`INSERT INTO stream_event_publications (event_id, streamer_id, platform, state, failure,
        syncing_at, updated_at) VALUES (?, ?, 'youtube', 'failed', 'failed', ?, ?)`)
      .bind(second.id, page, old, old)
      .run();
    const [published] = await publishEvent(env, "owner", second.id, { platforms: ["youtube"] });
    expect(published.state).toBe("published");
    expect(creates()).toBe(2);
  });

  it("applies an edit, a cancel or a delete that overtook a create", async (): Promise<void> => {
    await turnOn();
    const providers = globalThis.fetch;
    let during: (() => Promise<unknown>) | null = null;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url: string = input instanceof Request ? input.url : input.toString();
      const creating: boolean = init?.method === "POST" && url.includes("/youtube/v3/liveBroadcasts");
      if (creating && during) {
        const run = during;
        during = null;
        await run();
      }
      return providers(input, init);
    });
    const cancelled = await createEvents(env, "owner", input());
    during = () => patchEvent(env, "owner", cancelled.id, { action: "cancel" });
    const [youtube] = await syncEvent(env, cancelled.id, ["youtube"]);
    expect(youtube.state).toBe("cancelled");
    const deleted = await createEvents(env, "owner", input({ title: "Deleted night" }));
    during = () => env.DB.prepare("DELETE FROM stream_events WHERE id=?").bind(deleted.id).run();
    expect(await syncEvent(env, deleted.id, ["youtube"])).toEqual([]);
    expect(publishCalls().map((call: ProviderCall) => call.method)).toEqual(["POST", "DELETE", "POST", "DELETE"]);
    expect(await sources()).toEqual([]);
    const edited = await createEvents(env, "owner", input({ title: "Edited night" }));
    during = () => patchEvent(env, "owner", edited.id, { action: "edit", ...input({ title: "Renamed night" }) });
    fake.calls.length = 0;
    const [renamed] = await syncEvent(env, edited.id, ["youtube"]);
    expect(renamed.state).toBe("published");
    const [, update] = publishCalls();
    expect([update.method, sent(update)]).toMatchObject(["PUT", { snippet: { title: "Renamed night" } }]);
  });

  it("sends an edit that came in during an update with the game state that update stored", async (): Promise<void> => {
    await turnOn();
    const { id } = await created({ game });
    const providers = globalThis.fetch;
    let during: (() => Promise<unknown>) | null = async (): Promise<void> => {
      await patchEvent(env, "owner", id, { action: "edit", ...input({ game: { id: "2", name: "Mario Kart" } }) });
      await syncEvent(env, id);
    };
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url: string = input instanceof Request ? input.url : input.toString();
      if (init?.method === "PUT" && url.includes("/youtube/v3/videos") && during) {
        const run = during;
        during = null;
        await run();
      }
      return providers(input, init);
    });
    await patchEvent(env, "owner", id, { action: "edit", ...input({ game: { id: "1", name: "Zelda" } }) });
    await syncEvent(env, id);
    expect(fake.video.tags).toEqual(["speedrun", "Mario Kart"]);
    await patchEvent(env, "owner", id, { action: "edit", ...input({ game: null }) });
    await syncEvent(env, id);
    expect(fake.video).toMatchObject({ categoryId: "22", tags: ["speedrun"] });
  });

  it("does not publish a stream again to a platform that the import found it on", async (): Promise<void> => {
    await turnOn();
    const event = await createEvents(env, "owner", input());
    await env.DB.prepare(`INSERT INTO stream_event_sources (streamer_id, platform, external_id, event_id, url, read_at,
        unlisted) VALUES (?, 'youtube', 'imported-1', ?, 'https://www.youtube.com/watch?v=imported-1', ?, 0)`)
      .bind(page, event.id, Date.now())
      .run();
    await expect(assertPublishTargets(env, "owner", ["twitch", "youtube"], event.id)).rejects.toMatchObject({
      status: 409,
      code: "publish_imported",
      message: "This stream is on YouTube already. Edit it there.",
    });
    await expect(publishEvent(env, "owner", event.id, { platforms: ["youtube"] })).rejects.toMatchObject({
      code: "publish_imported",
    });
    const [twitch] = await publishEvent(env, "owner", event.id, { platforms: ["twitch"] });
    expect(twitch.state).toBe("published");
    expect(publishCalls().map((call: ProviderCall) => call.url.pathname)).toEqual(["/helix/schedule/segment"]);
  });

  it("creates the stream again when the platform lost it", async (): Promise<void> => {
    await turnOn();
    const event = await createEvents(env, "owner", input());
    await syncEvent(env, event.id, ["twitch"]);
    fake.publishStatus = 404;
    const [gone] = await syncEvent(env, event.id);
    expect([gone.state, gone.failure]).toEqual(["failed", "gone"]);
    expect(await sources()).toEqual([]);
    fake.publishStatus = null;
    fake.calls.length = 0;
    await syncEvent(env, event.id);
    expect(publishCalls().map((call: ProviderCall) => call.method)).toEqual(["POST"]);
  });
});

describe("publish limits", (): void => {
  it("publishes only a single stream", async (): Promise<void> => {
    await turnOn();
    await expect(createEvents(env, "owner", input({ repeatDays: 127, publishTo: ["twitch"] }))).rejects.toMatchObject({
      status: 400,
    });
    const series = await createEvents(env, "owner", input({ repeatDays: 127 }));
    await expect(publishEvent(env, "owner", series.id, { platforms: ["twitch"] })).rejects.toBeInstanceOf(HttpError);
  });

  it("lists the states for the owner only for upcoming streams", async (): Promise<void> => {
    await turnOn();
    const { id } = await created();
    const listed = await listPublications(env, "owner", Date.now());
    expect(listed.map((item: Publication) => [item.eventId, item.platform])).toEqual([
      [id, "twitch"],
      [id, "youtube"],
    ]);
    expect(await listPublications(env, "owner", Date.now() + 10 * day)).toEqual([]);
  });

  it("calls no platform on the test deployment", async (): Promise<void> => {
    await turnOn();
    env.APP_ENV = "test";
    const { publications } = await created({ game });
    expect(publications.map((item: Publication) => item.state)).toEqual(["published", "published"]);
    expect(publishCalls()).toEqual([]);
    expect(await searchGames(env, "owner", "quest")).toEqual([TEST_GAMES[1]]);
  });
});

describe("game search", (): void => {
  it("reads the Twitch categories with an app token and sizes the covers", async (): Promise<void> => {
    fake.categories = [
      {
        id: "33214",
        name: "Fortnite",
        box_art_url: "https://static-cdn.jtvnw.net/ttv-boxart/33214-{width}x{height}.jpg",
      },
      { id: "1", name: "  ", box_art_url: "" },
    ];
    expect(await searchGames(env, "owner", "fort")).toEqual([
      { id: "33214", name: "Fortnite", cover: "https://static-cdn.jtvnw.net/ttv-boxart/33214-144x192.jpg" },
    ]);
    const call = fake.calls.find((item: ProviderCall): boolean => item.url.pathname === "/helix/search/categories")!;
    expect(call.url.searchParams.get("query")).toBe("fort");
  });
});
