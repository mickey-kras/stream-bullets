import { z } from "zod";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import type { AppEnv } from "../../app/env";
import type { ActivityChat, ActivityPlatform } from "../../app/lib/activity";
import { chatBotPatchSchema } from "../../app/lib/chat-bot";
import { storedLayersText, type OverlayLayers } from "../../app/lib/overlay-layers";
import { ChannelIngest } from "../../app/server/channel-ingest";
import { tokenStatement } from "../../app/server/channel-tokens.server";
import { loader as callbackLoader } from "../../app/routes/channels-callback";
import { apiCaller } from "./api";
import {
  installFakeProviders,
  TWITCH_SCOPES,
  TWITCH_SUPPORT_SCOPES,
  type FakeProviders,
  type ProviderCall,
} from "./channels";
import { createTestDatabase, type TestDatabase } from "./database";
import { installWorkersRuntime, RoomNamespace, type RoomState } from "./room";

/**
 * The page, the owner and the fake platforms of the chatbot tests (docs/chat-bot.md). A test file calls
 * `useChatBotHarness()` once at its top level, after `vi.mock("cloudflare:workers", () => import("./helpers/room"))`.
 */

export const origin = "https://bot.example.test";
export const secret = "test-only-secret-7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d";
export const page = "60000000-0000-4000-8000-000000000001";
export const frozenPage = "60000000-0000-4000-8000-000000000002";
const tokenKeys = `k1:${btoa(String.fromCodePoint(...new Uint8Array(32).fill(5)))}`;
export const day = 86_400_000;
export const READ_SCOPES: Record<ActivityPlatform, string[]> = {
  twitch: [...TWITCH_SCOPES, ...TWITCH_SUPPORT_SCOPES],
  youtube: ["https://www.googleapis.com/auth/youtube.readonly"],
  kick: ["user:read", "channel:read", "events:subscribe"],
  instagram: ["instagram_basic", "instagram_manage_comments", "pages_show_list", "pages_read_engagement"],
};

/** Settings as the API takes them: each missing field takes its default. */
export type SettingsInput = z.input<typeof chatBotPatchSchema>;

/** The test database, the fake platforms, the ingest objects, and the steps that the chatbot tests share. */
export interface ChatBotHarness {
  readonly env: AppEnv;
  readonly fake: FakeProviders;
  readonly ingest: RoomNamespace<ChannelIngest>;
  call: ReturnType<typeof apiCaller>["call"];
  chat: (
    text: string,
    options?: { id?: string; user?: string; platform?: ActivityPlatform; live?: boolean },
  ) => ActivityChat;
  state: () => RoomState;
  deliver: (events: ActivityChat[], platform?: ActivityPlatform) => Promise<void>;
  posts: () => { call: ProviderCall; body: Record<string, unknown> }[];
  postText: (index: number) => string;
  addConnection: (platform: ActivityPlatform, scopes: readonly string[]) => Promise<void>;
  saveSettings: (settings: SettingsInput, user?: string) => Promise<Response>;
  on: (platform: ActivityPlatform, builtins?: SettingsInput["builtins"]) => Promise<void>;
  channelList: () => Promise<Record<string, string>>;
  startConnect: (platform: ActivityPlatform) => Promise<URL>;
  callback: (platform: ActivityPlatform, state_: string) => Promise<string | null>;
  setLayers: (layers: OverlayLayers) => Promise<void>;
}

export function useChatBotHarness(): ChatBotHarness {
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

  return {
    get env(): AppEnv {
      return env;
    },
    get fake(): FakeProviders {
      return fake;
    },
    get ingest(): RoomNamespace<ChannelIngest> {
      return ingest;
    },
    call,
    chat,
    state,
    deliver,
    posts,
    postText,
    addConnection,
    saveSettings,
    on,
    channelList,
    startConnect,
    callback,
    setLayers,
  };
}
