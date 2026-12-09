import { z } from "zod";
import type { AppEnv } from "../env";
import {
  YOUTUBE_GAMING_CATEGORY,
  twitchDuration,
  type Game,
  type GameChoice,
  type PublishPlatform,
} from "../lib/schedule-publish";
import {
  ProviderError,
  ReauthRequired,
  providerClient,
  twitchAppToken,
  youtubeReason,
} from "./channel-providers.server";
import { STREAM_IMAGE_URL } from "./channel-schedule-read.server";
import { EXTERNAL_TIMEOUT_MS } from "./http.server";

/**
 * The official calls that publish a scheduled stream (docs/schedule-publishing.md): Twitch schedule segments
 * (`channel:manage:schedule`) and YouTube live broadcasts (`youtube.force-ssl`). A refused token throws
 * ReauthRequired; each other failure throws ProviderError with the status and, for Google, the reason. Errors and
 * logs never carry the provider body.
 */

/** The stream as the platforms get it. */
export interface PublishedStream {
  title: string;
  notes: string;
  startsAt: number;
  durationMin: number;
  /** The IANA zone of the owner: Twitch shows the segment in it. */
  tz: string;
  game: Game | null;
}

/** The stream on the platform after a create. */
export interface PlatformStream {
  externalId: string;
  url: string;
}

