import { z } from "zod";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../app/env";
import type { ActivityChat, ActivityPlatform } from "../app/lib/activity";
import { POST_SCOPES, chatBotPatchSchema, type ChatBotSettings } from "../app/lib/chat-bot";
import { DEFAULT_LAYERS, emptyCells, storedLayersText, type OverlayLayers } from "../app/lib/overlay-layers";
import { quotaDay } from "../app/lib/activity";
import { ChannelIngest } from "../app/server/channel-ingest";
import {
  YOUTUBE_DAILY_BUDGET,
  YOUTUBE_LOW_BUDGET_SHARE,
  YOUTUBE_PAGE_DAILY_BUDGET,
} from "../app/server/channel-ingest-limits";
import { tokenStatement } from "../app/server/channel-tokens.server";
import { POST_GAP_MS, RATE_LIMIT_WAIT_MS } from "../app/server/chat-bot-host";
import { loader as callbackLoader } from "../app/routes/channels-callback";
import { apiCaller } from "./helpers/api";
import {
  installFakeProviders,
  TWITCH_SCOPES,
  TWITCH_SUPPORT_SCOPES,
  type FakeProviders,
  type ProviderCall,
} from "./helpers/channels";
import { createTestDatabase, type TestDatabase } from "./helpers/database";
import { installWorkersRuntime, RoomNamespace, type RoomState } from "./helpers/room";

vi.mock("cloudflare:workers", () => import("./helpers/room"));

/** The chatbot (issue #1044, docs/chat-bot.md): its settings, its permissions, and its answers in live chat. */

const origin = "https://bot.example.test";
const secret = "test-only-secret-7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d";
const page = "60000000-0000-4000-8000-000000000001";
const frozenPage = "60000000-0000-4000-8000-000000000002";
const tokenKeys = `k1:${btoa(String.fromCodePoint(...new Uint8Array(32).fill(5)))}`;
const day = 86_400_000;
const READ_SCOPES: Record<ActivityPlatform, string[]> = {
  twitch: [...TWITCH_SCOPES, ...TWITCH_SUPPORT_SCOPES],
  youtube: ["https://www.googleapis.com/auth/youtube.readonly"],
  kick: ["user:read", "channel:read", "events:subscribe"],
};

let database: TestDatabase;
let env: AppEnv;
let fake: FakeProviders;
let ingest: RoomNamespace<ChannelIngest>;

const { call, cookie, context } = apiCaller(() => env, origin, secret);

function chat(
  text: string,
  options: { id?: string; user?: string; platform?: ActivityPlatform; live?: boolean } = {},
): ActivityChat {
  const platform: ActivityPlatform = options.platform ?? "twitch";
  const id: string = options.id ?? crypto.randomUUID();
  return {
    kind: "chat",
    id: `${platform}:${id}`,
    platform,
    channelId: platform === "youtube" ? "UCchannel1" : "111",
    messageId: id,
    user: { id: options.user ?? "viewer-1", displayName: "Viewer" },
    text,
    fragments: [{ type: "text", text }],
    badges: [],
    sentAt: null,
    receivedAt: Date.now(),
    live: options.live ?? true,
  };
}

function state(): RoomState {
  return ingest.entry(page).state;
}

async function deliver(events: ActivityChat[], platform: ActivityPlatform = "twitch"): Promise<void> {
  const response = await ingest
    .get(ingest.idFromName(page))
    .fetch(`https://channel-ingest.internal/event?${new URLSearchParams({ streamerId: page, platform })}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deliveryId: crypto.randomUUID(), channelId: events[0].channelId, events }),
    });
  expect(response.status).toBeLessThan(300);
  await state().drain();
}

/** The chat posts that the chatbot sent, with their JSON bodies. */
function posts(): { call: ProviderCall; body: Record<string, unknown> }[] {
  return fake.calls
    .filter(
      (item: ProviderCall): boolean =>
        item.method === "POST" && /\/chat(\/messages)?$|liveChat\/messages/.test(item.url.pathname),
    )
    .map((item: ProviderCall) => ({ call: item, body: JSON.parse(item.body) as Record<string, unknown> }));
}

const postBodySchema = z.union([
  z.object({ message: z.string() }),
  z.object({ content: z.string() }),
  z.object({ snippet: z.object({ textMessageDetails: z.object({ messageText: z.string() }) }) }),
]);

/** The text of a post, as each platform takes it. */
function postText(index: number): string {
  const body = postBodySchema.parse(posts()[index].body);
  if ("message" in body) return body.message;
  if ("content" in body) return body.content;
  return body.snippet.textMessageDetails.messageText;
}

async function addConnection(platform: ActivityPlatform, scopes: readonly string[]): Promise<void> {
  const id = `conn-${platform}`;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO channel_connections (id,streamer_id,platform,external_id,display_name,scopes,status,created_at,updated_at,support_events)
        VALUES (?,?,?,?,'Host',?,'active',1,1,1)`,
    ).bind(id, page, platform, platform === "youtube" ? "UCchannel1" : "111", scopes.join(" ")),
    await tokenStatement(
      env,
      id,
      platform,
      {
        accessToken: `${platform}-stored-access`,
        refreshToken: `${platform}-stored-refresh`,
        expiresAt: Date.now() + 3_600_000,
      },
      100,
    ),
  ]);
}

