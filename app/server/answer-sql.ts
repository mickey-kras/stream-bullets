import { z } from "zod";
import { ANSWER_RANGE_SOURCES, STREAM_PLATFORMS } from "../../db/enums";
import type {
  AnswerRange,
  AnswerRangeLink,
  AnsweredStream,
  CommentAnswer,
  StreamPlatform,
  TopicOnStream,
} from "../types";

// The SQL columns of the time ranges of the replies on stream, and their values. This module reads no data, so each
// query of the comments and of the entries can use it.

/** The ranges that `where` selects from `answer_ranges r`, as a JSON array, oldest first, or null without one. */
export function rangesColumn(where: string): string {
  return `(SELECT CASE WHEN count(*)=0 THEN NULL ELSE json_group_array(json(x.item)) END FROM (
        SELECT json_object('id',r.id,'startedAt',r.started_at,'endedAt',r.ended_at,'source',r.source,
          'title',coalesce(ev.title,r.title),'eventId',r.event_id,
          'links',json((SELECT json_group_array(json_object('platform',l.platform,'url',l.url,
            'startedAt',l.stream_started_at,'offset',l.offset_s,'endOffset',l.end_offset_s))
            FROM answer_range_links l WHERE l.range_id=r.id))) AS item
        FROM answer_ranges r LEFT JOIN stream_events ev ON ev.id=r.event_id WHERE ${where}
        ORDER BY r.started_at,r.id) x)`;
}

/** The SQL column of `entry_comments c` that holds its ranges. */
export const ANSWER_COLUMN = `${rangesColumn("r.comment_id=c.id")} AS answer`;

const storedRanges = z.array(
  z.object({
    id: z.string(),
    startedAt: z.number(),
    endedAt: z.number().nullable(),
    source: z.enum(ANSWER_RANGE_SOURCES),
    title: z.string().nullable(),
    eventId: z.string().nullable(),
    links: z.array(
      z.object({
        platform: z.enum(STREAM_PLATFORMS),
        url: z.string(),
        startedAt: z.number(),
        offset: z.number(),
        endOffset: z.number().nullable(),
      }),
    ),
  }),
);

/** The order of the links of a range: YouTube, Twitch, Kick, then each other platform. */
const LINK_ORDER: readonly StreamPlatform[] = ["youtube", "twitch", "kick", "tiktok", "other"];

export function byLinkOrder(a: { platform: StreamPlatform }, b: { platform: StreamPlatform }): number {
  return LINK_ORDER.indexOf(a.platform) - LINK_ORDER.indexOf(b.platform);
}

// The scheduled stream of each shown range, so its title can take the stored translation of that stream.
export const eventOf = new WeakMap<AnsweredStream, string>();

function twitchTime(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${hours}h${minutes}m${seconds % 60}s`;
}

/**
 * The address of the stream at `offset` seconds. Only addresses that accept a time code get one: a YouTube
 * video (`t=<seconds>s`) and a Twitch VOD (`t=1h2m3s`). Any other address, also a Twitch channel, stays as it is.
 */
export function answerLink(url: string, offset: number): string {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return url;
  }
  if (parsedUrl.protocol !== "https:") return url;
  const host = parsedUrl.hostname.replace(/^(www|m)\./, "");
  const youtubeVideo =
    (host === "youtube.com" && (parsedUrl.pathname === "/watch" || /^\/live\/[\w-]+$/.test(parsedUrl.pathname))) ||
    (host === "youtu.be" && /^\/[\w-]+$/.test(parsedUrl.pathname));
  if (youtubeVideo) parsedUrl.searchParams.set("t", `${offset}s`);
  else if (host === "twitch.tv" && /^\/videos\/\d+$/.test(parsedUrl.pathname))
    parsedUrl.searchParams.set("t", twitchTime(offset));
  else return url;
  return parsedUrl.toString();
}

/** The mark of a comment from its `ANSWER_COLUMN` JSON. */
export function answerValue(json: string): CommentAnswer {
  const ranges: AnswerRange[] = storedRanges.parse(JSON.parse(json)).map((row): AnswerRange => {
    const stored = row.links.sort(byLinkOrder);
    const links: AnswerRangeLink[] = stored.map(
      (link): AnswerRangeLink => ({
        platform: link.platform,
        url: answerLink(link.url, link.offset),
        offsetSeconds: link.offset,
        endOffsetSeconds: link.endOffset,
      }),
    );
    const range: AnswerRange = {
      id: row.id,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      source: row.source,
      stream: null,
      links,
    };
    if (stored.length === 0 && row.title === null) return range;
    range.stream = {
      title: row.title ?? "",
      startedAt: stored.length > 0 ? Math.min(...stored.map((link): number => link.startedAt)) : row.startedAt,
    };
    if (row.eventId) eventOf.set(range.stream, row.eventId);
    return range;
  });
  return { replying: ranges.some((range: AnswerRange): boolean => range.endedAt === null), ranges };
}

/**
 * The SQL column of `entries e` for a topic that was on stream: the ranges of its card, and its top-level comments
 * that are not removed, how many of them have a range (`answered`) and how many there are (`total`). Null for an
 * entry without a range.
 */
export const ON_STREAM_COLUMN = `(SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM answer_ranges r WHERE r.entry_id=e.id)
      THEN NULL ELSE json_object(
        'ranges', json(coalesce(${rangesColumn("r.entry_id=e.id AND r.comment_id IS NULL")},'[]')),
        'answered', (SELECT count(*) FROM entry_comments c WHERE c.entry_id=e.id AND c.parent_id IS NULL
          AND c.removed_at IS NULL AND EXISTS(SELECT 1 FROM answer_ranges r WHERE r.comment_id=c.id)),
        'total', (SELECT count(*) FROM entry_comments c WHERE c.entry_id=e.id AND c.parent_id IS NULL
          AND c.removed_at IS NULL)) END) AS on_stream`;

const storedOnStream = z.object({
  ranges: z.unknown(),
  answered: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});

/** The time of a topic on stream from its `ON_STREAM_COLUMN` JSON. */
export function onStreamValue(json: string): TopicOnStream {
  const stored = storedOnStream.parse(JSON.parse(json));
  const { replying, ranges } = answerValue(JSON.stringify(stored.ranges));
  return { live: replying, ranges, answered: stored.answered, total: stored.total };
}
