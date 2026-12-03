import { z } from "zod";
import { ANSWER_RANGE_SOURCES, STREAM_PLATFORMS } from "../../db/enums";
import type { AppEnv } from "../env";
import type { Locale } from "../i18n";
import type { AnswerRange, AnswerRangeLink, AnsweredStream, Comment, CommentAnswer, StreamPlatform } from "../types";
import { assertStreamerWritable } from "./access.server";
import { liveSource, type LiveLink } from "./answer-live.server";
import { consumeMutationQuota, parsed } from "./data.server";
import { HttpError } from "./http.server";
import { attachEventTitleTranslations } from "./page-translation.server";

// The "Answered" mark of a comment (#984): the time ranges in which the page owner replied to it on stream. Only
// the owner of the page of the comment starts, ends, changes or removes a range. "Start replying" starts a range
// and "End replying" completes it, each with the exact time code on each platform where the stream is live.

/** The largest time code: a stream is shorter than 48 hours. */
export const MAX_ANSWER_OFFSET_S = 172_800;

const timeCode = z.number().int().min(0).max(MAX_ANSWER_OFFSET_S);

export const answerActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start") }).strict(),
  z.object({ action: z.literal("end") }).strict(),
  z.object({ action: z.literal("unmark"), rangeId: z.uuid().optional() }).strict(),
  z
    .object({
      action: z.literal("offset"),
      rangeId: z.uuid().optional(),
      platform: z.enum(STREAM_PLATFORMS).optional(),
      offsetSeconds: timeCode,
      endOffsetSeconds: timeCode.optional(),
    })
    .strict()
    .refine((value) => value.endOffsetSeconds === undefined || value.endOffsetSeconds >= value.offsetSeconds, {
      message: "The end time code is before the start.",
    }),
]);
export type AnswerAction = z.infer<typeof answerActionSchema>;

/** The SQL column of `entry_comments c` that holds its ranges as a JSON array, oldest first, or null without one. */
export const ANSWER_COLUMN = `(SELECT CASE WHEN count(*)=0 THEN NULL ELSE json_group_array(json(x.item)) END FROM (
        SELECT json_object('id',r.id,'startedAt',r.started_at,'endedAt',r.ended_at,'source',r.source,
          'title',coalesce(ev.title,r.title),'eventId',r.event_id,
          'links',json((SELECT json_group_array(json_object('platform',l.platform,'url',l.url,
            'startedAt',l.stream_started_at,'offset',l.offset_s,'endOffset',l.end_offset_s))
            FROM answer_range_links l WHERE l.range_id=r.id))) AS item
        FROM answer_ranges r LEFT JOIN stream_events ev ON ev.id=r.event_id WHERE r.comment_id=c.id
        ORDER BY r.started_at,r.id) x) AS answer`;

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

function byLinkOrder(a: { platform: StreamPlatform }, b: { platform: StreamPlatform }): number {
  return LINK_ORDER.indexOf(a.platform) - LINK_ORDER.indexOf(b.platform);
}

// The scheduled stream of each shown range, so its title can take the stored translation of that stream.
const eventOf = new WeakMap<AnsweredStream, string>();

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

/** The time code of `at` in the stream that started at `startedAt`: never before the start, never past the limit. */
export function answerOffset(at: number, startedAt: number): number {
  return Math.min(MAX_ANSWER_OFFSET_S, Math.max(0, Math.floor((at - startedAt) / 1000)));
}

// The page of a comment that the viewer owns. Everyone else gets the 404 of a missing comment.
async function ownedComment(env: AppEnv, viewerId: string, id: string): Promise<{ streamer_id: string }> {
  const row = await env.DB.prepare(
    `SELECT e.streamer_id,s.owner_id FROM entry_comments c JOIN entries e ON e.id=c.entry_id
      JOIN streamers s ON s.id=e.streamer_id WHERE c.id=? AND c.removed_at IS NULL`,
  )
    .bind(id)
    .first<{ streamer_id: string; owner_id: string }>();
  if (row?.owner_id !== viewerId) throw new HttpError(404, "Comment not found.");
  return row;
}

