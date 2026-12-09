import { z } from "zod";
import { PUBLICATION_STATES, PUBLISH_FAILURES, PUBLISH_PLATFORMS } from "../../db/enums";
import type { ActivityPlatform } from "./activity";

/**
 * Publishing of scheduled streams to the connected channels (docs/schedule-publishing.md). The owner turns it on for
 * each platform, and the connect then asks for the schedule write scope. Kick has no schedule API.
 */

export { PUBLICATION_STATES, PUBLISH_FAILURES, PUBLISH_PLATFORMS } from "../../db/enums";
export type PublishPlatform = (typeof PUBLISH_PLATFORMS)[number];

/** The scopes that publishing needs. On YouTube it is the scope of chat posting too. */
export const SCHEDULE_SCOPES: Readonly<Record<ActivityPlatform, readonly string[]>> = {
  twitch: ["channel:manage:schedule"],
  youtube: ["https://www.googleapis.com/auth/youtube.force-ssl"],
  kick: [],
  instagram: [],
};

export function publishGranted(platform: PublishPlatform, scopes: readonly string[]): boolean {
  return SCHEDULE_SCOPES[platform].every((scope: string): boolean => scopes.includes(scope));
}

/** `off`: publishing is off. `ready`: on, and the connection allows it. `reconnect`: on, and it does not. */
export const PUBLISH_STATES = ["off", "ready", "reconnect"] as const;
export type PublishState = (typeof PUBLISH_STATES)[number];

/**
 * Why a platform does not have the current version of a stream. `reconnect`: no connection or no scope.
 * `refused`: the platform does not allow it, for example a single Twitch stream of a channel that is not an
 * affiliate or a partner. `rejected`: the platform refused a value, for example a start that overlaps another
 * Twitch segment. `quota`: the YouTube quota of the day is spent. `gone`: the platform no longer has the stream.
 * `failed`: the platform did not answer. `unavailable`: channels are off on the server.
 */
export type PublishFailure = (typeof PUBLISH_FAILURES)[number];

/** The state of one stream on one platform. `cancelled`: the platform has the cancellation. */
export type PublicationState = (typeof PUBLICATION_STATES)[number];

export interface Publication {
  eventId: string;
  platform: PublishPlatform;
  state: PublicationState;
  failure: PublishFailure | null;
  /** The stream on the platform. Null before the first create. */
  url: string | null;
  /** YouTube Studio for the broadcast, where the owner sets the game title. Null on Twitch. */
  studioUrl: string | null;
  updatedAt: number;
}

/** The platforms that a create or an edit asks for. Absent: none. */
export const publishTargetsSchema = z.array(z.enum(PUBLISH_PLATFORMS)).max(PUBLISH_PLATFORMS.length).default([]);

/** A game of the shared list: a Twitch category. */
export const gameSchema = z
  .object({ id: z.string().regex(/^\d{1,32}$/), name: z.string().trim().min(1).max(100) })
  .strict();
export type Game = z.infer<typeof gameSchema>;

export interface GameChoice extends Game {
  /** The Twitch box art, or null. */
  cover: string | null;
}

/** The YouTube video category of games. */
/** The names of the platforms in messages. */
export const PUBLISH_NAMES: Readonly<Record<PublishPlatform, string>> = { twitch: "Twitch", youtube: "YouTube" };

export const YOUTUBE_GAMING_CATEGORY = "20";

export const publishSettingsSchema = z
  .object({
    twitch: z.boolean().optional(),
    youtube: z.boolean().optional(),
    /** On YouTube, the game name goes into the description and the tags. On by default. */
    youtubeGameText: z.boolean().optional(),
  })
  .strict();
export type PublishSettingsPatch = z.infer<typeof publishSettingsSchema>;

export interface PublishSettings {
  twitch: boolean;
  youtube: boolean;
  youtubeGameText: boolean;
}

/** `GET /api/schedule/publishing`: the settings and the state of each platform. */
export interface PublishView {
  settings: PublishSettings;
  states: Record<PublishPlatform, PublishState>;
}

export const DEFAULT_PUBLISH_SETTINGS: PublishSettings = { twitch: false, youtube: false, youtubeGameText: true };

/** Twitch takes 30 to 1380 minutes. */
export function twitchDuration(minutes: number): number {
  return Math.min(1380, Math.max(30, minutes));
}
