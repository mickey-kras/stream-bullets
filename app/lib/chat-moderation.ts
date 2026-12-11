import { z } from "zod";
import { CHANNEL_PLATFORMS } from "../../db/enums";
import type { ActivityPlatform } from "./activity";

/**
 * Moderation in Live chat (issue #1044, docs/chat-bot.md#moderation): the owner deletes a chat message, or times out
 * or bans its sender, as the streamer's own account. Streamer tools and the OBS dock send the same request.
 */

export const MODERATION_ACTIONS = ["delete", "timeout", "ban"] as const;
export type ModerationAction = (typeof MODERATION_ACTIONS)[number];

/**
 * The lengths of a timeout, in seconds. The owner picks one of them, and the AI check uses 1800, 7200 and 86 400
 * (chat-ai-check.ts). Each one is a whole number of minutes for Kick, and each platform takes each one
 * (PLATFORM_TIMEOUT_LIMITS).
 */
export const TIMEOUT_CHOICES = [60, 600, 1800, 3600, 7200, 86_400] as const;
export type TimeoutSeconds = (typeof TIMEOUT_CHOICES)[number];

/**
 * The timeout limits of the platforms (docs/chat-bot.md#timeout-lengths). Twitch takes seconds, from 1 to two weeks.
 * Kick takes whole minutes, from 1 to 10 080 (7 days). A YouTube temporary ban takes `banDurationSeconds` and
 * documents no maximum. Instagram has no moderation.
 */
export const PLATFORM_TIMEOUT_LIMITS: Readonly<
  Record<Exclude<ActivityPlatform, "instagram">, { unit: "second" | "minute"; min: number; max: number | null }>
> = {
  twitch: { unit: "second", min: 1, max: 1_209_600 },
  kick: { unit: "minute", min: 1, max: 10_080 },
  youtube: { unit: "second", min: 1, max: null },
};

/**
 * The length of a timeout in the unit of the platform: minutes for Kick, seconds for Twitch and YouTube. Throws for a
 * length that the platform does not take, so no call goes out with a wrong length.
 */
export function platformTimeout(platform: ActivityPlatform, seconds: number): number {
  if (platform === "instagram") throw new RangeError("Instagram has no timeout.");
  const limit = PLATFORM_TIMEOUT_LIMITS[platform];
  const value: number = limit.unit === "minute" ? seconds / 60 : seconds;
  if (!Number.isInteger(value) || value < limit.min || (limit.max !== null && value > limit.max))
    throw new RangeError("The platform does not take this timeout length.");
  return value;
}

/** A message ID or a user ID as the activity feed has it (`id` in channel-normalize.ts). */
const FEED_ID = /^[\w:.-]{1,128}$/;
/** Twitch, Kick and Instagram user IDs are numbers. */
const NUMERIC_ID = /^\d{1,20}$/;
/** A YouTube channel ID: `UC` and 22 characters. */
const YOUTUBE_CHANNEL_ID = /^UC[\w-]{22}$/;

const USER_IDS: Readonly<Record<ActivityPlatform, RegExp>> = {
  twitch: NUMERIC_ID,
  youtube: YOUTUBE_CHANNEL_ID,
  kick: NUMERIC_ID,
  instagram: NUMERIC_ID,
};

const base = {
  platform: z.enum(CHANNEL_PLATFORMS),
  /** The message of the row. A timeout and a ban act on its sender. */
  messageId: z.string().regex(FEED_ID),
  userId: z.string().regex(FEED_ID),
};

/** A timeout and a ban act on a viewer: the naughty list has no message, so the message is optional for them. */
const viewer = { ...base, messageId: base.messageId.optional() };

/** The body of `POST /api/chat-bot/moderate` and `POST /api/dock/:handle/moderate`. */
export const chatModerationSchema = z
  .discriminatedUnion("action", [
    z.object({ ...base, action: z.literal("delete") }).strict(),
    z
      .object({
        ...viewer,
        action: z.literal("timeout"),
        durationSec: z.literal(TIMEOUT_CHOICES),
      })
      .strict(),
    z.object({ ...viewer, action: z.literal("ban") }).strict(),
  ])
  .refine((value): boolean => USER_IDS[value.platform].test(value.userId), {
    message: "Invalid user ID.",
    path: ["userId"],
  });
export type ChatModeration = z.infer<typeof chatModerationSchema>;

/**
 * The body of `POST /api/chat-bot/release` and `POST /api/dock/:handle/release`: the owner says that a message that the
 * AI check flagged is not a problem (docs/chat-bot.md#ai-check). The overlay can then show it.
 */
export const chatReleaseSchema = z
  .object({ platform: z.enum(CHANNEL_PLATFORMS), messageId: z.string().regex(FEED_ID) })
  .strict();
export type ChatRelease = z.infer<typeof chatReleaseSchema>;

/**
 * What the ingest object of the page answers to a moderation request. `done`: the platform took it. The others
 * name why nothing happened.
 */
export const MODERATION_RESULTS = [
  "done",
  "off",
  "reconnect",
  "paused",
  "rate",
  "own",
  "no_chat",
  "refused",
  "gone",
  "unavailable",
  "failed",
] as const;
export type ModerationResult = (typeof MODERATION_RESULTS)[number];
