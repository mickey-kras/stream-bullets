import { vi } from "vitest";

/**
 * Stands in for the Twitch, Google, Kick and Meta endpoints the channel code calls (app/server/channel-providers.server.ts).
 * Each response follows the documented shape. Tests change `fake` to make a provider refuse or fail.
 */

export interface ProviderCall {
  method: string;
  url: URL;
  body: string;
  headers: Headers;
}

export interface FakeProviders {
  calls: ProviderCall[];
  /** Status for each publish call to a Twitch segment or a YouTube broadcast or video, when set. */
  publishStatus: number | null;
  /** The Google reason of a refused publish call. */
  publishReason: string | null;
  /** Search Categories answers. */
  categories: { id: string; name: string; box_art_url: string }[];
  /** Status for each YouTube videos call, when set: the broadcast calls still work. */
  videoStatus: number | null;
  /** The snippet of each YouTube video: videos.list reads it, and videos.update replaces it. */
  video: { categoryId: string; tags?: string[]; defaultAudioLanguage?: string };
  /** Status for every token request (code exchange and refresh). */
  tokenStatus: number;
  /** Status for refresh requests only, when set. */
  refreshStatus: number | null;
  /** Each refresh returns a new refresh token (`<platform>-refresh-<n>`). */
  refreshes: number;
  /**
   * The refresh token of each platform that the fake issued last. A rotated token replaces the one before it, as the
   * providers do, so a refresh with an older token gets `invalid_grant`. Before the first issue any token passes.
   */
  refreshTokens: Partial<Record<"twitch" | "youtube" | "kick", string>>;
  revokeStatus: number;
  subscribeStatus: number;
  /** Status for creating a subscription that only support events need, when set. Chat subscriptions go on. */
  supportStatus: number | null;
  /** Status for creating a subscription of the live signals, when set. The other subscriptions go on. */
  liveStatus: number | null;
  identity: Record<"twitch" | "youtube" | "kick", { id: string; name: string }> & {
    /** The Instagram professional account of the first Page, or null for a login without one. */
    instagram: { id: string; name: string } | null;
    /** The Meta user who logs in to Instagram: the grant that one revoke ends. */
    meta: string;
  };
  /** The comments of the Instagram live video, or null while the account is not live. */
  instagramComments: unknown[] | null;
  /** A Graph API error code for each live_media request, when set. */
  instagramError: number | null;
  /** Scopes the provider says it granted; null grants the scopes of chat, without the scopes of support events. */
  grantedScopes: string[] | null;
  /** Seconds an access token lives. */
  expiresIn: number;
  liveChatId: string | null;
  /** The video of the live broadcast in liveBroadcasts.list; null leaves the ID out, so the poll reads no web chat. */
  videoId: string | null;
  /** The YouTube web chat: the live_chat page, the get_live_chat answers in order (the last repeats), and a status. */
  webChat: { page: string; reads: unknown[]; status: number };
  /** Pages liveChat/messages returns in order; the last one repeats. */
  chatPages: { items: unknown[]; nextPageToken?: string; pollingIntervalMillis?: number; offlineAt?: string }[];
  /** Error reason for liveChat/messages, with status 403. */
  chatError: string | null;
  kickPublicKey: string | null;
  /** Fails the next matching request with a network error. */
  failNetwork: RegExp | null;
  /** The webhook subscriptions the providers hold: created, listed and deleted like the real APIs. */
  subscriptions: {
    platform: "twitch" | "kick";
    id: string;
    broadcaster: string;
    callback: string;
    type?: string;
    /** The Twitch status of the subscription; `enabled` when not set. */
    status?: string;
  }[];
  /** Status for listing subscriptions, when set. */
  listStatus: number | null;
  /** The next this many list requests fail with 500. */
  listFailures: number;
  /** Status for deleting subscriptions, when set. */
  deleteStatus: number | null;
  /** Runs while a refresh request is in flight, before the provider answers (to simulate a second writer). */
  duringRefresh: (() => Promise<void>) | null;
  /** Get Channel Stream Schedule pages in order (the last one repeats), or a status for every request. */
  twitchSchedule: unknown[] | number;
  /** The games Get Games returns (only the requested IDs), or a status for every request. */
  twitchGames: { id: string; box_art_url: string }[] | number;
  /** The answer of the Twitch and YouTube image hosts: a status, and the type of the bytes `[1, 2, 3]`. */
  image: { status: number; type: string };
  /** The items liveBroadcasts.list returns for `broadcastStatus=upcoming`, or a status for every request. */
  upcoming: unknown[] | number;
  /** The status of each chat post of the chatbot (Twitch, Kick and YouTube). */
  chatPostStatus: number;
  /** Twitch answers a post with `is_sent: false` (a dropped message). */
  chatPostDropped: boolean;
  /** The status of each moderation call (a delete, a timeout or a ban), when set. Else the platform takes it. */
  moderationStatus: number | null;
}

