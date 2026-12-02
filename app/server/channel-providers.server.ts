import { catch as withFallback, z } from "zod";
import type { AppEnv } from "../env";
import type { ActivityPlatform } from "../lib/activity";
import { KICK_SUPPORT_EVENTS, TWITCH_SUPPORT_TYPES, type TwitchSubscription } from "./channel-support";
import { KICK_EVENTS, twitchSubscriptions } from "./channel-subscription-types";
import { KICK_LIVE_EVENTS, TWITCH_LIVE_TYPES, liveRefused } from "./channel-live";
import type { ChannelTokens } from "./channel-tokens.server";
import { EXTERNAL_TIMEOUT_MS, HttpError } from "./http.server";

/**
 * The official OAuth and API calls for channel connections. Endpoints, scopes and fields follow each provider's
 * documentation as listed in docs/channel-connections.md. Error messages and logs never include provider bodies:
 * they can quote tokens or codes.
 */

/** The provider refused the token or the refresh token: the owner must connect the channel again. */
export class ReauthRequired extends Error {}

/** The provider answered with a failure that is not about the token (rate limit, quota, outage). */
export class ProviderError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string | null = null,
  ) {
    super(`Provider request failed (${status})`);
  }
}

interface Provider {
  authorizeUrl: string;
  tokenUrl: string;
  scopes: readonly string[];
  /** Twitch does not document PKCE for the authorization code flow; Google and Kick accept S256. */
  pkce: boolean;
  /** Extra authorization parameters. */
  extra: Readonly<Record<string, string>>;
}

export const PROVIDERS: Readonly<Record<ActivityPlatform, Provider>> = {
  twitch: {
    authorizeUrl: "https://id.twitch.tv/oauth2/authorize",
    tokenUrl: "https://id.twitch.tv/oauth2/token",
    // Read-only chat access for EventSub with an app token (channel.chat.*), and the read-only moderator scopes
    // that channel.moderate v2 requires. No chat posting and no moderation writes.
    scopes: [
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
    ],
    pkce: false,
    extra: { force_verify: "true" },
  },
  youtube: {
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: ["https://www.googleapis.com/auth/youtube.readonly"],
    pkce: true,
    // No include_granted_scopes: the channel token carries only the YouTube scope, never the sign-in scopes.
    extra: { access_type: "offline", prompt: "consent" },
  },
  kick: {
    authorizeUrl: "https://id.kick.com/oauth/authorize",
    tokenUrl: "https://id.kick.com/oauth/token",
    scopes: ["user:read", "channel:read", "events:subscribe"],
    pkce: true,
    extra: {},
  },
};

/** The scopes that only support events need. Each connect asks for them: without them a connection reads chat only. */
export const SUPPORT_SCOPES: Readonly<Record<ActivityPlatform, readonly string[]>> = {
  twitch: ["moderator:read:followers", "channel:read:subscriptions", "bits:read"],
  youtube: [],
  kick: [],
};

/** The OAuth client of a platform. The YouTube connection uses the Google sign-in client with its own redirect. */
export function providerClient(env: AppEnv, platform: ActivityPlatform): { id: string; secret: string } {
  const pairs: Record<ActivityPlatform, [string | undefined, string | undefined]> = {
    twitch: [env.TWITCH_CLIENT_ID, env.TWITCH_CLIENT_SECRET],
    youtube: [env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET],
    kick: [env.KICK_CLIENT_ID, env.KICK_CLIENT_SECRET],
  };
  const [id, secret] = pairs[platform];
  const twitchSecret = env.TWITCH_EVENTSUB_SECRET ?? "";
  if (!id || !secret || (platform === "twitch" && !/^[\x21-\x7e]{32,100}$/.test(twitchSecret)))
    throw new HttpError(503, "This platform is not configured.", "platform_unavailable");
  return { id, secret };
}

export function configuredPlatform(env: AppEnv, platform: ActivityPlatform): boolean {
  try {
    providerClient(env, platform);
    return true;
  } catch {
    return false;
  }
}

export function authorizationUrl(
  env: AppEnv,
  platform: ActivityPlatform,
  input: { state: string; redirectUri: string; codeChallenge: string; extraScopes?: readonly string[] },
): string {
  const provider = PROVIDERS[platform];
  const scopes: readonly string[] = [...provider.scopes, ...SUPPORT_SCOPES[platform], ...(input.extraScopes ?? [])];
  const url = new URL(provider.authorizeUrl);
  url.search = new URLSearchParams({
    client_id: providerClient(env, platform).id,
    redirect_uri: input.redirectUri,
    response_type: "code",
    scope: scopes.join(" "),
    state: input.state,
    ...(provider.pkce ? { code_challenge: input.codeChallenge, code_challenge_method: "S256" } : {}),
    ...provider.extra,
  }).toString();
  return url.toString();
}

const tokenSchema = z.object({
  access_token: z.string().min(1).max(4096),
  refresh_token: z.string().min(1).max(4096).optional(),
  expires_in: z.number().nonnegative().optional(),
  // Twitch sends an array; Google and Kick a space-separated string.
  scope: z.union([z.array(z.string()), z.string()]).optional(),
});