/** Settings as the API takes them: each missing field takes its default. */
type SettingsInput = z.input<typeof chatBotPatchSchema>;

async function saveSettings(settings: SettingsInput, user = "owner"): Promise<Response> {
  return call("PATCH", "chat-bot", { user, body: settings });
}

async function on(platform: ActivityPlatform, builtins: SettingsInput["builtins"] = {}): Promise<void> {
  const response = await saveSettings({
    platforms: { twitch: platform === "twitch", youtube: platform === "youtube", kick: platform === "kick" },
    builtins: builtins,
  });
  expect(response.status).toBe(200);
  await state().drain();
}

async function channelList(): Promise<Record<string, string>> {
  const response = await call("GET", "channels", { user: "owner" });
  expect(response.status).toBe(200);
  const { channels } = await response.json<{ channels: { platform: string; posting: string }[] }>();
  return Object.fromEntries(channels.map((item) => [item.platform, item.posting]));
}

async function startConnect(platform: ActivityPlatform): Promise<URL> {
  const response = await call("POST", `channels/${platform}/connect`, { user: "owner", body: {} });
  expect(response.status).toBe(200);
  return new URL((await response.json<{ authorizeUrl: string }>()).authorizeUrl);
}

async function callback(platform: ActivityPlatform, state_: string): Promise<string | null> {
  const url = `${origin}/channels/callback/${platform}?${new URLSearchParams({ state: state_, code: "code" })}`;
  const request = new Request(url, { headers: { cookie: await cookie("owner") } });
  const response = await callbackLoader({
    request,
    params: { platform },
    context: context(),
    url: new URL(url),
    pattern: "/channels/callback/:platform",
  });
  return new URL(response.headers.get("Location") ?? "", origin).searchParams.get("result");
}