export const TWITCH_SCOPES = [
  "user:read:chat",
  "user:bot",
  "channel:bot",
  "moderator:read:blocked_terms",
  "moderator:read:chat_settings",
  "moderator:read:unban_requests",
  "moderator:read:banned_users",
  "moderator:read:chat_messages",
  "moderator:read:warnings",
  "moderator:read:moderators",
  "moderator:read:vips",
];

/** The scopes of support events. The server asks Twitch for them at each connect and reconnect. */
export const TWITCH_SUPPORT_SCOPES = ["moderator:read:followers", "channel:read:subscriptions", "bits:read"];

/** The Twitch subscription types and Kick events that only support events need. */
const SUPPORT_TYPES = [
  "channel.follow",
  "channel.subscribe",
  "channel.subscription.gift",
  "channel.subscription.message",
  "channel.cheer",
  "channel.raid",
  "channel.followed",
  "channel.subscription.new",
  "channel.subscription.renewal",
  "channel.subscription.gifts",
  "kicks.gifted",
];

/** The Twitch subscription types and the Kick event of the live signals. */
const LIVE_TYPES = ["stream.online", "stream.offline", "livestream.status.updated"];

/** The condition Twitch lists for a subscription: a raid names the channel that gets it. */
function twitchCondition(type: string, broadcaster: string): Record<string, string> {
  if (type === "channel.raid") return { from_broadcaster_user_id: "", to_broadcaster_user_id: broadcaster };
  return { broadcaster_user_id: broadcaster, user_id: broadcaster };
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

function platformOfToken(url: URL): "twitch" | "youtube" | "kick" {
  if (url.hostname === "id.twitch.tv") return "twitch";
  if (url.hostname === "oauth2.googleapis.com") return "youtube";
  return "kick";
}

/** The permissions that the configuration of the Meta app gives. */
export const INSTAGRAM_PERMISSIONS = [
  "instagram_basic",
  "instagram_manage_comments",
  "pages_show_list",
  "pages_read_engagement",
];

/** The Meta Graph API: the code and token exchanges, the permissions, the user, the Pages and the live video. */
function metaGraph(fake: FakeProviders, url: URL, method: string): Response {
  const path = url.pathname.replace(/^\/v27\.0/, "");
  if (path === "/oauth/access_token") {
    if (url.searchParams.get("grant_type") === "fb_exchange_token")
      return json({ access_token: "instagram-access", token_type: "bearer", expires_in: fake.expiresIn });
    if (fake.tokenStatus !== 200) return json({ error: { code: 100, message: "code" } }, fake.tokenStatus);
    return json({ access_token: "instagram-short", token_type: "bearer", expires_in: 3600 });
  }
  if (path === "/me/permissions") {
    if (method === "DELETE") return json({ success: fake.revokeStatus === 200 }, fake.revokeStatus);
    const granted = fake.grantedScopes ?? INSTAGRAM_PERMISSIONS;
    return json({ data: granted.map((permission: string) => ({ permission, status: "granted" })) });
  }
  if (path === "/me/accounts") {
    const account = fake.identity.instagram;
    return json({
      data: [
        {
          id: "page-1",
          ...(account ? { instagram_business_account: { id: account.id, username: account.name } } : {}),
        },
      ],
    });
  }
  if (path === "/me") return json({ id: fake.identity.meta });
  if (path.endsWith("/live_media")) {
    if (fake.instagramError !== null) return json({ error: { code: fake.instagramError, message: "nope" } }, 400);
    if (fake.instagramComments === null) return json({ data: [] });
    return json({ data: [{ id: "18000000000000001", comments: { data: fake.instagramComments } }] });
  }
  return json({ error: { code: 100, message: "unknown" } }, 404);
}

/** The answer of the fake providers to one request. */
export type ProviderFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Installs the fake as `fetch`. Undo with vi.unstubAllGlobals(). */
export function installFakeProviders(): FakeProviders {
  const { fake, fetch } = fakeProviders();
  vi.stubGlobal("fetch", fetch);
  return fake;
}

/** The fake and its `fetch`, for a caller that routes provider requests itself (tests/helpers/activity-harness.ts). */
export function fakeProviders(): { fake: FakeProviders; fetch: ProviderFetch } {
  const fake: FakeProviders = {
    calls: [],
    publishStatus: null,
    publishReason: null,
    categories: [],
    videoStatus: null,
    video: { categoryId: "22", tags: ["speedrun"], defaultAudioLanguage: "de" },
    tokenStatus: 200,
    refreshStatus: null,
    refreshes: 0,
    refreshTokens: {},
    revokeStatus: 200,
    subscribeStatus: 202,
    supportStatus: null,
    liveStatus: null,
    identity: {
      twitch: { id: "111", name: "TwitchHost" },
      youtube: { id: "UCchannel1", name: "Tube Host" },
      kick: { id: "333", name: "KickHost" },
      instagram: { id: "17841400000000001", name: "insta_host" },
      meta: "10200000000000001",
    },
    instagramComments: null,
    instagramError: null,
    grantedScopes: null,
    expiresIn: 3600,
    liveChatId: "chat-1",
    videoId: null,
    webChat: { page: "", reads: [], status: 200 },
    chatPages: [{ items: [], nextPageToken: "p1", pollingIntervalMillis: 1000 }],
    chatError: null,
    kickPublicKey: null,
    failNetwork: null,
    duringRefresh: null,
    subscriptions: [],
    listStatus: null,
    listFailures: 0,
    deleteStatus: null,
    twitchSchedule: 404,
    twitchGames: [],
    image: { status: 200, type: "image/jpeg" },
    upcoming: [],
    chatPostStatus: 200,
    chatPostDropped: false,
    moderationStatus: null,
  };
  let subscription = 0;
  let page = 0;
  let webReads = 0;
  const fetch: ProviderFetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = await request.text();
    fake.calls.push({ method: request.method, url, body, headers: request.headers });
    if (fake.failNetwork?.test(url.toString())) {
      fake.failNetwork = null;
      throw new TypeError("fetch failed");
    }
    const form = new URLSearchParams(body);
    const path = `${url.hostname}${url.pathname}`;
    if (
      path === "id.twitch.tv/oauth2/token" ||
      path === "oauth2.googleapis.com/token" ||
      path === "id.kick.com/oauth/token"
    ) {
      const platform = platformOfToken(url);
      if (form.get("grant_type") === "client_credentials")
        return json({ access_token: "twitch-app-token", expires_in: 1000 });
      const refreshing = form.get("grant_type") === "refresh_token";
      const status = refreshing ? (fake.refreshStatus ?? fake.tokenStatus) : fake.tokenStatus;
      // The hook runs while the refresh is in flight, whether the provider then accepts or refuses it.
      if (refreshing) await fake.duringRefresh?.();
      if (status !== 200) return json({ error: "invalid_grant" }, status);
      const current: string | undefined = fake.refreshTokens[platform];
      if (refreshing && current !== undefined && form.get("refresh_token") !== current)
        return json({ error: "invalid_grant" }, 400);
      if (refreshing) fake.refreshes += 1;
      const requested: Record<typeof platform, string[]> = {
        // Twitch gives each scope that the authorization URL asks for: the scopes of chat and of support events.
        twitch: [...TWITCH_SCOPES, ...TWITCH_SUPPORT_SCOPES],
        youtube: ["https://www.googleapis.com/auth/youtube.readonly"],
        kick: ["user:read", "channel:read", "events:subscribe"],
      };
      const scopes = fake.grantedScopes ?? requested[platform];
      const refreshToken: string = refreshing ? `${platform}-refresh-${fake.refreshes}` : `${platform}-refresh`;
      fake.refreshTokens[platform] = refreshToken;
      return json({
        access_token: refreshing ? `${platform}-access-${fake.refreshes}` : `${platform}-access`,
        refresh_token: refreshToken,
        expires_in: fake.expiresIn,
        token_type: "bearer",
        scope: platform === "twitch" ? scopes : scopes.join(" "),
      });
    }
    if (url.hostname === "graph.facebook.com") return metaGraph(fake, url, request.method);
    if (path === "api.twitch.tv/helix/users")
      return json({
        data: [{ id: fake.identity.twitch.id, login: "twitchhost", display_name: fake.identity.twitch.name }],
      });
    if (path === "www.googleapis.com/youtube/v3/channels")
      return json({ items: [{ id: fake.identity.youtube.id, snippet: { title: fake.identity.youtube.name } }] });
    if (path === "api.kick.com/public/v1/users")
      return json({
        data: [{ user_id: Number(fake.identity.kick.id), name: fake.identity.kick.name, email: "x@kick.test" }],
      });
    if (
      path === "api.twitch.tv/helix/eventsub/subscriptions" ||
      path === "api.kick.com/public/v1/events/subscriptions"
    ) {
      const platform = url.hostname === "api.twitch.tv" ? "twitch" : "kick";
      if (request.method === "DELETE") {
        if (fake.deleteStatus !== null) return json({ error: "nope" }, fake.deleteStatus);
        const index = fake.subscriptions.findIndex((item) => item.id === url.searchParams.get("id"));
        if (index < 0) return json({ error: "not found" }, 404);
        fake.subscriptions.splice(index, 1);
        return new Response(null, { status: 204 });
      }
      if (request.method === "GET") {
        if (fake.listStatus !== null) return json({ error: "nope" }, fake.listStatus);
        if (fake.listFailures > 0) {
          fake.listFailures -= 1;
          return json({ error: "nope" }, 500);
        }
        const broadcaster = url.searchParams.get(platform === "twitch" ? "user_id" : "broadcaster_user_id");
        const mine = fake.subscriptions.filter(
          (item) => item.platform === platform && item.broadcaster === broadcaster,
        );
        if (platform === "kick")
          return json({
            data: mine.map((item) => ({
              id: item.id,
              broadcaster_user_id: Number(item.broadcaster),
              method: "webhook",
              event: item.type ?? "chat.message.sent",
              version: 1,
            })),
          });
        return json({
          data: mine.map((item) => ({
            id: item.id,
            type: item.type ?? "channel.chat.message",
            status: item.status ?? "enabled",
            condition: twitchCondition(item.type ?? "channel.chat.message", item.broadcaster),
            transport: { method: "webhook", callback: item.callback },
          })),
          pagination: {},
        });
      }
      if (fake.subscribeStatus >= 400) return json({ error: "nope" }, fake.subscribeStatus);
      if (platform === "twitch") {
        const sub = JSON.parse(body) as {
          type: string;
          condition: { broadcaster_user_id?: string; to_broadcaster_user_id?: string };
          transport: { callback: string };
        };
        const broadcaster = sub.condition.broadcaster_user_id ?? sub.condition.to_broadcaster_user_id ?? "";
        if (fake.supportStatus !== null && SUPPORT_TYPES.includes(sub.type))
          return json({ error: "nope" }, fake.supportStatus);
        if (fake.liveStatus !== null && LIVE_TYPES.includes(sub.type)) return json({ error: "nope" }, fake.liveStatus);
        // Twitch refuses a second subscription of a type for the same condition while the first is enabled or pending.
        const live = ["enabled", "webhook_callback_verification_pending"];
        if (
          fake.subscriptions.some(
            (item) =>
              item.platform === "twitch" &&
              item.type === sub.type &&
              item.broadcaster === broadcaster &&
              live.includes(item.status ?? "enabled"),
          )
        )
          return json({ error: "Conflict" }, 409);
        subscription += 1;
        const id = `twitch-sub-${subscription}`;
        fake.subscriptions.push({
          platform,
          id,
          broadcaster,
          callback: sub.transport.callback,
          type: sub.type,
        });
        return json({ data: [{ id, status: "webhook_callback_verification_pending" }] }, 202);
      }
      const request_ = JSON.parse(body) as { broadcaster_user_id: number; events: { name: string }[] };
      if (fake.supportStatus !== null && request_.events.some((event) => SUPPORT_TYPES.includes(event.name)))
        return json({ error: "nope" }, fake.supportStatus);
      if (fake.liveStatus !== null && request_.events.some((event) => LIVE_TYPES.includes(event.name)))
        return json({ error: "nope" }, fake.liveStatus);
      const data = request_.events.map((event) => {
        subscription += 1;
        const id = `kick-sub-${subscription}`;
        fake.subscriptions.push({
          platform,
          id,
          broadcaster: String(request_.broadcaster_user_id),
          callback: "",
          type: event.name,
        });
        return { name: event.name, version: 1, subscription_id: id };
      });
      return json({ data });
    }
    if (
      path === "id.twitch.tv/oauth2/revoke" ||
      path === "oauth2.googleapis.com/revoke" ||
      path === "id.kick.com/oauth/revoke"
    )
      return new Response(null, { status: fake.revokeStatus });
    if (path === "api.twitch.tv/helix/schedule") {
      if (typeof fake.twitchSchedule === "number") return json({ error: "Not Found" }, fake.twitchSchedule);
      const after = url.searchParams.get("after");
      return json(fake.twitchSchedule[Math.min(after === null ? 0 : Number(after), fake.twitchSchedule.length - 1)]);
    }
    if (url.hostname === "static-cdn.jtvnw.net" || /^i\d?\.ytimg\.com$/.test(url.hostname)) {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: fake.image.status,
        headers: {
          "Content-Type": fake.image.type,
          ...(fake.image.status === 302 ? { Location: "https://example.com/" } : {}),
        },
      });
    }
    if (path === "api.twitch.tv/helix/games") {
      if (typeof fake.twitchGames === "number") return json({ error: "Error" }, fake.twitchGames);
      const ids = url.searchParams.getAll("id");
      return json({ data: fake.twitchGames.filter((game) => ids.includes(game.id)) });
    }
    const published: Response | null = publishAnswer(fake, request.method, path, url, body);
    if (published) return published;
    if (
      path === "www.googleapis.com/youtube/v3/liveBroadcasts" &&
      url.searchParams.get("broadcastStatus") === "upcoming"
    ) {
      if (typeof fake.upcoming === "number")
        return json({ error: { errors: [{ reason: "quotaExceeded" }] } }, fake.upcoming);
      // Pages of 50, with the index of the next item as the page token.
      const from = Number(url.searchParams.get("pageToken") ?? "0");
      const next = from + 50 < fake.upcoming.length ? { nextPageToken: String(from + 50) } : {};
      return json({ items: fake.upcoming.slice(from, from + 50), ...next });
    }
    if (path === "www.googleapis.com/youtube/v3/liveBroadcasts") {
      const video = fake.videoId === null ? {} : { id: fake.videoId };
      return json({ items: fake.liveChatId ? [{ ...video, snippet: { liveChatId: fake.liveChatId } }] : [] });
    }
    if (path === "www.youtube.com/live_chat" || path === "www.youtube.com/youtubei/v1/live_chat/get_live_chat") {
      if (fake.webChat.status !== 200) return new Response("unavailable", { status: fake.webChat.status });
      if (path === "www.youtube.com/live_chat")
        return new Response(fake.webChat.page, { headers: { "Content-Type": "text/html" } });
      const read = fake.webChat.reads[Math.min(webReads, fake.webChat.reads.length - 1)];
      webReads += 1;
      return json(read);
    }
    const moderation: boolean =
      (request.method === "DELETE" &&
        (path === "api.twitch.tv/helix/moderation/chat" ||
          path.startsWith("api.kick.com/public/v1/chat/") ||
          path === "www.googleapis.com/youtube/v3/liveChat/messages")) ||
      (request.method === "POST" &&
        (path === "api.twitch.tv/helix/moderation/bans" ||
          path === "api.kick.com/public/v1/moderation/bans" ||
          path === "www.googleapis.com/youtube/v3/liveChat/bans"));
    if (moderation) {
      if (fake.moderationStatus !== null) return json({ message: "refused" }, fake.moderationStatus);
      return request.method === "DELETE" ? new Response(null, { status: 204 }) : json({ data: [{}] });
    }
    if (
      request.method === "POST" &&
      (path === "api.twitch.tv/helix/chat/messages" ||
        path === "api.kick.com/public/v1/chat" ||
        path === "www.googleapis.com/youtube/v3/liveChat/messages")
    ) {
      if (fake.chatPostStatus !== 200) return json({ message: "refused" }, fake.chatPostStatus);
      if (url.hostname === "api.twitch.tv")
        return json({ data: [{ message_id: "bot-1", is_sent: !fake.chatPostDropped }] });
      if (url.hostname === "api.kick.com") return json({ data: { is_sent: true, message_id: "bot-1" } });
      return json({ id: "bot-1", snippet: { type: "textMessageEvent" } });
    }
    if (path === "www.googleapis.com/youtube/v3/liveChat/messages") {
      if (fake.chatError) return json({ error: { errors: [{ reason: fake.chatError }] } }, 403);
      const result = fake.chatPages[Math.min(page, fake.chatPages.length - 1)];
      page += 1;
      return json(result);
    }
    if (path === "api.kick.com/public/v1/public-key")
      return fake.kickPublicKey ? json({ data: { public_key: fake.kickPublicKey } }) : json({ message: "down" }, 503);
    return json({ error: `unexpected ${request.method} ${path}` }, 599);
  };
  return { fake, fetch };
}