async function postForm(url: string, body: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
  });
}

async function tokenRequest(
  platform: ActivityPlatform,
  body: Record<string, string>,
  previousRefresh: string | null,
  now: number,
): Promise<ChannelTokens & { scopes: string[] }> {
  const response = await postForm(PROVIDERS[platform].tokenUrl, body);
  if (response.status === 400 || response.status === 401) throw new ReauthRequired();
  if (!response.ok) throw new ProviderError(response.status);
  const parsed = tokenSchema.safeParse(await response.json().catch((): null => null));
  if (!parsed.success) throw new ProviderError(502);
  const { scope } = parsed.data;
  return {
    accessToken: parsed.data.access_token,
    // Refresh tokens may change on every refresh (Twitch, Kick): always keep the newest one.
    refreshToken: parsed.data.refresh_token ?? previousRefresh,
    expiresAt: parsed.data.expires_in === undefined ? null : now + parsed.data.expires_in * 1000,
    scopes: Array.isArray(scope) ? scope : (scope ?? "").split(" ").filter(Boolean),
  };
}

export async function exchangeCode(
  env: AppEnv,
  platform: ActivityPlatform,
  input: { code: string; redirectUri: string; codeVerifier: string },
  now: number = Date.now(),
): Promise<ChannelTokens & { scopes: string[] }> {
  const client = providerClient(env, platform);
  return tokenRequest(
    platform,
    {
      client_id: client.id,
      client_secret: client.secret,
      code: input.code,
      grant_type: "authorization_code",
      redirect_uri: input.redirectUri,
      ...(PROVIDERS[platform].pkce ? { code_verifier: input.codeVerifier } : {}),
    },
    null,
    now,
  );
}

export async function refreshTokens(
  env: AppEnv,
  platform: ActivityPlatform,
  refreshToken: string,
  now: number = Date.now(),
): Promise<ChannelTokens> {
  const client = providerClient(env, platform);
  const tokens = await tokenRequest(
    platform,
    { client_id: client.id, client_secret: client.secret, grant_type: "refresh_token", refresh_token: refreshToken },
    refreshToken,
    now,
  );
  return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt };
}

/** Revokes the provider authorization. Returns whether the provider confirmed it. Never throws. */
export async function revokeToken(env: AppEnv, platform: ActivityPlatform, tokens: ChannelTokens): Promise<boolean> {
  try {
    const client = providerClient(env, platform);
    let response: Response;
    if (platform === "twitch") {
      response = await postForm("https://id.twitch.tv/oauth2/revoke", {
        client_id: client.id,
        token: tokens.accessToken,
      });
    } else if (platform === "youtube") {
      // Revoking the refresh token also ends its access tokens.
      response = await postForm("https://oauth2.googleapis.com/revoke", {
        token: tokens.refreshToken ?? tokens.accessToken,
      });
    } else {
      // Kick documents the parameters in the query string; the form body carries them too.
      const params = {
        token: tokens.refreshToken ?? tokens.accessToken,
        token_hint_type: tokens.refreshToken ? "refresh_token" : "access_token",
      };
      response = await postForm(`https://id.kick.com/oauth/revoke?${new URLSearchParams(params)}`, params);
    }
    return response.ok;
  } catch {
    return false;
  }
}

async function getJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Accept: "application/json", ...headers },
    signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
  });
  if (response.status === 401) throw new ReauthRequired();
  if (!response.ok) {
    const body: unknown = await response.json().catch((): null => null);
    throw new ProviderError(response.status, youtubeReason(body));
  }
  return response.json();
}

/** The first `error.errors[].reason` of a Google API error body, which names quota and chat states. */
function youtubeReason(body: unknown): string | null {
  const parsed = z
    .object({ error: z.object({ errors: z.array(z.object({ reason: z.string().max(64) })).min(1) }) })
    .safeParse(body);
  return parsed.success ? parsed.data.error.errors[0].reason : null;
}

const nameSchema = z.string().trim().min(1).max(100);
const externalIdSchema = z.union([z.string().regex(/^[\w-]{1,64}$/), z.number().int().nonnegative()]).transform(String);

/** The channel the token belongs to: the proof of ownership. Its id is the platform's stable id. */
export async function channelIdentity(
  env: AppEnv,
  platform: ActivityPlatform,
  accessToken: string,
): Promise<{ externalId: string; displayName: string }> {
  const auth = { Authorization: `Bearer ${accessToken}` };
  if (platform === "twitch") {
    const body = z
      .object({ data: z.array(z.object({ id: externalIdSchema, display_name: nameSchema })).length(1) })
      .parse(
        await getJson("https://api.twitch.tv/helix/users", { ...auth, "Client-Id": providerClient(env, platform).id }),
      );
    return { externalId: body.data[0].id, displayName: body.data[0].display_name };
  }
  if (platform === "youtube") {
    const body = z
      .object({ items: z.array(z.object({ id: externalIdSchema, snippet: z.object({ title: nameSchema }) })).min(1) })
      .parse(await getJson("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", auth));
    return { externalId: body.items[0].id, displayName: body.items[0].snippet.title };
  }
  const body = z
    .object({ data: z.array(z.object({ user_id: externalIdSchema, name: nameSchema })).length(1) })
    .parse(await getJson("https://api.kick.com/public/v1/users", auth));
  return { externalId: body.data[0].user_id, displayName: body.data[0].name };
}

