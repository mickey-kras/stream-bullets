import { z } from "zod";
import { CHANNEL_PLATFORMS } from "../../db/enums";
import type { AppEnv } from "../env";
import {
  CONNECT_RESULTS,
  PLATFORM_CAPABILITIES,
  type ActivityPlatform,
  type ChannelStatus,
  type ConnectResult,
} from "../lib/activity";
import { assertStreamerWritable, isAdmin } from "./access.server";
import { auditStatement } from "./audit.server";
import {
  type ChannelIdentity,
  PROVIDERS,
  ProviderError,
  ReauthRequired,
  SUPPORT_SCOPES,
  authorizationUrl,
  channelIdentity,
  configuredPlatform,
  exchangeCode,
  revokeToken,
} from "./channel-providers.server";
import { channelsOff, tokenKeysConfigured, tokenStatement } from "./channel-tokens.server";
import {
  MODERATION_SCOPES,
  POST_SCOPES,
  botPlatform,
  moderationGranted,
  postGranted,
  type ChatBotSettings,
  type PostingState,
} from "../lib/chat-bot";
import { moderationState, postingState, readChatBotSettings } from "./chat-bot.server";
import { readPublishSettings, scheduleScopes } from "./schedule-publish.server";
import { youtubePostPaused } from "./channel-ingest-limits";
import { getOwnStreamer } from "./data.server";
import { HttpError, getOrigin, logError } from "./http.server";
import { callIngest } from "./ingest-call.server";
import { mapLimit } from "./concurrency";
import { inTurn, polls } from "./sequence";
import { hex } from "./overlay-key.server";
import { toBase64Url } from "./webauthn.server";

/**
 * Channel connections (docs/channel-connections.md). Separate from sign-in: their own redirect URI
 * (`/channels/callback/:platform`), state rows and tables; they never touch Better Auth's `account` table.
 */

export const platformSchema = z.enum(CHANNEL_PLATFORMS);

/** The authorization state lives this long and works once. */
export const STATE_TTL_MS = 10 * 60_000;
const STATE_PATTERN = /^[\w-]{43}$/;

export interface ChannelConnectionView {
  platform: ActivityPlatform;
  /** Whether the server has this platform's credentials. */
  available: boolean;
  connection: {
    displayName: string;
    status: ChannelStatus;
    code: string | null;
    connectedAt: number;
    lastEventAt: number | null;
    /** When the status or its code last changed (the status clock only). */
    updatedAt: number;
  } | null;
  capabilities: (typeof PLATFORM_CAPABILITIES)[ActivityPlatform];
  /**
   * Whether the connection reads support events. False without a connection, for a connection whose authorization
   * has no scopes for them, and after the provider refused their subscriptions.
   */
  support: boolean;
  /** Whether the chatbot can post on the platform (docs/chat-bot.md). Never names a scope. */
  posting: PostingState;
  /** Whether the owner can moderate the chat of the platform in Live (docs/chat-bot.md#moderation). */
  moderation: PostingState;
}

/**
 * The scopes that a connect asks for beyond reading: those of posting when the chatbot posts on the platform, and
 * those of moderation when moderation is on. A scope that both need is asked for one time.
 */
export function writeScopes(settings: ChatBotSettings, platform: ActivityPlatform): string[] {
  if (!botPlatform(platform)) return [];
  return [
    ...new Set<string>([
      ...(settings.platforms[platform] ? POST_SCOPES[platform] : []),
      ...(settings.moderation[platform] ? MODERATION_SCOPES[platform] : []),
    ]),
  ];
}

/** True when the chatbot asks for posting or moderation on the platform, and the scopes do not allow it. */
function writeDenied(settings: ChatBotSettings, platform: ActivityPlatform, scopes: readonly string[]): boolean {
  if (!botPlatform(platform)) return false;
  if (settings.platforms[platform] && !postGranted(platform, scopes)) return true;
  return settings.moderation[platform] && !moderationGranted(platform, scopes);
}

