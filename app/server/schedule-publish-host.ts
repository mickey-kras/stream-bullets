import { z } from "zod";
import type { AppEnv } from "../env";
import type { ActivityPlatform } from "../lib/activity";
import { PUBLISH_FAILURES, PUBLISH_PLATFORMS, gameSchema, type PublishFailure } from "../lib/schedule-publish";
import { spendYoutubeQuota } from "./channel-ingest-limits";
import type { Connection } from "./channel-ingest-state";
import { ProviderError, ReauthRequired } from "./channel-providers.server";
import { channelsOff, type StoredTokens } from "./channel-tokens.server";
import {
  NOTHING_APPLIED,
  YOUTUBE_UNITS,
  twitchCancel,
  twitchCreate,
  twitchDelete,
  twitchUpdate,
  youtubeCreate,
  youtubeDelete,
  youtubeGame,
  youtubeUnits,
  youtubeUpdate,
  type PlatformStream,
  type PublishedStream,
  type YoutubeGameApplied,
} from "./schedule-publish-calls.server";

/**
 * The publish requests of the Worker in the ChannelIngest object of a page, which holds the tokens
 * (docs/schedule-publishing.md). The Worker checked the owner, the setting and the scope.
 */

const streamSchema = z
  .object({
    title: z.string().min(1).max(100),
    notes: z.string().max(1000),
    startsAt: z.number().int().nonnegative(),
    durationMin: z.number().int().min(15).max(1440),
    tz: z.string().min(1).max(64),
    game: gameSchema.nullable(),
  })
  .strict();

const externalIdSchema = z.string().regex(/^[\w+/=-]{1,256}$/);

/** What the app changed on a YouTube video for the game (YoutubeGameApplied). Twitch sends nothing changed. */
const appliedSchema = z
  .object({
    tag: z.string().min(1).max(100).nullable(),
    categoryBefore: z
      .string()
      .regex(/^\d{1,4}$/)
      .nullable(),
  })
  .strict();

export const publishRequestSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("create"),
      platform: z.enum(PUBLISH_PLATFORMS),
      stream: streamSchema,
      gameText: z.boolean(),
    })
    .strict(),
  z
    .object({
      action: z.literal("update"),
      platform: z.enum(PUBLISH_PLATFORMS),
      externalId: externalIdSchema,
      stream: streamSchema,
      gameText: z.boolean(),
      applied: appliedSchema,
    })
    .strict(),
  z
    .object({ action: z.enum(["cancel", "delete"]), platform: z.enum(PUBLISH_PLATFORMS), externalId: externalIdSchema })
    .strict(),
]);
export type PublishRequest = z.infer<typeof publishRequestSchema>;

const platformStreamSchema = z.object({
  externalId: externalIdSchema,
  url: z.string().regex(/^https:\/\/\S{1,490}$/),
});

export const publishAnswerSchema = z.union([
  z.object({
    result: z.literal("done"),
    stream: platformStreamSchema.nullable(),
    /** YouTube: what the app now has on the video for the game. */
    applied: appliedSchema.optional(),
  }),
  z.object({
    result: z.enum(PUBLISH_FAILURES),
    /** A create whose game failed: the broadcast exists, so it keeps its id and the retry updates it. */
    stream: platformStreamSchema.optional(),
  }),
]);
export type PublishAnswer = z.infer<typeof publishAnswerSchema>;

export interface PublishDeps {
  env: AppEnv;
  streamerId: () => string | undefined;
  connection: (platform: ActivityPlatform) => Promise<Connection | null>;
  freshTokens: (platform: ActivityPlatform, connection: Connection) => Promise<StoredTokens>;
}

/** The failure of a provider error. A 404 means the platform has no such stream. */
export function publishFailure(error: unknown): PublishFailure {
  if (error instanceof ReauthRequired) return "reconnect";
  if (!(error instanceof ProviderError)) return "failed";
  if (error.status === 404) return "gone";
  if (error.status === 400) return "rejected";
  if (error.status === 403 && (error.reason === "quotaExceeded" || error.reason === "rateLimitExceeded"))
    return "quota";
  if (error.status === 403) return "refused";
  return "failed";
}

async function run(
  env: AppEnv,
  request: PublishRequest,
  connection: Connection,
  accessToken: string,
): Promise<PublishAnswer> {
  const stream: PublishedStream | null = "stream" in request ? request.stream : null;
  const gameText: boolean = "gameText" in request && request.gameText;
  if (request.platform === "twitch") {
    const channel: string = connection.externalId;
    if (request.action === "create")
      return { result: "done", stream: await twitchCreate(env, accessToken, channel, stream!) };
    if (request.action === "update") await twitchUpdate(env, accessToken, channel, request.externalId, stream!);
    else if (request.action === "cancel") await twitchCancel(env, accessToken, channel, request.externalId);
    else await twitchDelete(env, accessToken, channel, request.externalId);
    return { result: "done", stream: null };
  }
  if (request.action === "create") {
    const made: PlatformStream = await youtubeCreate(accessToken, stream!, gameText);
    // The broadcast exists now: a failed game keeps its id, so the retry updates it and creates no second one.
    try {
      const applied = await youtubeGame(accessToken, made.externalId, stream!, gameText, NOTHING_APPLIED);
      return { result: "done", stream: made, applied };
    } catch (error: unknown) {
      const failure: PublishFailure = publishFailure(error);
      console.warn("schedule_publish_failed", { platform: "youtube", action: "game", failure });
      return { result: failure, stream: made };
    }
  }
  if (request.action === "update") {
    const applied = await youtubeUpdate(accessToken, request.externalId, stream!, gameText, request.applied);
    return { result: "done", stream: null, applied };
  }
  await youtubeDelete(accessToken, request.externalId);
  return { result: "done", stream: null };
}

/** One publish call. A failure never changes the connection: reading the channel can still work without the scope. */
export async function publishRequested(deps: PublishDeps, request: PublishRequest): Promise<PublishAnswer> {
  const { env } = deps;
  if (channelsOff(env)) return { result: "unavailable" };
  const connection: Connection | null = await deps.connection(request.platform);
  if (!connection || connection.status === "needs_reauth") return { result: "reconnect" };
  if (connection.suspended) return { result: "unavailable" };
  try {
    const tokens: StoredTokens = await deps.freshTokens(request.platform, connection);
    if (request.platform === "youtube") {
      let units: number = YOUTUBE_UNITS.broadcast;
      if ("stream" in request) {
        const applied: YoutubeGameApplied = request.action === "update" ? request.applied : NOTHING_APPLIED;
        units = youtubeUnits(request.stream, applied);
      }
      if ((await spendYoutubeQuota(env.DB, deps.streamerId(), units, Date.now())) === null) return { result: "quota" };
    }
    return await run(env, request, connection, tokens.accessToken);
  } catch (error: unknown) {
    const failure: PublishFailure = publishFailure(error);
    console.warn("schedule_publish_failed", {
      platform: request.platform,
      action: request.action,
      failure,
      status: error instanceof ProviderError ? error.status : null,
    });
    return { result: failure };
  }
}
