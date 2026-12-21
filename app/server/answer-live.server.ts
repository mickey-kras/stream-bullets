import { z } from "zod";
import { STREAM_PLATFORMS } from "../../db/enums";
import type { AppEnv } from "../env";
import { sessionTimelineSchema } from "../lib/stream-report";
import type { LiveInterval } from "../lib/stream-session";
import type { StreamPlatform } from "../types";
import { twitchLiveStream } from "./channel-providers.server";
import { activityAvailable } from "./channel-tokens.server";
import { callIngest } from "./ingest-call.server";
import { CHECKPOINT_MS, WRITE_RETRY_MS } from "./session-host";

// The stream that is live on a page now, for the time ranges of a reply (app/server/comment-answers.server.ts).
// The server knows a live platform from three sources: the connected Twitch channel, the live stream session of
// the page, and the schedule. The address of a live YouTube stream comes from the broadcast whose chat the ingest
// object reads, else from the schedule. It reads no other platform.

/** One platform where the stream is live: its address without a time code, and the start of the stream there. */
export interface LiveLink {
  platform: StreamPlatform;
  url: string;
  startedAt: number;
}

export interface LiveSource {
  // Null: the server knows no title.
  title: string | null;
  // The scheduled stream, which has translations of its title.
  eventId: string | null;
  sessionId: string | null;
  // A live platform without a known address has no link.
  links: LiveLink[];
}

/**
 * The platforms whose live signal carries the start of the broadcast (app/server/channel-live.ts). The session
 * keeps that start for an interval of these platforms. YouTube gives no start: its interval starts when the server
 * first saw the stream, which can be late in the broadcast.
 */
const PROVIDER_START: ReadonlySet<StreamPlatform> = new Set<StreamPlatform>(["twitch", "kick"]);

const eventRow = z.object({
  id: z.string(),
  title: z.string(),
  platform: z.enum(STREAM_PLATFORMS),
  url: z.string(),
  starts_at: z.number(),
});
type EventRow = z.infer<typeof eventRow>;

const sessionRow = z.object({
  id: z.string(),
  title: z.string().nullable(),
  updated_at: z.number(),
  timeline: z.string(),
  event_id: z.string().nullable(),
  event_title: z.string().nullable(),
  event_platform: z.enum(STREAM_PLATFORMS).nullable(),
  event_url: z.string().nullable(),
  event_starts_at: z.number().nullable(),
});

const sourceRows = z.array(z.object({ platform: z.enum(STREAM_PLATFORMS), url: z.string() }));

interface LiveSession {
  id: string;
  title: string | null;
  event: EventRow | null;
  // The start of the stream on each platform that was live at the last write of the session.
  since: Map<StreamPlatform, number>;
}

// The scheduled stream of the page that is live now (`effectiveStatus`), newest start first. Not a stream that the
// owner hid, and not a stream whose session ended: that broadcast is over before its scheduled end.
async function liveEvent(env: AppEnv, streamerId: string, now: number): Promise<EventRow | null> {
  const row = await env.DB.prepare(
    `SELECT id,title,platform,url,starts_at FROM stream_events WHERE streamer_id=?1 AND hidden=0 AND status IN ('scheduled','live')
      AND (status='live' OR starts_at <= ?2) AND ?2 < starts_at + duration_min*60000
      AND NOT EXISTS(SELECT 1 FROM stream_sessions s WHERE s.event_id=stream_events.id AND s.status='ended')
      ORDER BY starts_at DESC, id LIMIT 1`,
  )
    .bind(streamerId, now)
    .first();
  return row ? eventRow.parse(row) : null;
}

// The live Twitch stream of the page's connected channel. The test deployment reads no platform; a failed read
// counts as offline, so the range falls back to the session and the schedule.
async function liveTwitch(env: AppEnv, streamerId: string): Promise<Awaited<ReturnType<typeof twitchLiveStream>>> {
  if (env.APP_ENV === "test" || !activityAvailable(env)) return null;
  const connection = await env.DB.prepare(
    "SELECT external_id FROM channel_connections WHERE streamer_id=? AND platform='twitch' AND status <> 'needs_reauth'",
  )
    .bind(streamerId)
    .first<{ external_id: string }>();
  if (!connection) return null;
  try {
    return await twitchLiveStream(env, connection.external_id);
  } catch (error: unknown) {
    console.warn("answer_live_read_failed", {
      platform: "twitch",
      cause: error instanceof Error ? error.name : "unknown",
    });
    return null;
  }
}

const liveVideo = z.object({
  videoId: z
    .string()
    .regex(/^[\w-]{11}$/)
    .nullable(),
});

/**
 * The address of the YouTube broadcast whose live chat the ingest object of the page reads, or null. The ingest
 * object reads its own storage: the request costs no YouTube quota. A broadcast that is not on the schedule has
 * its address only here. A failed read counts as none, so the link falls back to the schedule.
 */
async function liveYoutubeUrl(env: AppEnv, streamerId: string): Promise<string | null> {
  if (!activityAvailable(env)) return null;
  try {
    const response: Response = await callIngest(env, streamerId, "live-video");
    if (!response.ok) throw new Error(`live_video_${response.status}`);
    const { videoId } = liveVideo.parse(await response.json());
    return videoId === null ? null : `https://www.youtube.com/watch?v=${videoId}`;
  } catch (error: unknown) {
    console.warn("answer_live_read_failed", {
      platform: "youtube",
      cause: error instanceof Error ? error.name : "unknown",
    });
    return null;
  }
}