/** An app access token for Twitch EventSub webhooks (client credentials). It is never stored. */
async function twitchAppToken(env: AppEnv): Promise<string> {
  const client = providerClient(env, "twitch");
  const response = await postForm("https://id.twitch.tv/oauth2/token", {
    client_id: client.id,
    client_secret: client.secret,
    grant_type: "client_credentials",
  });
  if (!response.ok) throw new ProviderError(response.status);
  return z.object({ access_token: z.string().min(1) }).parse(await response.json()).access_token;
}

const TWITCH_SUBSCRIPTIONS_URL = "https://api.twitch.tv/helix/eventsub/subscriptions";
const KICK_SUBSCRIPTIONS_URL = "https://api.kick.com/public/v1/events/subscriptions";

const twitchListSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string().min(1).max(64),
        type: z.string().max(100),
        status: z.string().max(64).optional(),
        condition: z.record(z.string(), z.unknown()),
        transport: z.object({ method: z.string(), callback: z.string().optional() }),
      }),
    )
    .max(100),
  pagination: z.object({ cursor: z.string().max(512).optional() }).optional(),
});

const kickListSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string().min(1).max(64),
        broadcaster_user_id: z.union([z.number(), z.string()]),
        event: z.string().max(100),
        method: z.string(),
      }),
    )
    .max(1000),
});

/** Whether a listed subscription delivers events, waits for its callback check, or is ended. */
export type SubscriptionHealth = "enabled" | "pending" | "unhealthy";

/** A provider subscription: its id, its event type and its health. */
export interface ProviderSubscription {
  id: string;
  type: string;
  health: SubscriptionHealth;
}

/** Twitch names the state of each subscription. Kick has no such field: it lists only live subscriptions. */
function twitchHealth(status: string | undefined): SubscriptionHealth {
  // A list without the documented status proves no failure: nothing is deleted on it.
  if (status === undefined || status === "enabled") return "enabled";
  return status === "webhook_callback_verification_pending" ? "pending" : "unhealthy";
}

async function listTwitchSubscriptions(
  env: AppEnv,
  externalId: string,
  callbackOrigin: string,
): Promise<ProviderSubscription[] | null> {
  const headers = {
    Authorization: `Bearer ${await twitchAppToken(env)}`,
    "Client-Id": providerClient(env, "twitch").id,
  };
  const subscriptions: ProviderSubscription[] = [];
  let cursor: string | undefined;
  // At most 10 pages of 100: far more than the thirteen subscriptions of one channel.
  for (let page = 0; page < 10; page++) {
    const url = new URL(TWITCH_SUBSCRIPTIONS_URL);
    url.searchParams.set("user_id", externalId);
    if (cursor) url.searchParams.set("after", cursor);
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS) });
    if (!response.ok) return null;
    const body = twitchListSchema.parse(await response.json());
    for (const item of body.data)
      if (
        item.transport.method === "webhook" &&
        item.transport.callback === `${callbackOrigin}/hooks/twitch` &&
        // A raid subscription names the channel in `to_broadcaster_user_id`.
        (item.condition.broadcaster_user_id === externalId || item.condition.to_broadcaster_user_id === externalId)
      )
        subscriptions.push({ id: item.id, type: item.type, health: twitchHealth(item.status) });
    cursor = body.pagination?.cursor;
    if (!cursor) return subscriptions;
  }
  return subscriptions;
}

/**
 * This app's webhook subscriptions for the channel at the provider, or null when the list cannot be
 * read. Twitch filters by user id with the app token; Kick by broadcaster with the broadcaster's token. Twitch
 * also checks the callback, so subscriptions of other deployments of the app stay untouched.
 */
