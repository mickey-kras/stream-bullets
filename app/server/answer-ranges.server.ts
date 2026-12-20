import { z } from "zod";
import type { ANSWER_RANGE_ENDS } from "../../db/enums";
import type { AppEnv } from "../env";
import { onAnyOutput, type OverlayLayers, type TopicItem } from "../lib/overlay-layers";
import { liveSource, type LiveLink, type LiveSource } from "./answer-live.server";
import { answerOffset, MAX_ANSWER_OFFSET_S } from "./comment-answers.server";
import { mapLimit } from "./concurrency";
import { logError } from "./http.server";
import { notifyOverlay } from "./live.server";
import { getOverlayState, refreshPageOverlay, updateOverlay } from "./overlay.server";

// The automatic time ranges of the replies on stream. A range runs only while the stream is live and the topic
// card of the overlay shows its topic, or its comment. The topic has a range for all the time that its card is on
// stream, the comments included. Each comment has its own range. One function compares the stored ranges with the
// overlay state and the live state, and ends or starts ranges. Each caller runs it after its own change: a change
// of the overlay, the start and the end of a stream session, a removed comment, and the hourly job.

/**
 * Why the ranges are compared: a change of the overlay or of the comments, a stream session that started or ended,
 * or the hourly job that ends the ranges of a stream that nothing ended.
 */
export type SyncCause = "change" | "stream" | "lost";

type RangeEnd = (typeof ANSWER_RANGE_ENDS)[number];

/** A range that must be in progress: of the topic (`commentId` null), or of one comment of it. */
interface Wanted {
  entryId: string;
  commentId: string | null;
}

const openRows = z.array(
  z.object({
    id: z.string(),
    entry_id: z.string(),
    comment_id: z.string().nullable(),
    started_at: z.number(),
    session_id: z.string().nullable(),
    event_id: z.string().nullable(),
    // The end of the stream session of the range, and the scheduled end of its stream of the schedule.
    session_end: z.number().nullable(),
    event_end: z.number().nullable(),
    // The links of the range, as JSON: platform and address.
    links: z.string(),
  }),
);
type OpenRow = z.infer<typeof openRows>[number];

const OPEN_SQL = `SELECT r.id,r.entry_id,r.comment_id,r.started_at,r.session_id,r.event_id,s.ended_at AS session_end,
    e.starts_at+e.duration_min*60000 AS event_end,
    (SELECT json_group_array(json_object('platform',l.platform,'url',l.url)) FROM answer_range_links l
      WHERE l.range_id=r.id) AS links
  FROM answer_ranges r LEFT JOIN stream_sessions s ON s.id=r.session_id LEFT JOIN stream_events e ON e.id=r.event_id
  WHERE r.streamer_id=? AND r.source='auto' AND r.ended_at IS NULL`;

/**
 * The ranges that the overlay asks for. The topic card on stream gives the range of its topic. A comment on the
 * card gives a second range, of that comment. After "Stop replying" the comment has no range and the topic keeps
 * its range; a topic without a comment on the card then has none.
 */
export function wantedRanges(layers: OverlayLayers): Wanted[] {
  const item: TopicItem = layers.items.topic;
  if (item.ref === null || !onAnyOutput(layers, "topic")) return [];
  const topic: Wanted = { entryId: item.ref, commentId: null };
  if (item.comment === null) return item.replying ? [topic] : [];
  return item.replying ? [topic, { entryId: item.ref, commentId: item.comment }] : [topic];
}

function same(row: OpenRow, range: Wanted): boolean {
  return row.entry_id === range.entryId && row.comment_id === range.commentId;
}

// False when the range is of another broadcast than the live one: another stream session, or another stream of the
// schedule. A range that started before the server knew the session or the scheduled stream stays with the stream.
function sameStream(row: OpenRow, live: LiveSource): boolean {
  if (row.session_id !== null && live.sessionId !== null) return row.session_id === live.sessionId;
  return row.event_id === null || live.eventId === null || row.event_id === live.eventId;
}

