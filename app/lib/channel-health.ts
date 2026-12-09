import { catch as withFallback, z } from "zod";
import { CHANNEL_PLATFORMS, CHANNEL_STATUSES } from "../../db/enums";
import type { ActivityPlatform, ChannelStatus } from "./activity";
import { POSTING_STATES, type PostingState } from "./chat-bot";

/** One platform as GET /api/channels and the Streamer tools loader list it. */
export interface ChannelView {
  platform: ActivityPlatform;
  available: boolean;
  connection: {
    displayName: string;
    status: ChannelStatus;
    code: string | null;
    connectedAt: number;
    lastEventAt: number | null;
    updatedAt: number;
  } | null;
  /**
   * Whether the connection reads support events. False without a connection, for a connection whose authorization
   * has no permission for them, and after the provider refused them.
   */
  support: boolean;
  /** Whether the chatbot can post on the platform (docs/chat-bot.md). */
  posting: PostingState;
  /** Whether the owner can moderate the chat of the platform in Live (docs/chat-bot.md#moderation). */
  moderation: PostingState;
}

/** The body of GET /api/channels. Fields that the panel does not read are dropped. */
export const channelsResponseSchema: z.ZodType<{ channels: ChannelView[] }> = z.object({
  channels: z.array(
    z.object({
      platform: z.enum(CHANNEL_PLATFORMS),
      available: z.boolean(),
      connection: z
        .object({
          displayName: z.string(),
          status: z.enum(CHANNEL_STATUSES),
          code: z.string().nullable(),
          connectedAt: z.number(),
          lastEventAt: z.number().nullable(),
          updatedAt: z.number(),
        })
        .nullable(),
      support: z.boolean(),
      posting: withFallback(z.enum(POSTING_STATES), "off"),
      moderation: withFallback(z.enum(POSTING_STATES), "off"),
    }),
  ),
});

/**
 * The health of one platform. "unavailable" is a connection of a platform that this site does not offer: the
 * owner cannot repair it here, and it delivers no chat.
 */
export type ChannelHealth = "healthy" | "attention" | "none" | "unavailable";

export function channelHealth(channel: ChannelView): ChannelHealth {
  if (channel.connection === null) return "none";
  if (!channel.available) return "unavailable";
  return channel.connection.status === "active" ? "healthy" : "attention";
}

/**
 * The status codes of a problem that ends without the owner: the YouTube quota resets, and the feed checks refused
 * webhooks again. The message of each other problem asks the owner to reconnect.
 */
const ENDS_WITHOUT_OWNER: ReadonlySet<string> = new Set<string>(["quota_exhausted", "webhooks_rejected"]);

/**
 * What the status icon of a channel card shows. `repairing` is a problem that ends without the owner. `problem`
 * needs the owner. `support_missing` is a connection that delivers chat and reads no support events: the owner
 * reconnects it one time. It is a state of the card only. It is not a health problem (`channelHealth`), so the
 * page tells no news about it and the Live section shows the channel as connected.
 */
export type ChannelCardState = "healthy" | "repairing" | "problem" | "support_missing";

/** The state of the status icon, or null for a card without one: no connection, or a platform that is not offered. */
export function channelCardState(channel: ChannelView): ChannelCardState | null {
  const health: ChannelHealth = channelHealth(channel);
  if (channel.connection === null || health === "none" || health === "unavailable") return null;
  if (health === "attention") {
    const { status, code } = channel.connection;
    return status === "error" && code !== null && ENDS_WITHOUT_OWNER.has(code) ? "repairing" : "problem";
  }
  // Instagram sends no events for alerts and goals: nothing is missing.
  return channel.support || channel.platform === "instagram" ? "healthy" : "support_missing";
}

/** True when at least one connected platform delivers chat. */
export function deliversChat(channels: readonly ChannelView[]): boolean {
  return channels.some((channel: ChannelView): boolean => channelHealth(channel) === "healthy");
}

/** The platforms whose chat the owner can moderate in Live: moderation is on and the authorization allows it. */
export function moderatedPlatforms(channels: readonly ChannelView[]): ReadonlySet<ActivityPlatform> {
  return new Set<ActivityPlatform>(
    channels
      .filter((channel: ChannelView): boolean => channel.connection !== null && channel.moderation === "ready")
      .map((channel: ChannelView): ActivityPlatform => channel.platform),
  );
}

/** A connected platform that got a problem ("attention") or that works again ("healthy"). */
export interface HealthChange {
  channel: ChannelView;
  to: "attention" | "healthy";
}

/**
 * The platforms whose health changed between two reads: healthy to a problem, or a problem to healthy. A new
 * connection, a removed connection and another code for the same problem state are no change.
 */
export function healthChanges(previous: readonly ChannelView[], next: readonly ChannelView[]): HealthChange[] {
  const changes: HealthChange[] = [];
  for (const channel of next) {
    const before: ChannelView | undefined = previous.find(
      (item: ChannelView): boolean => item.platform === channel.platform,
    );
    if (!before) continue;
    const from: ChannelHealth = channelHealth(before);
    const to: ChannelHealth = channelHealth(channel);
    if (from === "healthy" && to === "attention") changes.push({ channel, to });
    if (from === "attention" && to === "healthy") changes.push({ channel, to });
  }
  return changes;
}

const AGE_UNITS: readonly (readonly [Intl.RelativeTimeFormatUnit, number])[] = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
  ["second", 1000],
];

/**
 * The age of a time as text in the locale, for example "2 minutes ago". Null means "just now": less than a
 * second, or a time ahead of this clock.
 */
export function relativeAge(at: number, now: number, locale: string): string | null {
  const elapsed: number = now - at;
  for (const [unit, size] of AGE_UNITS) {
    if (elapsed >= size)
      return new Intl.RelativeTimeFormat(locale, { numeric: "always" }).format(-Math.floor(elapsed / size), unit);
  }
  return null;
}
