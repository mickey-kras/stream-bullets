import { z } from "zod";
import type { AppEnv } from "../env";
import { ProviderError, getJson, providerClient, streamTitle, twitchAppToken } from "./channel-providers.server";
import { unread } from "./schedule-read-log";

/** The reads of the schedule import: the scheduled streams of a Twitch or YouTube channel (docs/channel-connections.md). */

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
  // Complete: the last page, a page past `until`, or no schedule (404).
  let complete = false;
  try {
    for await (const body of twitchSchedulePages(headers, broadcasterId, from)) {
      const read = twitchStreams(body, until);
      streams.push(...read.streams);
      if (read.past || !body.pagination?.cursor) {
        complete = true;
        break;
      }
    }
  } catch (error: unknown) {
    if (!(error instanceof ProviderError && error.status === 404)) throw error;
    complete = true;
  }
  return complete ? await withCovers(headers, streams) : unread("twitch", "pages");
}

/**
 * The pages of a channel's Twitch schedule from `from`, at most `pages` of them. A page is read only after the
 * caller took the one before: its request needs that page's cursor.
 */
async function* twitchSchedulePages(
  headers: Record<string, string>,
  broadcasterId: string,
  from: number,
  pages: number = TWITCH_SCHEDULE_PAGES,
  cursor?: string,
): AsyncGenerator<z.infer<typeof twitchScheduleSchema>, void, undefined> {
  if (pages <= 0) return;
  const url = new URL("https://api.twitch.tv/helix/schedule");
  url.search = new URLSearchParams({
    broadcaster_id: broadcasterId,
    start_time: new Date(from).toISOString(),
    first: "25",
    ...(cursor ? { after: cursor } : {}),
  }).toString();
  const body = twitchScheduleSchema.parse(await getJson(url.toString(), headers));
  yield body;
  const next: string | undefined = body.pagination?.cursor;
  if (next) yield* twitchSchedulePages(headers, broadcasterId, from, pages - 1, next);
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

export const YOUTUBE_UPCOMING_PAGES = 4; // Pages of 50 broadcasts the import reads at most, 1 quota unit each.

/**
 * The upcoming broadcasts of the token's channel that start before `until` (liveBroadcasts.list, upcoming, pages of
 * 50). `spend` takes the quota unit of each page (null: no quota). Private ones and ones without a planned start are
 * left out. Unlisted ones stay, marked `unlisted` (not machine translated). Null, with a log, when the read stops.
 */
export async function youtubeUpcoming(
  accessToken: string,
  until: number,
  spend: () => Promise<number | null>,
): Promise<ImportedStream[] | null> {
  const streams: ImportedStream[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < YOUTUBE_UPCOMING_PAGES; page += 1) {
    if ((await spend()) === null) return unread("youtube", "quota");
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
  return unread("youtube", "pages");
}