export async function listSubscriptions(
  env: AppEnv,
  platform: ActivityPlatform,
  externalId: string,
  accessToken: string | null,
  callbackOrigin: string,
): Promise<ProviderSubscription[] | null> {
  if (platform === "youtube") return [];
  try {
    if (platform === "kick") {
      if (!accessToken) return null;
      const response = await fetch(`${KICK_SUBSCRIPTIONS_URL}?broadcaster_user_id=${encodeURIComponent(externalId)}`, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
        signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      return kickListSchema
        .parse(await response.json())
        .data.filter((item) => item.method === "webhook" && String(item.broadcaster_user_id) === externalId)
        .map((item): ProviderSubscription => ({ id: item.id, type: item.event, health: "enabled" }));
    }
    return await listTwitchSubscriptions(env, externalId, callbackOrigin);
  } catch {
    return null;
  }
}

/** What a subscribe call did. `refused`: the provider refused a type that only support events need. */
type Subscribed = { conflicts: string[]; refused: boolean };

/** Which subscriptions a call makes: the types a repair names in `only` (null: all), with or without support. */
type SubscribeScope = { only: readonly string[] | null; support: boolean };

/**
 * A Twitch 403 for a subscription: the broadcaster's authorization is missing for it. A live type and a support type
 * are optional, so their refusal throws nothing. Returns true for a refused support type: the support events go off.
 */
function twitchRefused(type: string): boolean {
  if (TWITCH_LIVE_TYPES.includes(type)) {
    liveRefused("twitch", type);
    return false;
  }
  if (TWITCH_SUPPORT_TYPES.includes(type)) return true;
  throw new ReauthRequired();
}

async function subscribeTwitch(
  env: AppEnv,
  externalId: string,
  callbackOrigin: string,
  created: string[],
  scope: SubscribeScope,
): Promise<Subscribed> {
  const token = await twitchAppToken(env);
  const conflicts: string[] = [];
  let refused = false;
  // A repair names the missing types in `only`; a connect creates all of them.
  const wanted = twitchSubscriptions(externalId, scope.support).filter(
    (item: TwitchSubscription): boolean => scope.only?.includes(item.type) ?? true,
  );
  for (const subscription of wanted) {
    const optional: boolean = TWITCH_SUPPORT_TYPES.includes(subscription.type);
    // After one refusal the support events go off: no further type of them is asked for.
    if (optional && refused) continue;
    const response = await fetch(TWITCH_SUBSCRIPTIONS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Client-Id": providerClient(env, "twitch").id,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...subscription,
        transport: {
          method: "webhook",
          callback: `${callbackOrigin}/hooks/twitch`,
          secret: env.TWITCH_EVENTSUB_SECRET,
        },
      }),
      signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
    });
    if (response.status === 409) {
      conflicts.push(subscription.type);
      continue;
    }
    // A 401 refuses the app token: no owner can repair that. The types of chat come first, so a 403 for a support
    // type or a live type leaves chat as it is.
    if (response.status === 403) {
      refused = twitchRefused(subscription.type) || refused;
      continue;
    }
    if (!response.ok) throw new ProviderError(response.status);
    const body = z
      .object({ data: z.array(z.object({ id: z.string().min(1).max(64) })).min(1) })
      .parse(await response.json());
    created.push(body.data[0].id);
  }
  return { conflicts, refused };
}

/** One Kick call for `events`. `refused`: a 401 or a 403. `partial`: an event got no subscription. */
async function subscribeKick(
  externalId: string,
  accessToken: string,
  events: readonly string[],
  created: string[],
): Promise<"ok" | "refused" | "partial"> {
  const response = await fetch(KICK_SUBSCRIPTIONS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      broadcaster_user_id: Number(externalId),
      events: events.map((name: string) => ({ name, version: 1 })),
      method: "webhook",
    }),
    signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
  });
  if (response.status === 401 || response.status === 403) return "refused";
  if (!response.ok) throw new ProviderError(response.status);
  const body = z
    .object({
      data: z.array(z.object({ subscription_id: z.string().max(64).nullish(), error: z.string().max(200).nullish() })),
    })
    .parse(await response.json());
  for (const item of body.data) if (item.subscription_id) created.push(item.subscription_id);
  return body.data.some((item) => !item.subscription_id) ? "partial" : "ok";
}

/** All types of chat, and no support events. */
const CHAT_ONLY: SubscribeScope = { only: null, support: false };

/**
 * Creates the provider subscriptions for a channel. Each id goes into `created` as soon as it exists, so a
 * failure part way through never loses one. `conflicts` names the Twitch types that already had a subscription:
 * the caller then lists the existing ones to adopt them. Twitch webhooks need an app token; Kick takes the
 * broadcaster's own token. YouTube has no push API: the ingest object polls its live chat instead.
 *
 * The types of chat are made first. A refusal of a type that only support events need throws nothing: the result
 * has `refused`, and the caller clears `support_events` of the connection. A refusal of a live type throws nothing
 * and changes nothing of the connection: it is logged as `channel_live_refused`.
 */
export async function subscribe(
  env: AppEnv,
  platform: ActivityPlatform,
  externalId: string,
  accessToken: string | null,
  callbackOrigin: string,
  created: string[],
  scope: SubscribeScope = CHAT_ONLY,
): Promise<Subscribed> {
  if (platform === "youtube") return { conflicts: [], refused: false };
  if (platform === "twitch") return subscribeTwitch(env, externalId, callbackOrigin, created, scope);
  if (!accessToken) throw new ReauthRequired();
  const wanted = (name: string): boolean => scope.only?.includes(name) ?? true;
  const chat: string[] = KICK_EVENTS.filter(wanted);
  if (chat.length > 0) {
    const result = await subscribeKick(externalId, accessToken, chat, created);
    if (result === "refused") throw new ReauthRequired();
    if (result === "partial") throw new ProviderError(502);
  }
  const support: string[] = scope.support ? KICK_SUPPORT_EVENTS.filter(wanted) : [];
  // Kick names no scope for these events, so a refusal of this call alone is about them, not about the token.
  const refused: boolean =
    support.length > 0 && (await subscribeKick(externalId, accessToken, support, created)) !== "ok";
  const live: string[] = KICK_LIVE_EVENTS.filter(wanted);
  if (live.length > 0 && (await subscribeKick(externalId, accessToken, live, created)) !== "ok")
    for (const type of live) liveRefused("kick", type);
  return { conflicts: [], refused };
}