let published = 0;

/** The publish calls of docs/schedule-publishing.md, or null for another request. */
function publishAnswer(fake: FakeProviders, method: string, path: string, url: URL, body: string): Response | null {
  if (path === "api.twitch.tv/helix/search/categories") return json({ data: fake.categories, pagination: {} });
  const segment: boolean = path === "api.twitch.tv/helix/schedule/segment";
  const youtube: boolean =
    (path === "www.googleapis.com/youtube/v3/liveBroadcasts" && method !== "GET") ||
    path === "www.googleapis.com/youtube/v3/videos";
  if (!segment && !youtube) return null;
  if (fake.publishStatus !== null)
    return json(
      fake.publishReason ? { error: { errors: [{ reason: fake.publishReason }] } } : { message: "refused" },
      fake.publishStatus,
    );
  if (method === "DELETE") return new Response(null, { status: 204 });
  if (path === "www.googleapis.com/youtube/v3/videos") {
    if (fake.videoStatus !== null) return json({ message: "refused" }, fake.videoStatus);
    if (method === "GET") return json({ items: [{ id: url.searchParams.get("id"), snippet: fake.video }] });
    fake.video = (JSON.parse(body) as { snippet: FakeProviders["video"] }).snippet;
  }
  published += 1;
  if (segment)
    return json({
      data: {
        segments: [{ id: url.searchParams.get("id") ?? `seg-${published}`, start_time: "", title: "" }],
        broadcaster_id: "111",
        broadcaster_login: "TwitchHost",
      },
    });
  const sent = JSON.parse(body) as { id?: string };
  return json({ id: sent.id ?? `yt${published}`, snippet: {} });
}

/** A YouTube text message as liveChatMessages.list returns it. */
export function youtubeText(
  id: string,
  author: string,
  text: string,
  flags: Record<string, boolean> = {},
  publishedAt = "2026-11-12T10:00:00Z",
): unknown {
  return {
    id,
    snippet: {
      type: "textMessageEvent",
      publishedAt,
      displayMessage: text,
      textMessageDetails: { messageText: text },
    },
    authorDetails: { channelId: author, displayName: `Name ${author}`, ...flags },
  };
}