async function call(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<unknown> {
  const response = await fetch(url, {
    method,
    headers: {
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
  });
  if (response.status === 401) throw new ReauthRequired();
  if (!response.ok) {
    const answer: unknown = await response.json().catch((): null => null);
    throw new ProviderError(response.status, youtubeReason(answer));
  }
  return response.status === 204 ? null : response.json().catch((): null => null);
}

// Twitch -------------------------------------------------------------------------------------------------------

function twitchHeaders(env: AppEnv, accessToken: string): Record<string, string> {
  return { Authorization: `Bearer ${accessToken}`, "Client-Id": providerClient(env, "twitch").id };
}

function segmentUrl(broadcasterId: string, id: string | null): string {
  const query = new URLSearchParams({ broadcaster_id: broadcasterId, ...(id === null ? {} : { id }) });
  return `https://api.twitch.tv/helix/schedule/segment?${query}`;
}

const twitchSegmentSchema = z.object({
  data: z.object({
    broadcaster_login: z.string().regex(/^\w{1,64}$/),
    segments: z.array(z.object({ id: z.string().regex(/^[\w+/=-]{1,256}$/) })).min(1),
  }),
});

function twitchFields(stream: PublishedStream): Record<string, string | number> {
  return {
    start_time: new Date(stream.startsAt).toISOString(),
    timezone: stream.tz,
    duration: twitchDuration(stream.durationMin),
    title: stream.title,
  };
}

/** Create Channel Stream Schedule Segment: one stream, not recurring. Only affiliates and partners may (403). */
export async function twitchCreate(
  env: AppEnv,
  accessToken: string,
  broadcasterId: string,
  stream: PublishedStream,
): Promise<PlatformStream> {
  const body = twitchSegmentSchema.parse(
    await call("POST", segmentUrl(broadcasterId, null), twitchHeaders(env, accessToken), {
      ...twitchFields(stream),
      is_recurring: false,
      ...(stream.game ? { category_id: stream.game.id } : {}),
    }),
  );
  return {
    externalId: body.data.segments[0].id,
    url: `https://www.twitch.tv/${body.data.broadcaster_login.toLowerCase()}`,
  };
}

/** Update Channel Stream Schedule Segment. An empty `category_id` removes the category. */
export async function twitchUpdate(
  env: AppEnv,
  accessToken: string,
  broadcasterId: string,
  id: string,
  stream: PublishedStream,
): Promise<void> {
  await call("PATCH", segmentUrl(broadcasterId, id), twitchHeaders(env, accessToken), {
    ...twitchFields(stream),
    category_id: stream.game?.id ?? "",
  });
}

/** A cancel keeps the segment on Twitch, marked cancelled, as Twitch shows a cancelled stream. */
export async function twitchCancel(env: AppEnv, accessToken: string, broadcasterId: string, id: string): Promise<void> {
  await call("PATCH", segmentUrl(broadcasterId, id), twitchHeaders(env, accessToken), { is_canceled: true });
}

export async function twitchDelete(env: AppEnv, accessToken: string, broadcasterId: string, id: string): Promise<void> {
  await call("DELETE", segmentUrl(broadcasterId, id), twitchHeaders(env, accessToken));
}

const twitchCategoriesSchema = z.object({
  data: z.array(
    z.object({ id: z.string().regex(/^\d{1,32}$/), name: z.string().max(200), box_art_url: z.string().max(500) }),
  ),
});

/** The size of a cover in the game list. */
const LIST_COVER_SIZE = "144x192";

/** Search Categories with an app token: the shared game list (docs/schedule-publishing.md#games). */
export async function twitchCategories(env: AppEnv, query: string): Promise<GameChoice[]> {
  const url = `https://api.twitch.tv/helix/search/categories?${new URLSearchParams({ query, first: "20" })}`;
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${await twitchAppToken(env)}`,
      "Client-Id": providerClient(env, "twitch").id,
    },
    signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
  });
  if (!response.ok) throw new ProviderError(response.status);
  return twitchCategoriesSchema.parse(await response.json()).data.flatMap((item): GameChoice[] => {
    const name: string = item.name.trim().slice(0, 100);
    if (name.length === 0) return [];
    const cover: string = item.box_art_url.replace("{width}x{height}", LIST_COVER_SIZE);
    return [{ id: item.id, name, cover: STREAM_IMAGE_URL.test(cover) ? cover : null }];
  });
}

// YouTube ------------------------------------------------------------------------------------------------------

const YOUTUBE_API = "https://www.googleapis.com/youtube/v3";

/** The quota units of each call (YouTube Data API quota table). */
export const YOUTUBE_UNITS = { broadcast: 1, videoRead: 1, video: 50 } as const;

/** What the app changed on a YouTube video for the game: the tag it added, and the category before Gaming. */
export interface YoutubeGameApplied {
  tag: string | null;
  categoryBefore: string | null;
}

export const NOTHING_APPLIED: YoutubeGameApplied = { tag: null, categoryBefore: null };

/**
 * YouTube has no API field for the game title (Google issue 136362569): the game sets the Gaming category, and,
 * when `gameText`, its name goes into the description and the tags, which YouTube reads to find the game.
 */
function youtubeDescription(stream: PublishedStream, gameText: boolean): string {
  const game: string = gameText && stream.game ? stream.game.name : "";
  return [stream.notes, game].filter((part: string): boolean => part.length > 0).join("\n\n");
}

function broadcastSnippet(stream: PublishedStream, gameText: boolean): Record<string, string> {
  return {
    title: stream.title,
    description: youtubeDescription(stream, gameText),
    scheduledStartTime: new Date(stream.startsAt).toISOString(),
    scheduledEndTime: new Date(stream.startsAt + stream.durationMin * 60_000).toISOString(),
  };
}

/** The video needs a call when the stream has a game, or when the app set a game that must go. */
function gameStep(stream: PublishedStream, applied: YoutubeGameApplied): boolean {
  return stream.game !== null || applied.tag !== null || applied.categoryBefore !== null;
}

const youtubeVideoSchema = z.object({
  items: z.array(
    z.object({
      snippet: z.object({
        categoryId: z.string().regex(/^\d{1,4}$/),
        tags: z.array(z.string()).optional(),
        defaultAudioLanguage: z.string().optional(),
      }),
    }),
  ),
});

/**
 * Sets or clears the game on the video of the broadcast: videos.list (1 unit), then videos.update (50 units).
 * videos.update clears each snippet field that it does not get, so the call sends back the tags and the audio
 * language of the owner. Returns what the app changed, which the next call gets as `applied`.
 */
export async function youtubeGame(
  accessToken: string,
  id: string,
  stream: PublishedStream,
  gameText: boolean,
  applied: YoutubeGameApplied,
): Promise<YoutubeGameApplied> {
  if (!gameStep(stream, applied)) return applied;
  const auth: Record<string, string> = { Authorization: `Bearer ${accessToken}` };
  const { items } = youtubeVideoSchema.parse(
    await call("GET", `${YOUTUBE_API}/videos?${new URLSearchParams({ part: "snippet", id })}`, auth),
  );
  if (items.length === 0) throw new ProviderError(404);
  const { categoryId, tags = [], defaultAudioLanguage } = items[0].snippet;
  const wanted: string | null = gameText && stream.game ? stream.game.name : null;
  const kept: string[] = tags.filter((value: string): boolean => value !== applied.tag);
  // A tag that the owner added already stays theirs: the app owns only a tag that it adds.
  const tag: string | null = wanted !== null && !kept.includes(wanted) ? wanted : null;
  const ownCategory: string | null = categoryId === YOUTUBE_GAMING_CATEGORY ? null : categoryId;
  const categoryBefore: string | null = stream.game ? (applied.categoryBefore ?? ownCategory) : null;
  await call("PUT", `${YOUTUBE_API}/videos?part=snippet`, auth, {
    id,
    snippet: {
      title: stream.title,
      description: youtubeDescription(stream, gameText),
      categoryId: stream.game ? YOUTUBE_GAMING_CATEGORY : (applied.categoryBefore ?? categoryId),
      tags: tag ? [...kept, tag] : kept,
      ...(defaultAudioLanguage ? { defaultAudioLanguage } : {}),
    },
  });
  return { tag, categoryBefore };
}

/** The units that a create or an update of this stream spends. */
export function youtubeUnits(stream: PublishedStream, applied: YoutubeGameApplied): number {
  return YOUTUBE_UNITS.broadcast + (gameStep(stream, applied) ? YOUTUBE_UNITS.videoRead + YOUTUBE_UNITS.video : 0);
}

const youtubeBroadcastSchema = z.object({ id: z.string().regex(/^[\w-]{1,64}$/) });

/** liveBroadcasts.insert: a public scheduled broadcast. The caller then sets the game with youtubeGame. */
export async function youtubeCreate(
  accessToken: string,
  stream: PublishedStream,
  gameText: boolean,
): Promise<PlatformStream> {
  const { id } = youtubeBroadcastSchema.parse(
    await call(
      "POST",
      `${YOUTUBE_API}/liveBroadcasts?part=snippet,status`,
      { Authorization: `Bearer ${accessToken}` },
      {
        snippet: broadcastSnippet(stream, gameText),
        status: { privacyStatus: "public", selfDeclaredMadeForKids: false },
      },
    ),
  );
  return { externalId: id, url: `https://www.youtube.com/watch?v=${id}` };
}

/** liveBroadcasts.update of the snippet, then the game. */
export async function youtubeUpdate(
  accessToken: string,
  id: string,
  stream: PublishedStream,
  gameText: boolean,
  applied: YoutubeGameApplied,
): Promise<YoutubeGameApplied> {
  await call(
    "PUT",
    `${YOUTUBE_API}/liveBroadcasts?part=snippet`,
    { Authorization: `Bearer ${accessToken}` },
    { id, snippet: broadcastSnippet(stream, gameText) },
  );
  return youtubeGame(accessToken, id, stream, gameText, applied);
}

/** YouTube has no cancelled broadcast: a cancel deletes it, as a delete does. */
export async function youtubeDelete(accessToken: string, id: string): Promise<void> {
  await call("DELETE", `${YOUTUBE_API}/liveBroadcasts?${new URLSearchParams({ id })}`, {
    Authorization: `Bearer ${accessToken}`,
  });
}

/** YouTube Studio for one broadcast: the owner sets the game title there. */
export function studioUrl(platform: PublishPlatform, externalId: string | null): string | null {
  if (platform !== "youtube" || externalId === null) return null;
  return `https://studio.youtube.com/video/${encodeURIComponent(externalId)}/livestreaming`;
}