function randomToken(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

async function stateIdentifier(state: string): Promise<string> {
  return `channel-connect:${hex(await digest(state))}`;
}

export function redirectUri(env: AppEnv, platform: ActivityPlatform): string {
  return `${getOrigin(env)}/channels/callback/${platform}`;
}

/** Instagram is in development: only administrators get it until INSTAGRAM is `on` (docs/channel-connections.md). */
async function instagramOffered(env: AppEnv, userId: string | null): Promise<boolean> {
  return env.INSTAGRAM === "on" || (userId !== null && (await isAdmin(env, userId)));
}

/**
 * Every platform with its connection state. Never includes tokens or the scopes that a connection has. `support`
 * tells only whether the connection reads support events (`support_events`). Instagram without a connection is
 * there only when it is offered to the viewer (null: no signed-in viewer).
 */
export async function listConnections(
  env: AppEnv,
  streamerId: string,
  viewerId: string | null,
): Promise<ChannelConnectionView[]> {
  const { results } = await env.DB.prepare(
    `SELECT platform, display_name, status, status_code, created_at, updated_at, last_event_at, support_events, scopes
      FROM channel_connections WHERE streamer_id=?`,
  )
    .bind(streamerId)
    .all<{
      scopes: string;
      platform: ActivityPlatform;
      display_name: string;
      status: ChannelStatus;
      status_code: string | null;
      created_at: number;
      last_event_at: number | null;
      updated_at: number;
      support_events: number;
    }>();
  const enabled = tokenKeysConfigured(env);
  const settings = await readChatBotSettings(env.DB, streamerId);
  const youtubeWrites: boolean = settings.platforms.youtube || settings.moderation.youtube;
  const paused: boolean = youtubeWrites && (await youtubePostPaused(env.DB, streamerId, Date.now()));
  const instagram: boolean =
    results.some((item) => item.platform === "instagram") || (await instagramOffered(env, viewerId));
  const platforms = CHANNEL_PLATFORMS.filter(
    (platform: ActivityPlatform): boolean => platform !== "instagram" || instagram,
  );
  return platforms.map((platform: ActivityPlatform): ChannelConnectionView => {
    const row = results.find((item) => item.platform === platform);
    const scopes: string[] | null = row ? row.scopes.split(" ") : null;
    return {
      platform,
      available: enabled && configuredPlatform(env, platform),
      connection: row
        ? {
            displayName: row.display_name,
            status: row.status,
            code: row.status_code,
            connectedAt: row.created_at,
            lastEventAt: row.last_event_at,
            updatedAt: row.updated_at,
          }
        : null,
      capabilities: PLATFORM_CAPABILITIES[platform],
      support: row?.support_events === 1,
      posting: postingState(settings, platform, scopes, platform === "youtube" && paused),
      moderation: moderationState(settings, platform, scopes, platform === "youtube" && paused),
    };
  });
}

/** True when `scopes` has each scope that the support events of the platform need. */
function supportGranted(platform: ActivityPlatform, scopes: readonly string[]): boolean {
  return SUPPORT_SCOPES[platform].every((scope: string): boolean => scopes.includes(scope));
}

const stateValueSchema = z.object({
  userId: z.string().min(1).max(100),
  streamerId: z.string().min(1).max(100),
  platform: platformSchema,
  codeVerifier: z.string().regex(STATE_PATTERN),
  /** A reconnect without a recent sign-in: the channel it may take back. */
  channel: z.string().max(200).nullable().default(null),
});

/**
 * Starts a connection: stores a single-use state (only its SHA-256 is the lookup key) with the PKCE verifier,
 * bound to the account and page, and returns the provider's authorization URL. The URL asks for the scopes of chat
 * and of support events at each connect and reconnect, the scopes of posting when the chatbot posts there, and the
 * schedule scope when the owner publishes scheduled streams there (docs/schedule-publishing.md).
 */
export async function startConnect(
  env: AppEnv,
  userId: string,
  streamerId: string,
  platform: ActivityPlatform,
  channel: string | null,
  now: number = Date.now(),
): Promise<string> {
  if (!tokenKeysConfigured(env) || (platform === "instagram" && !(await instagramOffered(env, userId))))
    throw new HttpError(503, "Channel connections are not configured.", "platform_unavailable");
  const state = randomToken();
  const codeVerifier = randomToken();
  const challenge = toBase64Url(await digest(codeVerifier));
  const url = authorizationUrl(env, platform, {
    state,
    redirectUri: redirectUri(env, platform),
    codeChallenge: challenge,
    extraScopes: [
      ...new Set<string>([
        ...writeScopes(await readChatBotSettings(env.DB, streamerId), platform),
        ...scheduleScopes(await readPublishSettings(env.DB, streamerId), platform),
      ]),
    ],
  });
  await env.DB.prepare(
    "INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(
      crypto.randomUUID(),
      await stateIdentifier(state),
      JSON.stringify({ userId, streamerId, platform, codeVerifier, channel }),
      now + STATE_TTL_MS,
      now,
      now,
    )
    .run();
  return url;
}

/** Whether the connection of the page and platform reads support events. False without a connection. */
async function readsSupport(env: AppEnv, streamerId: string, platform: ActivityPlatform): Promise<boolean> {
  const reads = await env.DB.prepare(
    "SELECT support_events FROM channel_connections WHERE streamer_id=? AND platform=?",
  )
    .bind(streamerId, platform)
    .first<number>("support_events");
  return reads === 1;
}

/** The channel ID of the page's connection of the platform, or null without one. */
export function connectedChannel(env: AppEnv, streamerId: string, platform: ActivityPlatform): Promise<string | null> {
  return env.DB.prepare("SELECT external_id FROM channel_connections WHERE streamer_id=? AND platform=?")
    .bind(streamerId, platform)
    .first<string>("external_id");
}

/** A repeated callback (a double click on the provider's button, or Back to it) waits this long for the first one. */
const REPLAY_POLLS = 40;
const REPLAY_POLL_MS = 250;

/** A claimed state row: the verifier goes when the result is stored. */
const claimedStateSchema = z.object({
  userId: z.string(),
  result: z.enum(CONNECT_RESULTS).optional(),
});

/**
 * Claims the state row: one callback runs for a state, before it expires and only for its platform. The row stays
 * until it expires, so a repeated callback answers with the result of the first one.
 */
async function claimState(
  env: AppEnv,
  platform: ActivityPlatform,
  identifier: string,
  now: number,
): Promise<z.infer<typeof stateValueSchema> | null> {
  const value = await env.DB.prepare(
    `UPDATE verification SET value=json_set(value,'$.claimed',1), updated_at=?1
      WHERE identifier=?2 AND expires_at>?1 AND json_extract(value,'$.platform')=?3
        AND json_extract(value,'$.claimed') IS NULL
      RETURNING value`,
  )
    .bind(now, identifier, platform)
    .first<string>("value");
  if (value === null) return null;
  const parsed = stateValueSchema.safeParse(JSON.parse(value));
  return parsed.success ? parsed.data : null;
}

/** Stores the result of the claiming callback. The verifier is spent with the code: it goes. */
async function recordResult(env: AppEnv, identifier: string, result: ConnectResult): Promise<void> {
  try {
    await env.DB.prepare(
      "UPDATE verification SET value=json_set(json_remove(value,'$.codeVerifier'),'$.result',?) WHERE identifier=?",
    )
      .bind(result, identifier)
      .run();
  } catch (error: unknown) {
    // The connection is done either way: a repeated callback then answers state_invalid after its wait.
    logError("channel_state_result_failed", error);
  }
}

/**
 * The answer to a callback whose state another callback claimed: that callback's result for the same account,
 * after it ends. A state that is missing, expired, from another platform, or still running after the wait, is
 * invalid. Nothing runs again.
 */
async function replayedResult(
  env: AppEnv,
  userId: string | null,
  platform: ActivityPlatform,
  identifier: string,
  now: number,
): Promise<ConnectResult> {
  const read = (): Promise<string | null> =>
    env.DB.prepare(
      "SELECT value FROM verification WHERE identifier=? AND expires_at>? AND json_extract(value,'$.platform')=?",
    )
      .bind(identifier, now, platform)
      .first<string>("value");
  // A poll, then a wait, until the first callback stored its result.
  for await (const value of polls(REPLAY_POLLS, REPLAY_POLL_MS, read)) {
    if (value === null) return "state_invalid";
    const claimed = claimedStateSchema.parse(JSON.parse(value));
    if (userId === null || claimed.userId !== userId) return "session_mismatch";
    if (claimed.result) return claimed.result;
  }
  return "state_invalid";
}

/**
 * Completes a connection from the provider's redirect. The state must be this account's, unused and fresh; the
 * page must still be the account's and writable; the channel must not belong to another page. Tokens are stored
 * encrypted, and the ingest object then subscribes to the channel's events. A repeat of the redirect gets the
 * result of the first one.
 */
export async function completeConnect(
  env: AppEnv,
  userId: string | null,
  platform: ActivityPlatform,
  params: URLSearchParams,
  now: number = Date.now(),
): Promise<ConnectResult> {
  const state = params.get("state");
  if (state === null || !STATE_PATTERN.test(state)) return "state_invalid";
  const identifier = await stateIdentifier(state);
  const claimed = await claimState(env, platform, identifier, now);
  if (!claimed) return replayedResult(env, userId, platform, identifier, now);
  // A thrown error (a frozen page) shows as failed: the route answers so.
  let result: ConnectResult = "failed";
  try {
    result = await finishConnect(env, userId, platform, claimed, params, now);
    return result;
  } finally {
    await recordResult(env, identifier, result);
  }
}

async function finishConnect(
  env: AppEnv,
  userId: string | null,
  platform: ActivityPlatform,
  state: z.infer<typeof stateValueSchema>,
  params: URLSearchParams,
  now: number,
): Promise<ConnectResult> {
  if (channelsOff(env)) return "failed";
  // A callback in another account's session (a forged or swapped link) never connects anything.
  if (userId === null || state.userId !== userId) return "session_mismatch";
  const code = params.get("code");
  if (params.has("error") || code === null || code.length > 2048) return "denied";
  const streamer = await getOwnStreamer(env, userId);
  if (streamer?.id !== state.streamerId) return "session_mismatch";
  await assertStreamerWritable(env, streamer.id, userId);
  let tokens: Awaited<ReturnType<typeof exchangeCode>>;
  let identity: ChannelIdentity;
  try {
    tokens = await exchangeCode(env, platform, {
      code,
      redirectUri: redirectUri(env, platform),
      codeVerifier: state.codeVerifier,
    });
    identity = await channelIdentity(env, platform, tokens.accessToken);
  } catch (error: unknown) {
    if (error instanceof ProviderError && error.reason === "no_instagram_account") return "account_missing";
    if (!(error instanceof ReauthRequired)) logError("channel_callback_failed", error);
    return error instanceof ReauthRequired ? "denied" : "failed";
  }
  return connectAuthorizedChannel(
    env,
    { userId, streamerId: streamer.id, channel: state.channel },
    platform,
    tokens,
    identity,
    now,
  );
}

interface OwnerRow {
  id: string;
  streamer_id: string;
  external_id: string;
  status_code: string | null;
}

/** Why an authorized channel cannot connect to the page, or null when it can. */
function refusedConnect(
  rows: readonly OwnerRow[],
  wanted: { streamerId: string; channel: string | null },
  externalId: string,
): ConnectResult | null {
  if (rows.some((row) => row.streamer_id !== wanted.streamerId)) return "channel_taken";
  const existing: OwnerRow | undefined = rows[0];
  // Reconnecting keeps the same channel's row and must not race a pending disconnect.
  if (existing && (existing.status_code === "disconnecting" || existing.external_id !== externalId))
    return "disconnect_first";
  // A reconnect started without a recent sign-in takes back only the channel connected at its start. Removed since
  // (a disconnect, the retention job), it would be a new connection, which needs a recent sign-in.
  if (wanted.channel !== null && existing?.external_id !== wanted.channel) return "state_invalid";
  return null;
}

async function connectAuthorizedChannel(
  env: AppEnv,
  wanted: { userId: string; streamerId: string; channel: string | null },
  platform: ActivityPlatform,
  tokens: Awaited<ReturnType<typeof exchangeCode>>,
  identity: ChannelIdentity,
  now: number,
): Promise<ConnectResult> {
  const { userId, streamerId } = wanted;
  if (PROVIDERS[platform].scopes.some((scope: string) => !tokens.scopes.includes(scope))) {
    await refuseTokens(env, platform, tokens, identity);
    return "scope_missing";
  }
  // Each connection reads support events. Their scopes are optional: without them the channel connects, reads
  // chat only, and its card asks the owner to reconnect. Instagram sends none.
  const support: boolean = platform !== "instagram" && supportGranted(platform, tokens.scopes);
  const owner = await env.DB.prepare(
    `SELECT id, streamer_id, external_id, status_code FROM channel_connections
      WHERE platform=? AND (external_id=? OR streamer_id=?)`,
  )
    .bind(platform, identity.externalId, streamerId)
    .all<OwnerRow>();
  const existing: OwnerRow | undefined = owner.results[0];
  const refused: ConnectResult | null = refusedConnect(owner.results, wanted, identity.externalId);
  if (refused) {
    await refuseTokens(env, platform, tokens, identity);
    return refused;
  }
  const connectionId = existing?.id ?? crypto.randomUUID();
  let written: boolean;
  try {
    // The row shows an error until the ingest object confirms the subscriptions.
    const [upsert] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO channel_connections
          (id, streamer_id, platform, external_id, display_name, scopes, status, status_code, created_at, updated_at,
            data_read_at, support_events, grant_id)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'error', 'subscribe_failed', ?7, ?7, ?7, ?8, ?9)
          ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name, scopes=excluded.scopes, status='error',
            status_code='subscribe_failed', updated_at=excluded.updated_at, data_read_at=excluded.data_read_at,
            support_events=excluded.support_events, grant_id=excluded.grant_id
          WHERE channel_connections.status_code IS NOT 'disconnecting'`,
      ).bind(
        connectionId,
        streamerId,
        platform,
        identity.externalId,
        identity.displayName,
        tokens.scopes.join(" "),
        now,
        support ? 1 : 0,
        identity.grantId,
      ),
      auditStatement(
        env,
        {
          targetKind: "streamer",
          targetId: streamerId,
          streamerId: streamerId,
          action: existing ? "channel_reconnected" : "channel_connected",
          actorId: userId,
          metadata: { platform },
          createdAt: now,
        },
        { afterChange: true },
      ),
      await tokenStatement(env, connectionId, platform, tokens, now),
    ]);
    // No change: a disconnect marked the row after the check above. Its final delete removes the row and tokens.
    written = upsert.meta.changes > 0;
  } catch (error: unknown) {
    await refuseTokens(env, platform, tokens, identity);
    return connectionWriteFailure(error);
  }
  if (!written) {
    await refuseTokens(env, platform, tokens, identity);
    return "disconnect_first";
  }
  // This isolate may have cached the channel as unknown: deliveries start at once here.
  forgetRoutes(platform, identity.externalId);
  try {
    const response = await callIngest(env, streamerId, "connect", { platform });
    if (!response.ok) throw new Error(`Ingest answered ${response.status}`);
    const result = z
      .object({ status: z.string() })
      .catch({ status: "error" })
      .parse(await response.json().catch((): null => null));
    // A refused subscription keeps the row with its error, so the owner can see it and reconnect.
    if (result.status !== "active") return "failed";
    // The provider can also refuse the subscriptions of support events: the object then cleared `support_events`.
    const reads: boolean = support && (await readsSupport(env, streamerId, platform));
    if (!reads && platform !== "instagram") return "support_denied";
    // The chatbot asked for posting or moderation, but the provider did not give it: the channel reads chat, and
    // does not post or moderate.
    const settings: ChatBotSettings = await readChatBotSettings(env.DB, streamerId);
    return writeDenied(settings, platform, tokens.scopes) ? "chat_denied" : "connected";
  } catch (error: unknown) {
    return abandonConnect(
      env,
      platform,
      tokens,
      { id: connectionId, writtenAt: now, reconnect: existing !== undefined, identity },
      error,
    );
  }
}

function connectionWriteFailure(error: unknown): ConnectResult {
  // A parallel callback claimed the channel or the platform slot between the check and the write.
  if (error instanceof Error) {
    const cause: string = error.cause instanceof Error ? error.cause.message : "";
    const message: string = `${error.message} ${cause}`;
    if (message.includes("channel_connections.platform, channel_connections.external_id")) return "channel_taken";
    if (message.includes("channel_connections.streamer_id, channel_connections.platform")) return "disconnect_first";
  }
  logError("channel_callback_failed", error);
  return "failed";
}

/**
 * Gives back an authorization the callback refused. Google and Meta revoke the user's whole grant for this app, so
 * such a token is not revoked while a stored connection still uses that grant: the same channel, or (Meta) another
 * account of the same user.
 */
async function refuseTokens(
  env: AppEnv,
  platform: ActivityPlatform,
  tokens: Awaited<ReturnType<typeof exchangeCode>>,
  identity: ChannelIdentity,
): Promise<void> {
  if (wholeGrant(platform) && (await grantInUse(env, platform, identity, null))) return;
  await revokeToken(env, platform, tokens);
}

/** Another stored connection than `exceptId` uses the grant of `identity`: its channel, or its grant id. */
async function grantInUse(
  env: AppEnv,
  platform: ActivityPlatform,
  identity: ChannelIdentity,
  exceptId: string | null,
): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 FROM channel_connections
      WHERE platform=?1 AND id IS NOT ?2 AND (external_id=?3 OR grant_id=?4) LIMIT 1`,
  )
    .bind(platform, exceptId, identity.externalId, identity.grantId)
    .first();
  return row !== null;
}