/** Deletes the provider subscriptions. Returns the ids it could not delete. Never throws. */
export async function unsubscribe(
  env: AppEnv,
  platform: ActivityPlatform,
  ids: readonly string[],
  accessToken: string | null,
): Promise<string[]> {
  if (ids.length === 0) return [];
  // Kick deletes subscriptions only with the broadcaster's token.
  if (platform === "kick" && !accessToken) return [...ids];
  let headers: Record<string, string>;
  try {
    headers =
      platform === "twitch"
        ? { Authorization: `Bearer ${await twitchAppToken(env)}`, "Client-Id": providerClient(env, platform).id }
        : { Authorization: `Bearer ${accessToken}` };
  } catch {
    return [...ids];
  }
  const base = platform === "twitch" ? TWITCH_SUBSCRIPTIONS_URL : KICK_SUBSCRIPTIONS_URL;
  const failed: string[] = [];
  for (const id of ids) {
    try {
      const response = await fetch(`${base}?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers,
        signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
      });
      // 404: the provider already removed it.
      if (!response.ok && response.status !== 404) failed.push(id);
    } catch {
      failed.push(id);
    }
  }
  return failed;
}

/** The live chat of the channel's active broadcast, or null when it is not live. Costs 1 quota unit. */
export async function youtubeLiveChat(accessToken: string): Promise<string | null> {
  const body = z
    .object({ items: z.array(z.object({ snippet: z.object({ liveChatId: z.string().max(128).optional() }) })) })
    .parse(
      await getJson(
        "https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all",
        { Authorization: `Bearer ${accessToken}` },
      ),
    );
  return body.items.find((item) => item.snippet.liveChatId)?.snippet.liveChatId ?? null;
}

/** The amount of a Super Chat or a Super Sticker. The API sends the micros as a string of digits. */
const youtubeMoney = {
  amountMicros: z.union([z.string().regex(/^\d{1,16}$/), z.number().int().nonnegative()]).transform(Number),
  currency: z.string().max(8),
};

function youtubeDetail<Shape extends z.ZodRawShape>(shape: Shape) {
  return withFallback(z.object(shape).optional(), undefined);
}

export const youtubeMessageSchema = z.object({
  id: z.string().min(1).max(128),
  snippet: z.object({
    type: z.string().max(64),
    publishedAt: z.string().max(64).optional(),
    displayMessage: z.string().max(2000).optional(),
    textMessageDetails: z.object({ messageText: z.string().max(2000) }).optional(),
    messageDeletedDetails: z.object({ deletedMessageId: z.string().max(128) }).optional(),
    userBannedDetails: z
      .object({
        bannedUserDetails: z.object({ channelId: z.string().max(64) }),
        banType: z.string().max(32),
        banDurationSeconds: z.coerce.number().nonnegative().optional(),
      })
      .optional(),
    // The details of the support events. A detail that is not as the documentation says parses to `undefined`: it
    // must not refuse the item, because the item is one of a page of chat.
    superChatDetails: youtubeDetail({ ...youtubeMoney, userComment: z.string().max(2000).optional() }),
    superStickerDetails: youtubeDetail(youtubeMoney),
    newSponsorDetails: youtubeDetail({ isUpgrade: z.boolean().optional() }),
    memberMilestoneChatDetails: youtubeDetail({
      memberMonth: z.coerce.number().int().positive(),
      userComment: z.string().max(2000).optional(),
    }),
    membershipGiftingDetails: youtubeDetail({ giftMembershipsCount: z.coerce.number().int().positive() }),
  }),
  authorDetails: z
    .object({
      channelId: z.string().max(64),
      displayName: z.string().max(200),
      isVerified: z.boolean().optional(),
      isChatOwner: z.boolean().optional(),
      isChatSponsor: z.boolean().optional(),
      isChatModerator: z.boolean().optional(),
    })
    .optional(),
});
export type YoutubeMessage = z.infer<typeof youtubeMessageSchema>;

/** One page of live chat messages. Costs 5 quota units. */
export async function youtubeChatPage(
  accessToken: string,
  liveChatId: string,
  pageToken: string | null,
): Promise<{ items: YoutubeMessage[]; nextPageToken: string | null; pollingIntervalMillis: number; offline: boolean }> {
  const url = new URL("https://www.googleapis.com/youtube/v3/liveChat/messages");
  url.searchParams.set("liveChatId", liveChatId);
  url.searchParams.set("part", "id,snippet,authorDetails");
  url.searchParams.set("maxResults", "200");
  if (pageToken) url.searchParams.set("pageToken", pageToken);
  const body = z
    .object({
      items: z.array(z.unknown()).max(2000),
      nextPageToken: z.string().max(512).optional(),
      pollingIntervalMillis: z.number().nonnegative().optional(),
      offlineAt: z.string().max(64).optional(),
    })
    .parse(await getJson(url.toString(), { Authorization: `Bearer ${accessToken}` }));
  const items: YoutubeMessage[] = [];
  for (const item of body.items) {
    const parsed = youtubeMessageSchema.safeParse(item);
    if (parsed.success) items.push(parsed.data);
  }
  return {
    items,
    nextPageToken: body.nextPageToken ?? null,
    pollingIntervalMillis: body.pollingIntervalMillis ?? 5000,
    offline: body.offlineAt !== undefined,
  };
}

/**
 * The only image hosts a scheduled stream links to: the Twitch image CDN and the YouTube thumbnail hosts. A custom
 * thumbnail of a planned broadcast comes from `i9.ytimg.com` with a signed query.
 */
export const STREAM_IMAGE_URL =
  /^https:\/\/(static-cdn\.jtvnw\.net|i\d?\.ytimg\.com)\/[\w./-]{1,300}(\?[\w=&%.~-]{1,600})?$/;

/** A scheduled stream as a channel's platform lists it (app/server/schedule-import.server.ts). */
export const importedStreamSchema = z.object({
  // Twitch segment IDs are Base64 (about 108 characters, with `+`, `/` and `=`); YouTube video IDs are shorter.
  externalId: z.string().regex(/^[\w+/=-]{1,256}$/),
  title: z.string().trim().min(1).max(100),
  startsAt: z.number().int().nonnegative(),
  durationMin: z.number().int().min(15).max(1440),
  url: z.string().regex(/^https:\/\/[\w.-]+\/\S{0,450}$/),
  // The Twitch category, and the Twitch category cover or the YouTube thumbnail (served by the stream image route).
  category: z.string().trim().min(1).max(100).nullable().optional(),
  imageUrl: z.string().regex(STREAM_IMAGE_URL).nullable().optional(),
  unlisted: z.boolean().optional(),
});
export type ImportedStream = z.infer<typeof importedStreamSchema>;

/** How far ahead the import reads scheduled streams: 4 weeks. */
export const IMPORT_HORIZON_MS = 28 * 86_400_000;

/** The length of a stream without a planned end, as the schedule form proposes it. */
export const DEFAULT_STREAM_MIN = 120;

function streamLength(start: number, end: number | null): number {
  if (end === null || end <= start) return DEFAULT_STREAM_MIN;
  return Math.min(1440, Math.max(15, Math.round((end - start) / 60_000)));
}

function streamTitle(...names: (string | null | undefined)[]): string {
  const name = names.map((value): string => value?.trim() ?? "").find((value: string): boolean => value.length > 0);
  return (name ?? "Stream").slice(0, 100);
}

const twitchScheduleSchema = z.object({
  data: z.object({
    broadcaster_login: z.string().regex(/^\w{1,64}$/),
    broadcaster_name: z.string().max(100),
    // Vacation mode keeps the segments; the streams in this interval do not take place.
    vacation: z
      .object({ start_time: z.iso.datetime({ offset: true }), end_time: z.iso.datetime({ offset: true }) })
      .nullish(),
    segments: z
      .array(
        z.object({
          id: z.string().regex(/^[\w+/=-]{1,256}$/),
          start_time: z.iso.datetime({ offset: true }),
          end_time: z.iso.datetime({ offset: true }).nullable(),
          title: z.string().max(1000),
          canceled_until: z.string().nullable(),
          category: z.object({ id: z.string().regex(/^\d{1,32}$/), name: z.string().max(200) }).nullable(),
        }),
      )
      .nullable(),
  }),
  pagination: z.object({ cursor: z.string().max(512).optional() }).optional(),
});

/** Pages of 25 segments the import reads at most: a stream each day for 4 weeks fits in 2. */
const TWITCH_SCHEDULE_PAGES = 4;

/** A Twitch stream with the ID of its category, which the cover lookup needs. */
interface TwitchStream {
  stream: ImportedStream;
  categoryId: string | null;
}

/** The segments of one page that start before `until`, without cancelled ones; `past` once a segment is later. */
function twitchStreams(
  body: z.infer<typeof twitchScheduleSchema>,
  until: number,
): { streams: TwitchStream[]; past: boolean } {
  const streams: TwitchStream[] = [];
  const vacation = body.data.vacation;
  const away = (start: number): boolean =>
    !!vacation && start >= Date.parse(vacation.start_time) && start < Date.parse(vacation.end_time);
  for (const segment of body.data.segments ?? []) {
    const start = Date.parse(segment.start_time);
    if (start >= until) return { streams, past: true };
    if (segment.canceled_until !== null || away(start)) continue;
    streams.push({
      stream: {
        externalId: segment.id,
        title: streamTitle(segment.title, segment.category?.name, body.data.broadcaster_name),
        startsAt: start,
        durationMin: streamLength(start, segment.end_time === null ? null : Date.parse(segment.end_time)),
        url: `https://www.twitch.tv/${body.data.broadcaster_login.toLowerCase()}`,
        category: segment.category?.name.trim().slice(0, 100) || null,
        imageUrl: null,
      },
      categoryId: segment.category?.id ?? null,
    });
  }
  return { streams, past: false };
}