/**
 * What ended a range that the overlay does not ask for. Without a live stream, the stream ended it. `lost` is for
 * the hourly job and a range whose stream session has no end: the server lost that session.
 */
function endReason(row: OpenRow, layers: OverlayLayers, live: boolean, cause: SyncCause): RangeEnd {
  if (!live) return cause === "lost" && row.session_id !== null && row.session_end === null ? "lost" : "stream";
  const item: TopicItem = layers.items.topic;
  if (!onAnyOutput(layers, "topic")) return "off";
  if (item.ref !== row.entry_id) return "topic";
  // The card still shows the topic, or this comment: the owner selected "Stop replying".
  return row.comment_id === null || row.comment_id === item.comment ? "manual" : "next";
}

// The end of a range is never before its start. Without a live stream, the range takes the end of its stream
// session, else the scheduled end of its stream: the server can learn of the end later. The end time code of a
// link is never before its start time code.
function endStatements(env: AppEnv, row: OpenRow, at: number, live: boolean, reason: RangeEnd): D1PreparedStatement[] {
  const end: number = Math.max(row.started_at, live ? at : Math.min(at, row.session_end ?? row.event_end ?? at));
  return [
    env.DB.prepare(
      `UPDATE answer_range_links SET end_offset_s=min(?3,max(offset_s,CAST((?2-stream_started_at)/1000 AS INTEGER)))
        WHERE range_id=?1 AND EXISTS(SELECT 1 FROM answer_ranges WHERE id=?1 AND ended_at IS NULL)`,
    ).bind(row.id, end, MAX_ANSWER_OFFSET_S),
    env.DB.prepare("UPDATE answer_ranges SET ended_at=?2, ended_by=?3 WHERE id=?1 AND ended_at IS NULL").bind(
      row.id,
      end,
      reason,
    ),
  ];
}

// The guards in the statement keep a range away from a topic of another page, from a comment that is removed, a
// reply, or of another topic, and from a page that has such a range in progress: a second run at the same time
// adds nothing. Each platform where the stream is live gets a link with its own time code.
function startStatements(
  env: AppEnv,
  streamerId: string,
  range: Wanted,
  at: number,
  live: LiveSource,
): D1PreparedStatement[] {
  const id: string = crypto.randomUUID();
  return [
    env.DB.prepare(
      `INSERT INTO answer_ranges (id,streamer_id,entry_id,comment_id,source,started_at,session_id,event_id,title)
        SELECT ?1,?2,e.id,?4,'auto',?5,?6,?7,?8 FROM entries e WHERE e.id=?3 AND e.streamer_id=?2 AND e.kind='topic'
          AND (?4 IS NULL OR EXISTS(SELECT 1 FROM entry_comments c WHERE c.id=?4 AND c.entry_id=e.id
            AND c.parent_id IS NULL AND c.removed_at IS NULL))
          AND NOT EXISTS(SELECT 1 FROM answer_ranges r WHERE r.streamer_id=?2 AND r.source='auto'
            AND r.ended_at IS NULL AND (r.comment_id IS NULL)=(?4 IS NULL))`,
    ).bind(
      id,
      streamerId,
      range.entryId,
      range.commentId,
      at,
      live.sessionId,
      live.eventId,
      live.title?.slice(0, 100) || null,
    ),
    ...live.links.map(
      (link: LiveLink): D1PreparedStatement =>
        env.DB.prepare(
          `INSERT INTO answer_range_links (range_id,platform,url,stream_started_at,offset_s)
            SELECT ?1,?2,?3,?4,?5 WHERE EXISTS(SELECT 1 FROM answer_ranges WHERE id=?1)`,
        ).bind(id, link.platform, link.url, link.startedAt, answerOffset(at, link.startedAt)),
    ),
  ];
}

const storedLinks = z.array(z.object({ platform: z.string(), url: z.string() }));
const TWITCH_VOD = /^https:\/\/www\.twitch\.tv\/videos\/\d+$/;