/** A revoke of this platform ends every token of the user for this app, not only the one revoked. */
function wholeGrant(platform: ActivityPlatform): boolean {
  return platform === "youtube" || platform === "instagram";
}

/**
 * The ingest object did not subscribe: logs `error`, gives the new authorization back and leaves no usable
 * tokens. A new row goes; a reconnected row keeps its place as `needs_reauth`.
 */
async function abandonConnect(
  env: AppEnv,
  platform: ActivityPlatform,
  tokens: Awaited<ReturnType<typeof exchangeCode>>,
  connection: { id: string; writtenAt: number; reconnect: boolean; identity: ChannelIdentity },
  error: unknown,
): Promise<ConnectResult> {
  logError("channel_connect_failed", error);
  // Google and Meta revoke the user's whole grant, which a newer reconnect of the channel can use: such a token is
  // revoked only after the cleanup found the row still this callback's own.
  if (!wholeGrant(platform)) await revokeToken(env, platform, tokens);
  let owned = true;
  // Only the tokens this callback wrote are its own. A newer callback, or a disconnect that marked the row
  // meanwhile, owns the row: it stays as it is.
  try {
    const [first] = await env.DB.batch(
      connection.reconnect
        ? [
            env.DB.prepare(
              `UPDATE channel_connections SET status='needs_reauth', status_code='authorization_revoked'
                WHERE id=?1 AND (SELECT updated_at FROM channel_tokens WHERE connection_id=?1) = ?2
                  AND (status_code IS NULL OR status_code <> 'disconnecting')`,
            ).bind(connection.id, connection.writtenAt),
            env.DB.prepare(
              `DELETE FROM channel_tokens WHERE connection_id=?1 AND updated_at=?2
                AND (SELECT status_code FROM channel_connections WHERE id=?1) IS NOT 'disconnecting'`,
            ).bind(connection.id, connection.writtenAt),
          ]
        : [
            env.DB.prepare(
              `DELETE FROM channel_connections WHERE id=?1
                AND (SELECT updated_at FROM channel_tokens WHERE connection_id=?1) = ?2
                AND (status_code IS NULL OR status_code <> 'disconnecting')`,
            ).bind(connection.id, connection.writtenAt),
          ],
    );
    owned = first.meta.changes > 0;
  } catch (cleanupError: unknown) {
    // The token is revoked, so what stays cannot read the channel. The owner sees an error and retries.
    logError("channel_connect_cleanup_failed", cleanupError);
  }
  if (wholeGrant(platform) && owned && !(await grantInUse(env, platform, connection.identity, connection.id)))
    await revokeToken(env, platform, tokens);
  return "failed";
}