const twitchGamesSchema = z.object({
  data: z.array(z.object({ id: z.string().regex(/^\d{1,32}$/), box_art_url: z.string().max(500) })),
});

/** The size of a stored category cover: Twitch covers are 3:4, and the "Up next" card shows them about 270 px high. */
const BOX_ART_SIZE = "360x480";

/**
 * The streams with the cover of their category (Get Games, up to 100 IDs). A failed lookup leaves the streams
 * without a cover: a cover is never a reason to fail a read.
 */
async function withCovers(headers: Record<string, string>, read: TwitchStream[]): Promise<ImportedStream[]> {
  const ids = [...new Set(read.map((item: TwitchStream): string | null => item.categoryId))].filter(
    (id: string | null): id is string => id !== null,
  );
  const covers = new Map<string, string>();
  if (ids.length > 0) {
    const url = new URL("https://api.twitch.tv/helix/games");
    for (const id of ids.slice(0, 100)) url.searchParams.append("id", id);
    try {
      for (const game of twitchGamesSchema.parse(await getJson(url.toString(), headers)).data) {
        const cover = game.box_art_url.replace("{width}x{height}", BOX_ART_SIZE);
        if (STREAM_IMAGE_URL.test(cover)) covers.set(game.id, cover);
      }
    } catch (error: unknown) {
      console.warn("twitch_covers_failed", error instanceof ProviderError ? error.status : "parse");
    }
  }
  return read.map(
    (item: TwitchStream): ImportedStream => ({
      ...item.stream,
      imageUrl: (item.categoryId && covers.get(item.categoryId)) || null,
    }),
  );
}