async function readAnswer(env: AppEnv, id: string): Promise<CommentAnswer | null> {
  const row = await env.DB.prepare(`SELECT ${ANSWER_COLUMN} FROM entry_comments c WHERE c.id=?`)
    .bind(id)
    .first<{ answer: string | null }>();
  return row?.answer ? answerValue(row.answer) : null;
}

// A new start adds a range; the earlier ranges of the comment stay. Each platform where the stream is live gets a
// link with its own time code.
async function startReply(env: AppEnv, viewerId: string, id: string, streamerId: string, now: number): Promise<void> {
  const live = await liveSource(env, streamerId, now);
  const rangeId: string = crypto.randomUUID();
  // The guards in the statement keep a comment removed during the read without a range, and a comment with a reply
  // in progress without a second one. A link needs its range.
  const [range] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO answer_ranges (id,streamer_id,entry_id,comment_id,source,started_at,session_id,event_id,title,started_by)
        SELECT ?1,?2,c.entry_id,c.id,'manual',?4,?5,?6,?7,?8 FROM entry_comments c WHERE c.id=?3 AND c.removed_at IS NULL
          AND NOT EXISTS(SELECT 1 FROM answer_ranges WHERE comment_id=?3 AND ended_at IS NULL AND source='manual')`,
    ).bind(
      rangeId,
      streamerId,
      id,
      now,
      live?.sessionId ?? null,
      live?.eventId ?? null,
      live?.title?.slice(0, 100) || null,
      viewerId,
    ),
    ...(live?.links ?? []).map(
      (link: LiveLink): D1PreparedStatement =>
        env.DB.prepare(
          `INSERT INTO answer_range_links (range_id,platform,url,stream_started_at,offset_s)
            SELECT ?1,?2,?3,?4,?5 WHERE EXISTS(SELECT 1 FROM answer_ranges WHERE id=?1)`,
        ).bind(rangeId, link.platform, link.url, link.startedAt, answerOffset(now, link.startedAt)),
    ),
  ]);
  if (range.meta.changes === 0) throw new HttpError(409, "This comment has a reply in progress.");
}

// The end time code of a link is never before its start time code, which the owner may have moved later.
async function endReply(env: AppEnv, id: string, now: number): Promise<void> {
  const [, range] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE answer_range_links SET end_offset_s=min(?3,max(offset_s,CAST((?2-stream_started_at)/1000 AS INTEGER)))
        WHERE range_id IN (SELECT id FROM answer_ranges WHERE comment_id=?1 AND ended_at IS NULL)`,
    ).bind(id, now, MAX_ANSWER_OFFSET_S),
    env.DB.prepare(
      "UPDATE answer_ranges SET ended_at=max(?2,started_at), ended_by='manual' WHERE comment_id=?1 AND ended_at IS NULL",
    ).bind(id, now),
  ]);
  if (range.meta.changes === 0) throw new HttpError(409, "This comment has no reply in progress.");
}

const linkRows = z.array(
  z.object({ platform: z.enum(STREAM_PLATFORMS), offset_s: z.number(), end_offset_s: z.number().nullable() }),
);

/**
 * Moves the time codes of one range: the range of `rangeId`, else the newest range of the comment. With a
 * `platform`, only the link of that platform moves. Without one, the first link gets the new time codes and each
 * other link moves by the same number of seconds, because each platform has its own start of the stream. Without a
 * new end time code, the end moves with a start that passes it.
 */
