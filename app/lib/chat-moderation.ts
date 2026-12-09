import { z } from "zod";
import { CHANNEL_PLATFORMS } from "../../db/enums";
import type { ActivityPlatform } from "./activity";

/**
 * Moderation in Live chat (issue #1044, docs/chat-bot.md#moderation): the owner deletes a chat message, or times out
 * or bans its sender, as the streamer's own account. Streamer tools and the OBS dock send the same request.
 */

export const MODERATION_ACTIONS = ["delete", "timeout", "ban"] as const;
export type ModerationAction = (typeof MODERATION_ACTIONS)[number];

/** The lengths of a timeout that the owner can pick, in seconds. Each one is a whole number of minutes for Kick. */
export const TIMEOUT_CHOICES = [60, 600, 3600, 86_400] as const;
export type TimeoutSeconds = (typeof TIMEOUT_CHOICES)[number];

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

/** The body of `POST /api/chat-bot/moderate` and `POST /api/dock/:handle/moderate`. */
export const chatModerationSchema = z
  .discriminatedUnion("action", [
    z.object({ ...base, action: z.literal("delete") }).strict(),
    z
      .object({
        ...base,
        action: z.literal("timeout"),
        durationSec: z.literal(TIMEOUT_CHOICES),
      })
      .strict(),
    z.object({ ...base, action: z.literal("ban") }).strict(),
  ])
  .refine((value): boolean => USER_IDS[value.platform].test(value.userId), {
    message: "Invalid user ID.",
    path: ["userId"],
  });
export type ChatModeration = z.infer<typeof chatModerationSchema>;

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