/**
 * The Twitch schedule segments that end after `from` and start before `until`, with an app token (Get Channel
 * Stream Schedule needs no scope). Cancelled segments and segments in the vacation are left out. A channel without
 * a schedule answers 404: that is an empty schedule. Returns null when more pages than `TWITCH_SCHEDULE_PAGES`
 * start before `until`: the read is not complete, so the import removes nothing. A log names the cause.
 */
export async function twitchSchedule(
  env: AppEnv,
  broadcasterId: string,
  from: number,
  until: number,
): Promise<ImportedStream[] | null> {
  const headers = {
    Authorization: `Bearer ${await twitchAppToken(env)}`,
    "Client-Id": providerClient(env, "twitch").id,
  };
  const streams: TwitchStream[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < TWITCH_SCHEDULE_PAGES; page++) {
    const url = new URL("https://api.twitch.tv/helix/schedule");
    url.search = new URLSearchParams({
      broadcaster_id: broadcasterId,
      start_time: new Date(from).toISOString(),
      first: "25",
      ...(cursor ? { after: cursor } : {}),
    }).toString();
    let body: z.infer<typeof twitchScheduleSchema>;
    try {
      body = twitchScheduleSchema.parse(await getJson(url.toString(), headers));
    } catch (error: unknown) {
      if (error instanceof ProviderError && error.status === 404) return await withCovers(headers, streams);
      throw error;
    }
    const read = twitchStreams(body, until);
    streams.push(...read.streams);
    cursor = body.pagination?.cursor;
    if (read.past || !cursor) return await withCovers(headers, streams);
  }
  console.warn("schedule_read_failed", { platform: "twitch", cause: "pages" });
  return null;
}

const youtubeUpcomingSchema = z.object({
  items: z.array(
    z.object({
      id: z.string().regex(/^[\w-]{1,64}$/),
      snippet: z.object({
        title: z.string().max(1000),
        scheduledStartTime: z.iso.datetime({ offset: true }).optional(),
        scheduledEndTime: z.iso.datetime({ offset: true }).optional(),
        thumbnails: z.record(z.string(), z.object({ url: z.string().max(500) })).optional(),
      }),
      status: z.object({ privacyStatus: z.string().max(32) }),
    }),
  ),
  nextPageToken: z.string().max(512).optional(),
});

// A streamer sets a planned broadcast to unlisted to keep it off the channel page, but still schedules it.
const LISTED_PRIVACY: ReadonlySet<string> = new Set(["public", "unlisted"]);

/** The widest 16:9 thumbnail of a broadcast: `maxres` (1280×720) when the channel has one, else `medium` (320×180). */
function youtubeThumbnail(thumbnails: Record<string, { url: string }> | undefined): string | null {
  const url = thumbnails?.maxres?.url ?? thumbnails?.medium?.url;
  return url && STREAM_IMAGE_URL.test(url) ? url : null;
}