async function moveTimeCodes(
  env: AppEnv,
  id: string,
  action: Extract<AnswerAction, { action: "offset" }>,
): Promise<void> {
  const range = await env.DB.prepare(
    `SELECT id,ended_at FROM answer_ranges WHERE comment_id=?1 AND (?2 IS NULL OR id=?2)
      ORDER BY started_at DESC, id DESC LIMIT 1`,
  )
    .bind(id, action.rangeId ?? null)
    .first<{ id: string; ended_at: number | null }>();
  if (!range && action.rangeId !== undefined) throw new HttpError(404, "Time range not found.");
  const { results } = range
    ? await env.DB.prepare("SELECT platform,offset_s,end_offset_s FROM answer_range_links WHERE range_id=?")
        .bind(range.id)
        .all()
    : { results: [] };
  const links = linkRows
    .parse(results)
    .sort(byLinkOrder)
    .filter((link): boolean => action.platform === undefined || link.platform === action.platform);
  const end: number | undefined = action.endOffsetSeconds;
  if (!range || links.length === 0 || (end !== undefined && range.ended_at === null))
    throw new HttpError(409, "This mark has no stream, or its reply has not ended.");
  const shift: number = action.offsetSeconds - links[0].offset_s;
  await env.DB.batch(
    links.map((link): D1PreparedStatement => {
      const start: number = Math.min(MAX_ANSWER_OFFSET_S, Math.max(0, link.offset_s + shift));
      const moved: number | null = link.end_offset_s === null ? null : Math.max(link.end_offset_s, start);
      return env.DB.prepare(
        "UPDATE answer_range_links SET offset_s=?3,end_offset_s=?4 WHERE range_id=?1 AND platform=?2",
      ).bind(
        range.id,
        link.platform,
        start,
        end === undefined ? moved : Math.min(MAX_ANSWER_OFFSET_S, start + end - action.offsetSeconds),
      );
    }),
  );
}

// Without a `rangeId`, each range of the comment goes.
async function removeRanges(env: AppEnv, id: string, rangeId: string | undefined): Promise<void> {
  const result = await env.DB.prepare("DELETE FROM answer_ranges WHERE comment_id=?1 AND (?2 IS NULL OR id=?2)")
    .bind(id, rangeId ?? null)
    .run();
  if (rangeId !== undefined && result.meta.changes === 0) throw new HttpError(404, "Time range not found.");
}

/**
 * Starts or ends a reply to a comment, or changes or removes its time ranges. The owner of its page only; a
 * removed comment has no mark. Returns the mark, or null when the comment has no range left.
 */
export async function answerComment(
  env: AppEnv,
  viewerId: string,
  id: string,
  input: unknown,
  now: number = Date.now(),
): Promise<CommentAnswer | null> {
  const action: AnswerAction = parsed(answerActionSchema, input);
  const comment = await ownedComment(env, viewerId, id);
  await assertStreamerWritable(env, comment.streamer_id, viewerId);
  await consumeMutationQuota(env, viewerId);
  if (action.action === "unmark") {
    await removeRanges(env, id, action.rangeId);
    return readAnswer(env, id);
  }
  if (action.action === "start") await startReply(env, viewerId, id, comment.streamer_id, now);
  else if (action.action === "end") await endReply(env, id, now);
  else await moveTimeCodes(env, id, action);
  const answer = await readAnswer(env, id);
  if (!answer) throw new HttpError(404, "Comment not found.");
  return answer;
}

/** Puts the stored translation for `locale` on the title of each range that names a scheduled stream. */
export async function attachAnswerTranslations(
  env: AppEnv,
  comments: readonly Comment[],
  locale: Locale,
  keep: readonly Locale[],
): Promise<void> {
  await translateAnswers(
    env,
    comments.map((comment: Comment) => comment.answer),
    locale,
    keep,
  );
}

/** The same for marks without their comments, such as the answer of a mark request. */
export async function translateAnswers(
  env: AppEnv,
  answers: readonly (CommentAnswer | null | undefined)[],
  locale: Locale,
  keep: readonly Locale[],
): Promise<void> {
  const streams = answers
    .flatMap((answer): AnswerRange[] => answer?.ranges ?? [])
    .map((range: AnswerRange): AnsweredStream | null => range.stream)
    .filter((stream): stream is AnsweredStream => stream !== null && eventOf.has(stream));
  if (streams.length === 0) return;
  await attachEventTitleTranslations(
    env,
    streams.map((stream: AnsweredStream) => ({
      eventId: eventOf.get(stream) ?? "",
      apply: (title: string | null): void => {
        stream.titleTranslation = title;
      },
    })),
    locale,
    keep,
  );
}