/**
 * Stops ingestion and removes the connection. The row is marked first, so the ingest object drops deliveries
 * that race the disconnect. The ingest object then deletes the provider subscriptions and revokes the
 * authorization (best effort). The tokens and the row are deleted even when the provider or the ingest object
 * fails. The audit row records whether the revoke and the unsubscribe were confirmed.
 */
export async function disconnect(
  env: AppEnv,
  userId: string,
  streamerId: string,
  platform: ActivityPlatform,
): Promise<{ revoked: boolean }> {
  const row = await env.DB.prepare(
    `UPDATE channel_connections SET status='needs_reauth', status_code='disconnecting', updated_at=?
      WHERE streamer_id=? AND platform=? RETURNING id`,
  )
    .bind(Date.now(), streamerId, platform)
    .first<{ id: string }>();
  if (!row) throw new HttpError(404, "This channel is not connected.");
  let outcome = { revoked: false, unsubscribed: false };
  try {
    const response = await callIngest(env, streamerId, "disconnect", { platform });
    outcome = z
      .object({ revoked: z.boolean(), unsubscribed: z.boolean() })
      .catch(outcome)
      .parse(await response.json().catch((): null => null));
  } catch (error: unknown) {
    logError("channel_disconnect_failed", error);
  }
  const [deleted] = await env.DB.batch([
    // Only the row this disconnect marked: a reconnect that already replaced it stays.
    env.DB.prepare("DELETE FROM channel_connections WHERE id=? AND status_code='disconnecting'").bind(row.id),
    auditStatement(
      env,
      {
        targetKind: "streamer",
        targetId: streamerId,
        streamerId,
        action: "channel_disconnected",
        actorId: userId,
        metadata: { platform, revoked: outcome.revoked, unsubscribed: outcome.unsubscribed },
      },
      { afterChange: true },
    ),
  ]);
  // No row left to delete: a reconnect replaced it, or another disconnect or cleanup removed it meanwhile.
  if (deleted.meta.changes === 0)
    throw new HttpError(
      409,
      "The channel changed while it was disconnecting. Check the list and try again.",
      "channel_conflict",
    );
  return { revoked: outcome.revoked };
}