// Each link of a live platform that a range of the live broadcast does not have yet: a platform that went live
// after the start of the range, or whose address the server learned later. The time code of the start is the start
// of the range on that platform, and 0 for a platform that went live after it. A Twitch link to the channel moves
// to the VOD once Twitch has one: a range that started before the stream links to the schedule's channel address.
function linkStatements(env: AppEnv, row: OpenRow, live: LiveSource): D1PreparedStatement[] {
  const known = storedLinks.parse(JSON.parse(row.links));
  return live.links.flatMap((link: LiveLink): D1PreparedStatement[] => {
    const stored = known.find((item: { platform: string }): boolean => item.platform === link.platform);
    const offset: number = answerOffset(row.started_at, link.startedAt);
    if (!stored)
      return [
        env.DB.prepare(
          `INSERT OR IGNORE INTO answer_range_links (range_id,platform,url,stream_started_at,offset_s)
            SELECT ?1,?2,?3,?4,?5 WHERE EXISTS(SELECT 1 FROM answer_ranges WHERE id=?1 AND ended_at IS NULL)`,
        ).bind(row.id, link.platform, link.url, link.startedAt, offset),
      ];
    if (link.platform !== "twitch" || TWITCH_VOD.test(stored.url) || !TWITCH_VOD.test(link.url)) return [];
    return [
      env.DB.prepare(
        `UPDATE answer_range_links SET url=?3,stream_started_at=?4,offset_s=?5 WHERE range_id=?1 AND platform='twitch'
          AND url=?2 AND EXISTS(SELECT 1 FROM answer_ranges WHERE id=?1 AND ended_at IS NULL)`,
      ).bind(row.id, stored.url, link.url, link.startedAt, offset),
    ];
  });
}

/**
 * Brings the automatic ranges of a page to the state of its overlay and its stream at the time `at`. It ends each
 * range in progress that the overlay does not ask for, or all of them without a live stream, and starts each range
 * that is not in progress. A range in progress gets a link for each live platform that it has no link of, and the
 * Twitch VOD for a link to the channel. A second run with the same state changes nothing. True when a range started,
 * ended or got a link.
 */
export async function syncAnswerRanges(
  env: AppEnv,
  streamerId: string,
  at: number,
  cause: SyncCause,
): Promise<boolean> {
  const { layers } = await getOverlayState(env, streamerId);
  const { results } = await env.DB.prepare(OPEN_SQL).bind(streamerId).all();
  const open: OpenRow[] = openRows.parse(results);
  const wanted: Wanted[] = wantedRanges(layers);
  if (wanted.length === 0 && open.length === 0) return false;
  const settled: boolean =
    wanted.length === open.length &&
    wanted.every((range: Wanted): boolean => open.some((row: OpenRow): boolean => same(row, range)));
  // A change that keeps the ranges does not read the live state: the stream session and the hourly job end them.
  if (settled && cause === "change") return false;
  const live: LiveSource | null = await liveSource(env, streamerId, at);
  const kept: Wanted[] = live ? wanted : [];
  // A range of an earlier broadcast ends with that broadcast, and the live one gets a new range: the links and the
  // time codes of a range are of one broadcast.
  const current: OpenRow[] = live ? open.filter((row: OpenRow): boolean => sameStream(row, live)) : [];
  const ends: D1PreparedStatement[] = open
    .filter((row: OpenRow): boolean => !kept.some((range: Wanted): boolean => same(row, range)))
    .flatMap((row: OpenRow): D1PreparedStatement[] =>
      endStatements(env, row, at, live !== null, endReason(row, layers, live !== null, cause)),
    )
    .concat(
      open
        .filter(
          (row: OpenRow): boolean => !current.includes(row) && kept.some((range: Wanted): boolean => same(row, range)),
        )
        .flatMap((row: OpenRow): D1PreparedStatement[] => endStatements(env, row, at, false, "stream")),
    );
  const starts: D1PreparedStatement[] = live
    ? kept
        .filter((range: Wanted): boolean => !current.some((row: OpenRow): boolean => same(row, range)))
        .flatMap((range: Wanted): D1PreparedStatement[] => startStatements(env, streamerId, range, at, live))
    : [];
  // Each range of the live broadcast gets its links first, also one that ends now: its end then sets theirs too.
  const links: D1PreparedStatement[] = live
    ? current.flatMap((row: OpenRow): D1PreparedStatement[] => linkStatements(env, row, live))
    : [];
  const statements: D1PreparedStatement[] = [...links, ...ends, ...starts];
  if (statements.length === 0) return false;
  await env.DB.batch(statements);
  return true;
}