/** The public and unlisted broadcasts of one page with a planned start before `until`. */
function youtubeStreams(items: z.infer<typeof youtubeUpcomingSchema>["items"], until: number): ImportedStream[] {
  const streams: ImportedStream[] = [];
  for (const item of items) {
    const start = item.snippet.scheduledStartTime ? Date.parse(item.snippet.scheduledStartTime) : 0;
    if (start <= 0 || start >= until || !LISTED_PRIVACY.has(item.status.privacyStatus)) continue;
    const end = item.snippet.scheduledEndTime ? Date.parse(item.snippet.scheduledEndTime) : null;
    streams.push({
      externalId: item.id,
      title: streamTitle(item.snippet.title),
      startsAt: start,
      durationMin: streamLength(start, end),
      url: `https://www.youtube.com/watch?v=${item.id}`,
      category: null,
      imageUrl: youtubeThumbnail(item.snippet.thumbnails),
      unlisted: item.status.privacyStatus === "unlisted",
    });
  }
  return streams;
}

/** Pages of 50 broadcasts the import reads at most, 1 quota unit each. */
export const YOUTUBE_UPCOMING_PAGES = 4;

/**
 * The upcoming broadcasts of the token's channel that start before `until` (liveBroadcasts.list, upcoming, pages of
 * 50). `spend` takes the quota unit of each page (null: no quota). Private ones and ones without a planned start are
 * left out. Unlisted ones stay, marked `unlisted` (not machine translated). Null when the read is not complete: no
 * quota, or more pages than `YOUTUBE_UPCOMING_PAGES`. A log names the cause.
 */
export async function youtubeUpcoming(
  accessToken: string,
  until: number,
  spend: () => Promise<number | null>,
): Promise<ImportedStream[] | null> {
  const streams: ImportedStream[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < YOUTUBE_UPCOMING_PAGES; page += 1) {
    if ((await spend()) === null) {
      console.warn("schedule_read_failed", { platform: "youtube", cause: "quota" });
      return null;
    }
    const url = new URL("https://www.googleapis.com/youtube/v3/liveBroadcasts");
    url.search = new URLSearchParams({
      part: "id,snippet,status",
      broadcastStatus: "upcoming",
      broadcastType: "all",
      maxResults: "50",
      ...(pageToken ? { pageToken } : {}),
    }).toString();
    const body = youtubeUpcomingSchema.parse(await getJson(url.toString(), { Authorization: `Bearer ${accessToken}` }));
    streams.push(...youtubeStreams(body.items, until));
    pageToken = body.nextPageToken;
    if (!pageToken) return streams;
  }
  // Private broadcasts and old ones that never started also fill the pages.
  console.warn("schedule_read_failed", { platform: "youtube", cause: "pages" });
  return null;
}

/** A stream that runs now on a channel: where to watch it, and when it started. */
export interface LiveStream {
  platform: "twitch";
  title: string;
  // The VOD of the stream when Twitch has one, else the channel.
  url: string;
  startedAt: number;
}

const twitchStreamsSchema = z.object({
  data: z.array(
    z.object({
      id: z.string().regex(/^\d{1,32}$/),
      user_login: z.string().regex(/^\w{1,64}$/),
      title: z.string().max(1000),
      type: z.string().max(16),
      started_at: z.iso.datetime({ offset: true }),
    }),
  ),
});

const twitchVideosSchema = z.object({
  data: z.array(z.object({ id: z.string().regex(/^\d{1,32}$/), stream_id: z.string().max(32).nullable() })),
});

/**
 * The live stream of a Twitch channel, or null when it is offline (Get Streams with an app token). The VOD is the
 * newest archive whose `stream_id` is the live stream (Get Videos, `type=archive`); a channel without VODs gets
 * its channel address.
 */
export async function twitchLiveStream(env: AppEnv, broadcasterId: string): Promise<LiveStream | null> {
  const headers = {
    Authorization: `Bearer ${await twitchAppToken(env)}`,
    "Client-Id": providerClient(env, "twitch").id,
  };
  const id = encodeURIComponent(broadcasterId);
  const streams = twitchStreamsSchema.parse(
    await getJson(`https://api.twitch.tv/helix/streams?user_id=${id}`, headers),
  );
  const stream = streams.data.find((item) => item.type === "live");
  if (!stream) return null;
  const videos = twitchVideosSchema.parse(
    await getJson(`https://api.twitch.tv/helix/videos?user_id=${id}&type=archive&first=1`, headers),
  );
  const vod = videos.data.find((item) => item.stream_id === stream.id);
  return {
    platform: "twitch",
    title: streamTitle(stream.title, stream.user_login),
    url: vod ? `https://www.twitch.tv/videos/${vod.id}` : `https://www.twitch.tv/${stream.user_login.toLowerCase()}`,
    startedAt: Date.parse(stream.started_at),
  };
}