/** How long account deletion waits for each channel's provider cleanup before it goes on without it. */
export const DELETION_CLEANUP_MS = 5_000;

/** Resolves to `fallback` when `work` takes longer than `ms`. The work itself goes on in the background. */
function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([work, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);
}

/**
 * Before an account is deleted: for each connected channel of the page, stops ingestion, deletes the provider
 * subscriptions and revokes the authorization, then closes every activity socket. Each step is best effort and
 * bounded in time, so a provider outage never blocks the deletion. The database cascade deletes the rows.
 */
export async function disconnectAllChannels(
  env: AppEnv,
  streamerId: string,
  timeoutMs: number = DELETION_CLEANUP_MS,
): Promise<void> {
  const { results } = await env.DB.prepare(
    `UPDATE channel_connections SET status='needs_reauth', status_code='disconnecting', updated_at=?
      WHERE streamer_id=? RETURNING platform`,
  )
    .bind(Date.now(), streamerId)
    .all<{ platform: ActivityPlatform }>();
  const call = async (path: "disconnect" | "close", platform?: ActivityPlatform): Promise<void> => {
    try {
      await within(callIngest(env, streamerId, path, platform ? { platform } : {}), timeoutMs, null);
    } catch (error: unknown) {
      logError("channel_cleanup_failed", error);
    }
  };
  await Promise.all(results.map((row) => call("disconnect", row.platform)));
  await call("close");
}