/**
 * `syncAnswerRanges` after a change that is already saved. A failure does not undo that change: the log has its
 * class, and the next run brings the ranges to the state. After a session started or ended, the pages of the owner
 * load the new state of the reply.
 */
export async function followAnswerRanges(env: AppEnv, streamerId: string, at: number, cause: SyncCause): Promise<void> {
  try {
    const changed: boolean = await syncAnswerRanges(env, streamerId, at, cause);
    if (changed && cause === "stream") await refreshPageOverlay(env, streamerId, ["topic"]);
  } catch (error: unknown) {
    logError("answer_ranges_sync_failed", error);
  }
}

/**
 * The owner ended or removed a reply to `commentId` on the page while the topic card shows that comment. The
 * card then has the state of "Stop replying", so the next run does not start the range again.
 */
export async function stopShownReply(env: AppEnv, ownerId: string, commentId: string): Promise<void> {
  const page = await env.DB.prepare(
    "SELECT e.streamer_id FROM entry_comments c JOIN entries e ON e.id=c.entry_id WHERE c.id=?",
  )
    .bind(commentId)
    .first<{ streamer_id: string }>();
  if (!page) return;
  const streamerId: string = page.streamer_id;
  const item: TopicItem = (await getOverlayState(env, streamerId)).layers.items.topic;
  if (item.comment !== commentId || !item.replying) return;
  const { changed } = await updateOverlay(env, ownerId, streamerId, {
    action: "layers",
    items: { topic: { replying: false } },
  });
  await followAnswerRanges(env, streamerId, Date.now(), "change");
  if (changed) notifyOverlay(env, streamerId);
}

/** True when the comment has a range in progress, automatic or manual. */
export async function replyInProgress(env: AppEnv, commentId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT 1 FROM answer_ranges WHERE comment_id=? AND ended_at IS NULL LIMIT 1")
    .bind(commentId)
    .first();
  return row !== null;
}

/** The pages with an automatic range in progress, for one run of the hourly job. */
const LOST_BATCH = 200;
// Pages whose lost ranges the job closes at once.
const LOST_CONCURRENCY = 4;

/**
 * The hourly job: ends the ranges of each page whose stream is not live. The end of a stream session ends its
 * ranges at once. This job ends the ranges that no session ended: a stream of the schedule alone, and a session
 * that the server lost.
 */
export async function closeLostRanges(env: AppEnv, now: number): Promise<void> {
  const { results } = await env.DB.prepare(
    // Oldest range first: a range that nothing ended is older than the ranges of the streams that are live now,
    // so the pages with live streams do not keep it out of the batch.
    `SELECT streamer_id FROM answer_ranges WHERE source='auto' AND ended_at IS NULL
      GROUP BY streamer_id ORDER BY min(started_at), streamer_id LIMIT ?`,
  )
    .bind(LOST_BATCH)
    .all();
  const pages = z.array(z.object({ streamer_id: z.string() })).parse(results);
  // The pages are independent; within a page the overlay refresh still follows its sync.
  const closed = await mapLimit(pages, LOST_CONCURRENCY, async (page: { streamer_id: string }): Promise<boolean> => {
    try {
      if (await syncAnswerRanges(env, page.streamer_id, now, "lost"))
        await refreshPageOverlay(env, page.streamer_id, ["topic"]);
      return true;
    } catch (error: unknown) {
      logError("answer_ranges_lost_failed", error);
      return false;
    }
  });
  const failed = closed.filter((ok: boolean): boolean => !ok).length;
  if (failed > 0) throw new Error(`Answer ranges of ${failed} pages did not close.`);
}