async function setLayers(layers: OverlayLayers): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO overlay_state (streamer_id,position,revision,updated_at,layers) VALUES (?,'lower',1,1,?)
      ON CONFLICT(streamer_id) DO UPDATE SET layers=excluded.layers`,
  )
    .bind(page, storedLayersText(layers))
    .run();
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
    APP_ORIGIN: origin,
    BETTER_AUTH_SECRET: secret,
    TWITCH_CLIENT_ID: "twitch-client",
    TWITCH_CLIENT_SECRET: "twitch-secret",
    TWITCH_EVENTSUB_SECRET: "eventsub-secret-0123456789abcdef0123",
    GOOGLE_CLIENT_ID: "google-client",
    GOOGLE_CLIENT_SECRET: "google-secret",
    KICK_CLIENT_ID: "kick-client",
    KICK_CLIENT_SECRET: "kick-secret",
    CHANNEL_TOKEN_KEYS: tokenKeys,
  };
  ingest = new RoomNamespace(
    (roomState: RoomState) => new ChannelIngest(roomState as unknown as DurableObjectState, env),
  );
  env.CHANNEL_INGEST = ingest as unknown as DurableObjectNamespace;
  const now = Date.now();
  const users = JSON.stringify(["owner", "frozen", "viewer"]);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare("DELETE FROM verification"),
    env.DB.prepare("DELETE FROM app_rate_limits"),
    env.DB.prepare(
      `INSERT INTO user (id,name,email,email_verified,created_at,updated_at)
        SELECT value, 'Name '||value, value||'@example.test', 1, ?1, ?1 FROM json_each(?2)`,
    ).bind(now, users),
    env.DB.prepare(
      `INSERT INTO session (id,token,user_id,expires_at,created_at,updated_at)
        SELECT 's-'||value, value||'-session-token', value, ?1, ?2, ?2 FROM json_each(?3)`,
    ).bind(now + day, now, users),
    env.DB.prepare(
      `INSERT INTO streamers (id,owner_id,handle,name,about,is_official,status) VALUES
        (?1,'owner','host_page','Host','',0,'active'), (?2,'frozen','frozen_page','Frozen','',0,'frozen')`,
    ).bind(page, frozenPage),
  ]);
});

afterEach((): void => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET and PATCH /api/chat-bot", (): void => {
  it("is for the owner of a page only, starts off, and keeps what the owner saves", async (): Promise<void> => {
    expect((await call("GET", "chat-bot")).status).toBe(401);
    expect((await call("GET", "chat-bot", { user: "viewer" })).status).toBe(404);
    expect((await saveSettings({}, "viewer")).status).toBe(404);
    const start = await (await call("GET", "chat-bot", { user: "owner" })).json<ChatBotSettings>();
    expect(start.platforms).toEqual({ twitch: false, youtube: false, kick: false });
    const saved = await saveSettings({ platforms: { twitch: true, youtube: false, kick: false } });
    expect(saved.status).toBe(200);
    const read = await (await call("GET", "chat-bot", { user: "owner" })).json<ChatBotSettings>();
    expect(read.platforms.twitch).toBe(true);
    expect(read.builtins.topic).toEqual({ enabled: true, cooldownSec: 30 });
  });

  it("keeps the change of another tab: a change names only its own fields", async (): Promise<void> => {
    expect((await saveSettings({ platforms: { twitch: true, kick: true } })).status).toBe(200);
    // Tab A turns Twitch posting off. Tab B, with the older settings, then turns !schedule off.
    expect((await saveSettings({ platforms: { twitch: false } })).status).toBe(200);
    const saved = await saveSettings({ builtins: { schedule: { enabled: false } } });
    expect(saved.status).toBe(200);
    const read = await (await call("GET", "chat-bot", { user: "owner" })).json<ChatBotSettings>();
    expect(read.platforms).toEqual({ twitch: false, youtube: false, kick: true });
    expect(read.builtins.schedule).toEqual({ enabled: false, cooldownSec: 30 });
    expect(await saved.json<ChatBotSettings>()).toEqual(read);
  });

  it("refuses invalid settings and a frozen page", async (): Promise<void> => {
    expect((await saveSettings({ builtins: { poll: { enabled: true, cooldownSec: 2 } } })).status).toBe(400);
    expect((await call("PATCH", "chat-bot", { user: "owner", body: { platforms: { twitch: "yes" } } })).status).toBe(
      400,
    );
    expect((await call("PATCH", "chat-bot", { user: "owner", body: { other: 1 } })).status).toBe(400);
    expect((await saveSettings({}, "frozen")).status).toBe(423);
  });
});

describe("the permission to post", (): void => {
  it("asks for the posting scope only for a platform where the owner turned posting on", async (): Promise<void> => {
    for (const platform of ["twitch", "youtube", "kick"] as const)
      expect((await startConnect(platform)).searchParams.get("scope")).not.toContain(POST_SCOPES[platform][0]);
    await saveSettings({ platforms: { twitch: true, youtube: true, kick: true } });
    for (const platform of ["twitch", "youtube", "kick"] as const) {
      const scopes: string[] = (await startConnect(platform)).searchParams.get("scope")?.split(" ") ?? [];
      expect(scopes).toEqual([...READ_SCOPES[platform], ...POST_SCOPES[platform]]);
      // Posting never asks for moderation.
      expect(scopes.join(" ")).not.toMatch(/manage|moderation:|channel:moderate/);
    }
  });

  it("says when the platform did not give the permission, and connects the channel for chat", async (): Promise<void> => {
    await saveSettings({ platforms: { twitch: true, youtube: false, kick: false } });
    fake.grantedScopes = READ_SCOPES.twitch;
    expect(await callback("twitch", (await startConnect("twitch")).searchParams.get("state") ?? "")).toBe(
      "chat_denied",
    );
    expect(await channelList()).toMatchObject({ twitch: "reconnect", youtube: "off", kick: "off" });
    fake.grantedScopes = [...READ_SCOPES.twitch, "user:write:chat"];
    expect(await callback("twitch", (await startConnect("twitch")).searchParams.get("state") ?? "")).toBe("connected");
    expect(await channelList()).toMatchObject({ twitch: "ready" });
    const body = JSON.stringify(await (await call("GET", "channels", { user: "owner" })).json());
    expect(body).not.toContain("user:write:chat");
  });

  it("pauses YouTube posting when a post would pass 80% of a budget", async (): Promise<void> => {
    await addConnection("youtube", [...READ_SCOPES.youtube, ...POST_SCOPES.youtube]);
    await saveSettings({ platforms: { twitch: false, youtube: true, kick: false } });
    expect((await channelList()).youtube).toBe("ready");
    const { day: quota, resetAt } = quotaDay(Date.now());
    await env.DB.prepare("INSERT INTO app_rate_limits (key,count,window_start) VALUES (?,?,?)")
      .bind(`youtube-quota:${quota}`, YOUTUBE_DAILY_BUDGET * YOUTUBE_LOW_BUDGET_SHARE - 19, resetAt)
      .run();
    expect((await channelList()).youtube).toBe("paused");
  });
});

describe("the answers in live chat", (): void => {
  it("answers !schedule on Twitch as the streamer, in reply to the message, with the link", async (): Promise<void> => {
    await addConnection("twitch", [...READ_SCOPES.twitch, "user:write:chat"]);
    await env.DB.prepare(
      `INSERT INTO stream_events (id,streamer_id,title,starts_at,duration_min,platform,url,tz,created_at,updated_at)
        VALUES ('next',?,'Boss rush',?,60,'twitch','https://twitch.tv/host','UTC',1,1)`,
    )
      .bind(page, Date.now() + 3 * 3_600_000)
      .run();
    await on("twitch");
    await deliver([chat("!schedule", { id: "m1" })]);
    expect(posts()).toHaveLength(1);
    const [{ call: request, body }] = posts();
    expect(request.url.toString()).toBe("https://api.twitch.tv/helix/chat/messages");
    expect(request.headers.get("Authorization")).toBe("Bearer twitch-stored-access");
    expect(request.headers.get("Client-Id")).toBe("twitch-client");
    expect(body).toMatchObject({ broadcaster_id: "111", sender_id: "111", reply_parent_message_id: "m1" });
    expect(postText(0)).toBe(`Next stream: Boss rush, in 3 hours. Schedule: ${origin}/@host_page?view=schedule`);
  });

  it("never answers a message that is not live, a snapshot, or a platform without posting", async (): Promise<void> => {
    await addConnection("twitch", [...READ_SCOPES.twitch, "user:write:chat"]);
    await addConnection("kick", READ_SCOPES.kick);
    await on("twitch");
    await deliver([chat("!poll", { live: false })]);
    await deliver([chat("!poll", { platform: "kick" })], "kick");
    await deliver([chat("hello !topic"), chat("!build")]);
    expect(posts()).toHaveLength(0);
  });

  it("posts nothing while the channels are off", async (): Promise<void> => {
    await addConnection("twitch", [...READ_SCOPES.twitch, "user:write:chat"]);
    await on("twitch");
    env.CHANNELS_OFF = "1";
    await ingest
      .get(ingest.idFromName(page))
      .fetch(`https://channel-ingest.internal/chat-bot-config?streamerId=${page}`, { method: "POST" });
    const host = (ingest.entry(page).room as unknown as { chatBot: { receive: (event: ActivityChat) => void } })
      .chatBot;
    host.receive(chat("!poll"));
    await state().drain();
    expect(posts()).toHaveLength(0);
    env.CHANNELS_OFF = undefined;
    env.APP_ENV = "test";
    host.receive(chat("!poll"));
    await state().drain();
    expect(posts()).toHaveLength(0);
    env.APP_ENV = undefined;
    host.receive(chat("!poll"));
    await state().drain();
    expect(posts()).toHaveLength(1);
  });

  it("waits the cooldown of a command and gives one viewer one answer a minute", async (): Promise<void> => {
    await addConnection("twitch", [...READ_SCOPES.twitch, "user:write:chat"]);
    await on("twitch", {
      poll: { enabled: true, cooldownSec: 5 },
      topic: { enabled: false, cooldownSec: 30 },
    });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      await deliver([chat("!poll", { user: "a" })]);
      await deliver([chat("!poll", { user: "b" })]);
      expect(posts()).toHaveLength(1);
      expect(postText(0)).toBe(`No poll right now. All polls: ${origin}/@host_page?view=polls`);
      vi.advanceTimersByTime(6_000);
      await deliver([chat("!poll", { user: "a" })]);
      expect(posts()).toHaveLength(1);
      await deliver([chat("!poll", { user: "b" })]);
      expect(posts()).toHaveLength(2);
      // A command that the owner turned off gives no answer.
      vi.advanceTimersByTime(61_000);
      await deliver([chat("!topic", { user: "c" })]);
      expect(posts()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("posts at most one message each second on one platform, and answers Kick as the streamer", async (): Promise<void> => {
    await addConnection("kick", [...READ_SCOPES.kick, "chat:write"]);
    await on("kick");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      await deliver([chat("!poll", { id: "k1", platform: "kick" })], "kick");
      await deliver([chat("!topic", { platform: "kick" })], "kick");
      expect(posts()).toHaveLength(1);
      vi.advanceTimersByTime(POST_GAP_MS);
      await deliver([chat("!schedule", { platform: "kick" })], "kick");
      expect(posts()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
    expect(posts()[0].call.url.toString()).toBe("https://api.kick.com/public/v1/chat");
    expect(posts()[0].body).toMatchObject({ type: "user", broadcaster_user_id: 111, reply_to_message_id: "k1" });
  });

  it("answers !topic with the topic on stream, and clips a long title but keeps the link", async (): Promise<void> => {
    await addConnection("twitch", [...READ_SCOPES.twitch, "user:write:chat"]);
    await env.DB.prepare(
      "INSERT INTO entries (id,streamer_id,author_id,kind,title,body,category,created_at) VALUES ('t1',?,'viewer','topic',?,'B','Gaming',1)",
    )
      .bind(page, `!ban ${"long ".repeat(31)}`.trim())
      .run();
    await setLayers({
      ...DEFAULT_LAYERS,
      items: { ...DEFAULT_LAYERS.items, topic: { ...DEFAULT_LAYERS.items.topic, enabled: true, ref: "t1" } },
      cells: { ...DEFAULT_LAYERS.cells, horizontal: { ...emptyCells(), topic: { c: 0, r: 0, w: 8, h: 4 } } },
    });
    await on("twitch");
    await deliver([chat("!topic")]);
    const text: string = postText(0);
    expect(text.startsWith("Topic on stream: !ban long")).toBe(true);
    expect(text.endsWith(`${origin}/@host_page?view=topics&entry=t1`)).toBe(true);
    expect([...new Intl.Segmenter().segment(text)].length).toBeLessThanOrEqual(200);
  });

  it("spends 20 YouTube units for a post, and stops at 80% of a budget", async (): Promise<void> => {
    await addConnection("youtube", [...READ_SCOPES.youtube, ...POST_SCOPES.youtube]);
    await state().storage.put("youtube", {
      liveChatId: "chat-1",
      pageToken: null,
      backoffMs: 0,
      nextPollAt: Date.now() + day,
      nameAt: Date.now(),
      live: true,
    });
    await on("youtube");
    await deliver([chat("!schedule", { platform: "youtube" })], "youtube");
    expect(posts()).toHaveLength(1);
    expect(posts()[0].body).toMatchObject({ snippet: { liveChatId: "chat-1", type: "textMessageEvent" } });
    expect(Object.keys(posts()[0].body)).toEqual(["snippet"]);
    expect(postText(0)).toMatch(/^No stream is scheduled\. Schedule: /);
    const { day: quota } = quotaDay(Date.now());
    const row = await env.DB.prepare("SELECT count FROM app_rate_limits WHERE key=?")
      .bind(`youtube-quota:${quota}:${page}`)
      .first<{ count: number }>();
    expect(row?.count).toBe(20);
    await env.DB.prepare("UPDATE app_rate_limits SET count=? WHERE key=?")
      .bind(YOUTUBE_PAGE_DAILY_BUDGET * YOUTUBE_LOW_BUDGET_SHARE - 10, `youtube-quota:${quota}:${page}`)
      .run();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + POST_GAP_MS });
    try {
      await deliver([chat("!poll", { platform: "youtube", user: "other" })], "youtube");
    } finally {
      vi.useRealTimers();
    }
    expect(posts()).toHaveLength(1);
    // Below the line, the next post goes out.
    await env.DB.prepare("UPDATE app_rate_limits SET count=? WHERE key=?")
      .bind(YOUTUBE_PAGE_DAILY_BUDGET * YOUTUBE_LOW_BUDGET_SHARE - 20, `youtube-quota:${quota}:${page}`)
      .run();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * POST_GAP_MS });
    try {
      await deliver([chat("!topic", { platform: "youtube", user: "third" })], "youtube");
    } finally {
      vi.useRealTimers();
    }
    expect(posts()).toHaveLength(2);
  });

  it("marks the connection for a new authorization after a 401, and waits after a 429", async (): Promise<void> => {
    await addConnection("twitch", [...READ_SCOPES.twitch, "user:write:chat"]);
    await addConnection("kick", [...READ_SCOPES.kick, "chat:write"]);
    await saveSettings({ platforms: { twitch: true, youtube: false, kick: true } });
    vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    fake.chatPostStatus = 401;
    await deliver([chat("!poll")]);
    const row = await env.DB.prepare("SELECT status FROM channel_connections WHERE platform='twitch'").first<{
      status: string;
    }>();
    expect(row?.status).toBe("needs_reauth");
    fake.chatPostStatus = 429;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      await deliver([chat("!poll", { platform: "kick" })], "kick");
      fake.chatPostStatus = 200;
      vi.advanceTimersByTime(10_000);
      await deliver([chat("!topic", { platform: "kick" })], "kick");
      expect(posts()).toHaveLength(2);
      vi.advanceTimersByTime(RATE_LIMIT_WAIT_MS);
      await deliver([chat("!schedule", { platform: "kick" })], "kick");
      expect(posts()).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a new authorization when the token of a post in flight is refused", async (): Promise<void> => {
    await addConnection("twitch", [...READ_SCOPES.twitch, "user:write:chat"]);
    await on("twitch");
    vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    // A reconnect stores new tokens while the post is in flight. The platform then refuses the old token.
    const inner: typeof fetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (new URL(input instanceof Request ? input.url : input.toString()).pathname === "/helix/chat/messages") {
        await env.DB.batch([
          await tokenStatement(
            env,
            "conn-twitch",
            "twitch",
            { accessToken: "twitch-new-access", refreshToken: "twitch-new-refresh", expiresAt: Date.now() + 3_600_000 },
            Date.now(),
          ),
        ]);
        fake.chatPostStatus = 401;
      }
      return inner(input, init);
    });
    await deliver([chat("!poll")]);
    expect(posts()).toHaveLength(1);
    const row = await env.DB.prepare("SELECT status FROM channel_connections WHERE platform='twitch'").first<{
      status: string;
    }>();
    expect(row?.status).toBe("active");
  });

  it("posts one second apart also when two commands wait for one token refresh", async (): Promise<void> => {
    await addConnection("kick", [...READ_SCOPES.kick, "chat:write"]);
    await env.DB.batch([
      await tokenStatement(
        env,
        "conn-kick",
        "kick",
        { accessToken: "kick-old-access", refreshToken: "kick-stored-refresh", expiresAt: Date.now() - 1_000 },
        100,
      ),
    ]);
    await on("kick");
    let release = (): void => undefined;
    const held = new Promise<void>((resolve): void => {
      release = resolve;
    });
    fake.duringRefresh = (): Promise<void> => held;
    const sentAt: number[] = [];
    const inner: typeof fetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.hostname === "api.kick.com" && url.pathname === "/public/v1/chat") sentAt.push(performance.now());
      return inner(input, init);
    });
    const send = (text: string): Promise<Response> =>
      ingest
        .get(ingest.idFromName(page))
        .fetch(`https://channel-ingest.internal/event?${new URLSearchParams({ streamerId: page, platform: "kick" })}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            deliveryId: crypto.randomUUID(),
            channelId: "111",
            events: [chat(text, { platform: "kick" })],
          }),
        });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      expect((await send("!poll")).status).toBeLessThan(300);
      // The second command arrives one second later: both wait for the refresh that the first one started.
      vi.advanceTimersByTime(POST_GAP_MS);
      expect((await send("!topic")).status).toBeLessThan(300);
      release();
      await state().drain();
    } finally {
      vi.useRealTimers();
    }
    expect(sentAt).toHaveLength(2);
    expect(sentAt[1] - sentAt[0]).toBeGreaterThanOrEqual(POST_GAP_MS - 20);
  });

  it("sends no waiting answer while the platform asks to wait after a 429", async (): Promise<void> => {
    await addConnection("kick", [...READ_SCOPES.kick, "chat:write"]);
    await env.DB.batch([
      await tokenStatement(
        env,
        "conn-kick",
        "kick",
        { accessToken: "kick-old-access", refreshToken: "kick-stored-refresh", expiresAt: Date.now() - 1_000 },
        100,
      ),
    ]);
    await on("kick");
    vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve): void => {
      release = resolve;
    });
    fake.duringRefresh = (): Promise<void> => held;
    fake.chatPostStatus = 429;
    const send = (text: string): Promise<Response> =>
      ingest
        .get(ingest.idFromName(page))
        .fetch(`https://channel-ingest.internal/event?${new URLSearchParams({ streamerId: page, platform: "kick" })}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            deliveryId: crypto.randomUUID(),
            channelId: "111",
            events: [chat(text, { platform: "kick" })],
          }),
        });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      expect((await send("!poll")).status).toBeLessThan(300);
      vi.advanceTimersByTime(POST_GAP_MS);
      expect((await send("!topic")).status).toBeLessThan(300);
      // Both answers wait for one refresh. The first post gets a 429, so the second one is not sent.
      release();
      await state().drain();
    } finally {
      vi.useRealTimers();
    }
    expect(posts()).toHaveLength(1);
  });

  it("sends no waiting answer after an admin suspends the page", async (): Promise<void> => {
    await addConnection("kick", [...READ_SCOPES.kick, "chat:write"]);
    await env.DB.batch([
      await tokenStatement(
        env,
        "conn-kick",
        "kick",
        { accessToken: "kick-old-access", refreshToken: "kick-stored-refresh", expiresAt: Date.now() - 1_000 },
        100,
      ),
    ]);
    await on("kick");
    let release = (): void => undefined;
    const held = new Promise<void>((resolve): void => {
      release = resolve;
    });
    fake.duringRefresh = (): Promise<void> => held;
    const stub = ingest.get(ingest.idFromName(page));
    const query = (platform: ActivityPlatform): string =>
      new URLSearchParams({ streamerId: page, platform }).toString();
    const response = await stub.fetch(`https://channel-ingest.internal/event?${query("kick")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deliveryId: crypto.randomUUID(),
        channelId: "111",
        events: [chat("!poll", { platform: "kick" })],
      }),
    });
    expect(response.status).toBeLessThan(300);
    // The answer waits for the token refresh while an admin suspends the page.
    await env.DB.prepare("UPDATE streamers SET status='suspended' WHERE id=?").bind(page).run();
    const changed = await stub.fetch(`https://channel-ingest.internal/page-status?${query("kick")}`, {
      method: "POST",
    });
    expect(changed.status).toBeLessThan(300);
    release();
    await state().drain();
    expect(posts()).toHaveLength(0);
  });

  it("starts the wait after a 429 when the 429 arrives, also after a slow answer", async (): Promise<void> => {
    await addConnection("kick", [...READ_SCOPES.kick, "chat:write"]);
    await env.DB.batch([
      await tokenStatement(
        env,
        "conn-kick",
        "kick",
        { accessToken: "kick-old-access", refreshToken: "kick-stored-refresh", expiresAt: Date.now() - 1_000 },
        100,
      ),
    ]);
    await on("kick");
    vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve): void => {
      release = resolve;
    });
    fake.duringRefresh = (): Promise<void> => held;
    fake.chatPostStatus = 429;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      const response = await ingest
        .get(ingest.idFromName(page))
        .fetch(`https://channel-ingest.internal/event?${new URLSearchParams({ streamerId: page, platform: "kick" })}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            deliveryId: crypto.randomUUID(),
            channelId: "111",
            events: [chat("!poll", { platform: "kick" })],
          }),
        });
      expect(response.status).toBeLessThan(300);
      // The refresh takes longer than the wait after a 429. The post then gets a 429.
      vi.advanceTimersByTime(RATE_LIMIT_WAIT_MS + 1_000);
      release();
      await state().drain();
      expect(posts()).toHaveLength(1);
      fake.chatPostStatus = 200;
      vi.advanceTimersByTime(POST_GAP_MS);
      await deliver([chat("!topic", { platform: "kick" })], "kick");
      expect(posts()).toHaveLength(1);
      vi.advanceTimersByTime(RATE_LIMIT_WAIT_MS);
      await deliver([chat("!schedule", { platform: "kick" })], "kick");
      expect(posts()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the posting permission of a reconnect when the old token of a post gets a 403", async (): Promise<void> => {
    await addConnection("twitch", [...READ_SCOPES.twitch, "user:write:chat"]);
    await on("twitch");
    vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    // A reconnect stores new tokens with the posting scope while the post is in flight. The old token gets a 403.
    const inner: typeof fetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (new URL(input instanceof Request ? input.url : input.toString()).pathname === "/helix/chat/messages") {
        await env.DB.batch([
          await tokenStatement(
            env,
            "conn-twitch",
            "twitch",
            { accessToken: "twitch-new-access", refreshToken: "twitch-new-refresh", expiresAt: Date.now() + 3_600_000 },
            Date.now(),
          ),
        ]);
        fake.chatPostStatus = 403;
      }
      return inner(input, init);
    });
    await deliver([chat("!poll")]);
    expect(posts()).toHaveLength(1);
    expect((await channelList()).twitch).toBe("ready");
  });

  it("spends no YouTube units for an answer that is dropped before its send", async (): Promise<void> => {
    await addConnection("youtube", [...READ_SCOPES.youtube, ...POST_SCOPES.youtube]);
    await env.DB.batch([
      await tokenStatement(
        env,
        "conn-youtube",
        "youtube",
        { accessToken: "youtube-old-access", refreshToken: "youtube-stored-refresh", expiresAt: Date.now() - 1_000 },
        100,
      ),
    ]);
    await state().storage.put("youtube", {
      liveChatId: "chat-1",
      pageToken: null,
      backoffMs: 0,
      nextPollAt: Date.now() + day,
      nameAt: Date.now(),
      live: true,
    });
    await on("youtube");
    let release = (): void => undefined;
    const held = new Promise<void>((resolve): void => {
      release = resolve;
    });
    fake.duringRefresh = (): Promise<void> => held;
    const response = await ingest
      .get(ingest.idFromName(page))
      .fetch(
        `https://channel-ingest.internal/event?${new URLSearchParams({ streamerId: page, platform: "youtube" })}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            deliveryId: crypto.randomUUID(),
            channelId: "UCchannel1",
            events: [chat("!poll", { platform: "youtube" })],
          }),
        },
      );
    expect(response.status).toBeLessThan(300);
    expect((await saveSettings({ platforms: { twitch: false, youtube: false, kick: false } })).status).toBe(200);
    release();
    await state().drain();
    expect(posts()).toHaveLength(0);
    const { day: quota } = quotaDay(Date.now());
    const row = await env.DB.prepare("SELECT count FROM app_rate_limits WHERE key=?")
      .bind(`youtube-quota:${quota}:${page}`)
      .first<{ count: number }>();
    expect(row?.count ?? 0).toBe(0);
  });

  it("sends no answer that waited while the owner turned posting off", async (): Promise<void> => {
    await addConnection("kick", [...READ_SCOPES.kick, "chat:write"]);
    await env.DB.batch([
      await tokenStatement(
        env,
        "conn-kick",
        "kick",
        { accessToken: "kick-old-access", refreshToken: "kick-stored-refresh", expiresAt: Date.now() - 1_000 },
        100,
      ),
    ]);
    await on("kick");
    let release = (): void => undefined;
    const held = new Promise<void>((resolve): void => {
      release = resolve;
    });
    fake.duringRefresh = (): Promise<void> => held;
    const response = await ingest
      .get(ingest.idFromName(page))
      .fetch(`https://channel-ingest.internal/event?${new URLSearchParams({ streamerId: page, platform: "kick" })}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deliveryId: crypto.randomUUID(),
          channelId: "111",
          events: [chat("!poll", { platform: "kick" })],
        }),
      });
    expect(response.status).toBeLessThan(300);
    // The answer waits for the token refresh while the owner turns posting off.
    expect((await saveSettings({ platforms: { twitch: false, youtube: false, kick: false } })).status).toBe(200);
    release();
    await state().drain();
    expect(posts()).toHaveLength(0);
  });

  it("asks for a reconnect after the platform refuses a post, and logs no text or ID", async (): Promise<void> => {
    await addConnection("twitch", [...READ_SCOPES.twitch, "user:write:chat"]);
    await on("twitch");
    const warn = vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    fake.chatPostStatus = 403;
    await deliver([chat("!schedule", { user: "secret-user" })]);
    expect(posts()).toHaveLength(1);
    expect((await channelList()).twitch).toBe("reconnect");
    const logged: string = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("chat_bot_post_failed");
    expect(logged).not.toMatch(/secret-user|Next stream|stored-access/);
  });
});