/** A YouTube connection that needs a new authorization is removed after this long. */
export const YOUTUBE_REAUTH_RETENTION_MS = 7 * 86_400_000;
/** YouTube API data not read again for this long is removed (YouTube API Services policy: refresh within 30 days). */
export const YOUTUBE_DATA_RETENTION_MS = 30 * 86_400_000;
/** The hourly job asks for a title refresh when the data is this old, so a refresh fails rarely at 30 days. */
export const YOUTUBE_DATA_REFRESH_MS = 25 * 86_400_000;
/** At most this many connections each run, for the refreshes and for the removals. */
export const EXPIRY_BATCH = 20;
/** The removals of one run that wait for their pages at once. */
const EXPIRY_CONCURRENCY = 5;
/** A row that a disconnect marked longer ago than this is a stopped disconnect: the hourly job finishes it. */
export const STUCK_DISCONNECT_MS = 60 * 60_000;
/** A backstop: YouTube data older than this is removed even when no refresh of it was tried. */
export const YOUTUBE_DATA_BACKSTOP_MS = 32 * 86_400_000;

/**
 * Hourly: keeps stored YouTube data fresh, and removes connections whose data cannot be kept fresh.
 *
 * 1. The connections with the oldest data (older than 25 days) get a title refresh from their ingest object
 *    (1 quota unit). At most EXPIRY_BATCH real attempts each run; a connection tried in the last 50 minutes is
 *    skipped, so failing ones cannot starve the others.
 * 2. A connection is removed for a reason this run can prove: its refresh found the access revoked, or failed
 *    while its data is still older than 30 days (`stale`); it needs a new authorization for more than 7 days
 *    (`reauth`); its data is older than 32 days, tried or not (`stale_backstop`); or a disconnect of it stopped
 *    more than an hour ago without finishing (`stuck`, any platform).
 *
 * A removal runs the disconnect path first, best effort and bounded in time, then deletes the row (the tokens go
 * with it) and writes an audit row. While CHANNELS_OFF is set, the job only finishes stopped disconnects, without
 * a call to the ingest object or the providers. `channel_youtube_overdue` reports data older than 30 days that is
 * left after a run.
 */