/**
 * The live stream session of the page, with its scheduled stream. The session object writes the row at each
 * checkpoint, so a row without a write for two checkpoints is not live. The row keeps each interval with an end:
 * an interval that reaches the last write is open, and its platform is live.
 */
async function liveSession(env: AppEnv, streamerId: string, now: number): Promise<LiveSession | null> {
  const found = await env.DB.prepare(
    `SELECT s.id,s.title,s.updated_at,s.timeline,e.id AS event_id,e.title AS event_title,e.platform AS event_platform,
        e.url AS event_url,e.starts_at AS event_starts_at
      FROM stream_sessions s LEFT JOIN stream_events e ON e.id=s.event_id AND e.hidden=0
      WHERE s.streamer_id=?1 AND s.status='live' AND s.updated_at >= ?2 ORDER BY s.started_at DESC LIMIT 1`,
  )
    .bind(streamerId, now - 2 * CHECKPOINT_MS)
    .first();
  if (!found) return null;
  const row = sessionRow.parse(found);
  const since = new Map<StreamPlatform, number>();
  let timeline: unknown = null;
  try {
    timeline = JSON.parse(row.timeline);
  } catch {
    // A damaged timeline is not valid: the schema refuses null.
  }
  const parsedTimeline = sessionTimelineSchema.safeParse(timeline);
  if (parsedTimeline.success) {
    const open: LiveInterval[] = parsedTimeline.data.intervals.filter(
      (interval: LiveInterval): boolean => interval.to >= row.updated_at - WRITE_RETRY_MS,
    );
    for (const interval of open) since.set(interval.platform, interval.from);
  } else console.warn("answer_live_timeline_invalid");
  // The columns of the scheduled stream are all null without one, and none is null with one.
  const event: EventRow | null =
    row.event_id === null
      ? null
      : eventRow.parse({
          id: row.event_id,
          title: row.event_title,
          platform: row.event_platform,
          url: row.event_url,
          starts_at: row.event_starts_at,
        });
  return { id: row.id, title: row.title, event, since };
}

// The address of the scheduled stream on each platform: its own, and one for each source of the schedule import.
async function eventUrls(env: AppEnv, event: EventRow): Promise<Map<StreamPlatform, string>> {
  const { results } = await env.DB.prepare("SELECT platform,url FROM stream_event_sources WHERE event_id=?")
    .bind(event.id)
    .all();
  const urls = new Map<StreamPlatform, string>([[event.platform, event.url]]);
  for (const source of sourceRows.parse(results)) urls.set(source.platform, source.url);
  return urls;
}

/**
 * The start of the stream on each live platform of the session. A time when the server first saw a scheduled
 * stream is not its start: such a platform takes the scheduled start, when that start is not in the future.
 */
function sessionStarts(
  session: LiveSession | null,
  event: EventRow | null,
  urls: ReadonlyMap<StreamPlatform, string>,
  now: number,
): Map<StreamPlatform, number> {
  const since = new Map<StreamPlatform, number>(session?.since);
  if (!event || event.starts_at > now) return since;
  for (const platform of urls.keys())
    if (since.has(platform) && !PROVIDER_START.has(platform)) since.set(platform, event.starts_at);
  return since;
}

/**
 * The stream that is live on the page now, or null. A platform is live when the connected Twitch channel is live,
 * or when the live session of the page has it. Without them, the platform of the live scheduled stream is live from
 * its scheduled start. A platform of the session that gives no start of its broadcast also takes the scheduled start
 * of its stream. The title is that of the scheduled stream, which has translations, else of Twitch, else of
 * the session.
 */
export async function liveSource(env: AppEnv, streamerId: string, now: number): Promise<LiveSource | null> {
  const [twitch, youtube, scheduled, session] = await Promise.all([
    liveTwitch(env, streamerId),
    liveYoutubeUrl(env, streamerId),
    liveEvent(env, streamerId, now),
    liveSession(env, streamerId, now),
  ]);
  const event: EventRow | null = session?.event ?? scheduled;
  if (!twitch && !session && !event) return null;
  const urls: Map<StreamPlatform, string> = event ? await eventUrls(env, event) : new Map<StreamPlatform, string>();
  // The broadcast that is live is the address of the stream, also when the schedule has another one.
  if (youtube !== null) urls.set("youtube", youtube);
  const since: Map<StreamPlatform, number> = sessionStarts(session, event, urls, now);
  if (twitch) {
    // Twitch gives the exact start, and the VOD when it has one.
    since.set("twitch", twitch.startedAt);
    urls.set("twitch", twitch.url);
  }
  if (since.size === 0 && event) since.set(event.platform, Math.min(event.starts_at, now));
  const links: LiveLink[] = [];
  for (const [platform, startedAt] of since) {
    const url: string | undefined = urls.get(platform);
    if (url !== undefined) links.push({ platform, url, startedAt: Math.min(startedAt, now) });
  }
  return {
    title: event?.title ?? twitch?.title ?? session?.title ?? null,
    eventId: event?.id ?? null,
    sessionId: session?.id ?? null,
    links,
  };
}