export async function expireYoutubeConnections(env: AppEnv, now: number): Promise<void> {
  const off = channelsOff(env);
  // A disconnect that stopped (a crash after its mark) leaves a marked row: sweep it after an hour, any platform.
  const stuck = await env.DB.prepare(
    `SELECT id, streamer_id, platform FROM channel_connections WHERE status_code='disconnecting' AND updated_at < ?
      LIMIT ?`,
  )
    .bind(now - STUCK_DISCONNECT_MS, EXPIRY_BATCH)
    .all<{ id: string; streamer_id: string; platform: ActivityPlatform }>();
  const removals: { id: string; streamer_id: string; platform: ActivityPlatform; reason: string }[] = stuck.results.map(
    (row) => ({ ...row, reason: "stuck" }),
  );
  if (!off) removals.push(...(await expiredYoutubeRows(env, now)));
  // Each removal is its own row and page; they run side by side, a few at a time, as each can wait for its page.
  const removed: string[] = await mapLimit(removals, EXPIRY_CONCURRENCY, async (row): Promise<string> => {
    if (!off) {
      try {
        await within(
          callIngest(env, row.streamer_id, "disconnect", { platform: row.platform }),
          DELETION_CLEANUP_MS,
          null,
        );
      } catch (error: unknown) {
        logError("channel_cleanup_failed", error);
      }
    }
    await env.DB.batch([
      env.DB.prepare("DELETE FROM channel_connections WHERE id=? AND status_code='disconnecting'").bind(row.id),
      auditStatement(
        env,
        {
          targetKind: "streamer",
          targetId: row.streamer_id,
          streamerId: row.streamer_id,
          action: "channel_expired",
          actorId: null,
          metadata: { platform: row.platform, reason: row.reason },
          createdAt: now,
        },
        { afterChange: true },
      ),
    ]);
    return row.reason;
  });
  const reasons: Record<string, number> = {};
  for (const reason of removed) reasons[reason] = (reasons[reason] ?? 0) + 1;
  for (const [reason, count] of Object.entries(reasons)) console.warn("channel_youtube_expired", { count, reason });
  if (off) return;
  const overdue = await env.DB.prepare(
    `SELECT count(*) AS count FROM channel_connections WHERE platform='youtube' AND data_read_at < ?
      AND status_code IS NOT 'disconnecting'`,
  )
    .bind(now - YOUTUBE_DATA_RETENTION_MS)
    .first<number>("count");
  if (overdue) console.warn("channel_youtube_overdue", { count: overdue });
}

/** Refreshes the oldest YouTube data and marks the connections to remove (steps 1 and 2 above, without `stuck`). */
async function expiredYoutubeRows(
  env: AppEnv,
  now: number,
): Promise<{ id: string; streamer_id: string; platform: ActivityPlatform; reason: string }[]> {
  const old = await env.DB.prepare(
    `SELECT id, streamer_id, data_read_at FROM channel_connections WHERE platform='youtube' AND status <> 'needs_reauth'
      AND status_code IS NOT 'disconnecting' AND data_read_at < ? ORDER BY data_read_at LIMIT ?`,
  )
    .bind(now - YOUTUBE_DATA_REFRESH_MS, EXPIRY_BATCH * 5)
    .all<{ id: string; streamer_id: string; data_read_at: number }>();
  // With the data time the job read: a reconnect after the refresh sets a new one, and its row is not marked.
  const revoked: { id: string; at: number }[] = [];
  const stale: string[] = [];
  let attempts = 0;
  let failures = 0;
  const refresh = async (row: { id: string; streamer_id: string; data_read_at: number }) => {
    let result = "failed";
    try {
      const response = await within(
        callIngest(env, row.streamer_id, "refresh", { platform: "youtube" }),
        DELETION_CLEANUP_MS,
        null,
      );
      result = z
        .object({ result: z.string() })
        .catch({ result: "failed" })
        .parse(await response?.json().catch((): null => null)).result;
    } catch (error: unknown) {
      logError("channel_refresh_failed", error);
    }
    return { row, result };
  };
  // One refresh after the other, oldest data first: a run asks at most EXPIRY_BATCH refreshes that were due (each
  // can reach YouTube), so the next one starts only after the one before proved it was not `recent`.
  for await (const { row, result } of inTurn(old.results, refresh)) {
    if (result === "recent") continue;
    attempts += 1;
    if (result === "reauth") revoked.push({ id: row.id, at: row.data_read_at });
    else if (result !== "refreshed") {
      failures += 1;
      if (row.data_read_at < now - YOUTUBE_DATA_RETENTION_MS) stale.push(row.id);
    }
    if (attempts >= EXPIRY_BATCH) break;
  }
  if (failures > 0) console.warn("channel_youtube_refresh_failed", { count: failures });
  // A stale row is checked again here: a refresh that timed out for the job can still have written fresh data.
  const marked = await env.DB.prepare(
    `UPDATE channel_connections SET status='needs_reauth', status_code='disconnecting', updated_at=?1
      WHERE id IN (SELECT c.id FROM channel_connections c WHERE platform='youtube' AND status_code IS NOT 'disconnecting'
        AND (EXISTS (SELECT 1 FROM json_each(?3) r WHERE r.value ->> 'id' = c.id AND r.value ->> 'at' = c.data_read_at)
          OR (id IN (SELECT value FROM json_each(?4)) AND data_read_at < ?6)
          OR (status='needs_reauth' AND updated_at < ?2) OR data_read_at < ?7)
        ORDER BY data_read_at LIMIT ?5)
      RETURNING id, streamer_id, platform, CASE
        WHEN EXISTS (SELECT 1 FROM json_each(?3) r WHERE r.value ->> 'id' = channel_connections.id
          AND r.value ->> 'at' = channel_connections.data_read_at) THEN 'reauth'
        WHEN id IN (SELECT value FROM json_each(?4)) AND data_read_at < ?6 THEN 'stale'
        WHEN data_read_at < ?7 THEN 'stale_backstop'
        ELSE 'reauth' END AS reason`,
  )
    .bind(
      now,
      now - YOUTUBE_REAUTH_RETENTION_MS,
      JSON.stringify(revoked),
      JSON.stringify(stale),
      EXPIRY_BATCH,
      now - YOUTUBE_DATA_RETENTION_MS,
      now - YOUTUBE_DATA_BACKSTOP_MS,
    )
    .all<{ id: string; streamer_id: string; platform: ActivityPlatform; reason: string }>();
  return marked.results;
}

/** The hourly repair job checks at most this many channels each run. */
export const REPAIR_BATCH = 25;
/** The job waits this long for one channel; the check itself goes on in the ingest object. */
export const REPAIR_CALL_MS = 10_000;
/** The checks of one run that wait for their ingest objects at once. */
const REPAIR_CONCURRENCY = 5;

const REPAIRABLE = `c.platform IN ('twitch','kick') AND c.status IN ('active','error')
  AND c.status_code IS NOT 'disconnecting' AND s.status <> 'suspended'`;

/** Asks the page's ingest object to check one channel. A failed call is logged and counted as `failed`. */
async function repairChannel(env: AppEnv, streamerId: string, platform: ActivityPlatform): Promise<string> {
  let result = "failed";
  try {
    const response = await within(callIngest(env, streamerId, "reconcile", { platform }), REPAIR_CALL_MS, null);
    const body: unknown = await response?.json().catch((): null => null);
    result = z
      .object({ result: z.string().max(32) })
      .catch({ result })
      .parse(body).result;
  } catch (error: unknown) {
    logError("channel_repair_failed", error);
  }
  return result;
}

/** Hourly: checks the provider subscriptions of up to REPAIR_BATCH Twitch and Kick channels and repairs them. */
export async function repairChannelSubscriptions(env: AppEnv, now: number): Promise<void> {
  if (channelsOff(env)) return;
  const from = "FROM channel_connections c JOIN streamers s ON s.id = c.streamer_id";
  const total = await env.DB.prepare(`SELECT count(*) AS count ${from} WHERE ${REPAIRABLE}`).first<number>("count");
  // With more channels than one run takes, each hour starts at another channel, so every channel gets its turn.
  const offset = (total ?? 0) > REPAIR_BATCH ? (Math.floor(now / 3_600_000) * REPAIR_BATCH) % (total ?? 1) : 0;
  const { results } = await env.DB.prepare(
    `SELECT c.streamer_id, c.platform ${from} WHERE ${REPAIRABLE} ORDER BY c.id LIMIT ? OFFSET ?`,
  )
    .bind(REPAIR_BATCH, offset)
    .all<{ streamer_id: string; platform: ActivityPlatform }>();
  // Each check is its own channel and never throws: they run side by side, a few at a time.
  const checked: string[] = await mapLimit(results, REPAIR_CONCURRENCY, (row) =>
    repairChannel(env, row.streamer_id, row.platform),
  );
  const counts: Record<string, number> = {};
  for (const result of checked) counts[result] = (counts[result] ?? 0) + 1;
  // Only counts: never a channel, a page or provider text.
  if (counts.repaired || counts.failed || counts.reauth) console.warn("channel_repair_run", counts);
}

/** How long a channel's page is remembered, so a burst of deliveries reads D1 once per isolate. */
export const ROUTE_CACHE_MS = 30_000;
/** The most routes one isolate keeps; past it, the cache starts again. */
const MAX_ROUTES = 10_000;
/** A channel without a connection is remembered this long, for signed notifications only. */
export const UNKNOWN_CACHE_MS = 10_000;
const routes = new Map<string, { streamerId: string | null; at: number }>();

/** Forgets every cached route (tests), or the route of one channel (a connect in this isolate). */
export function forgetRoutes(platform?: ActivityPlatform, externalId?: string): void {
  if (platform && externalId) routes.delete(`${platform}:${externalId}`);
  else routes.clear();
}

/**
 * The page that owns a channel. A cached route can be up to ROUTE_CACHE_MS old: a delivery for a channel that
 * was just disconnected then reaches the old page's ingest object, which drops it. An unknown channel is cached
 * for UNKNOWN_CACHE_MS, so a stream of notifications for an orphaned subscription reads D1 once in that time. A
 * connect clears its channel's entry in its own isolate; other isolates can wait up to UNKNOWN_CACHE_MS.
 */
export async function routeFor(
  env: AppEnv,
  platform: ActivityPlatform,
  externalId: string,
  now: number,
): Promise<string | null> {
  const key = `${platform}:${externalId}`;
  const cached = routes.get(key);
  if (cached && now - cached.at < (cached.streamerId === null ? UNKNOWN_CACHE_MS : ROUTE_CACHE_MS))
    return cached.streamerId;
  const connection = await connectionForChannel(env, platform, externalId);
  if (routes.size >= MAX_ROUTES) routes.clear();
  routes.set(key, { streamerId: connection?.streamerId ?? null, at: now });
  return connection?.streamerId ?? null;
}

/** The page whose ingest object receives a verified delivery for this channel, or null for an unknown channel. */
export async function connectionForChannel(
  env: AppEnv,
  platform: ActivityPlatform,
  externalId: string,
): Promise<{ streamerId: string } | null> {
  const row = await env.DB.prepare("SELECT streamer_id FROM channel_connections WHERE platform=? AND external_id=?")
    .bind(platform, externalId)
    .first<{ streamer_id: string }>();
  return row ? { streamerId: row.streamer_id } : null;
}
