import { z } from "zod";
import { CHANNEL_PLATFORMS } from "../../db/enums";
import {
  MAX_BUCKETS,
  MAX_MARKERS,
  sessionReportSchema,
  type SessionReport,
  type SessionTimeline,
} from "../lib/stream-report";
import {
  BUCKET_MS,
  scheduleWindowSchema,
  type ScheduleWindow,
  type SessionClosing,
  type SessionOpening,
} from "../lib/stream-session";

/**
 * The D1 side of the stream session recorder (docs/stream-reports.md): the live stream of the schedule, and the
 * write of a report. The object makes the counts of chat, people, and support. This module adds the facts of the
 * page that D1 holds: the poll votes, the featured topics, and whether a connection reads support events.
 */

/** A report that the recorder wrote to its outbox. `end` is the end of the time range that counts. */
export interface ReportWrite {
  id: string;
  opening: SessionOpening;
  closing: SessionClosing | null;
  report: SessionReport;
  end: number;
}

/** The live stream of the schedule now (`effectiveStatus`), newest start first, or null. */
export async function scheduleWindow(db: D1Database, streamerId: string, now: number): Promise<ScheduleWindow | null> {
  const row = await db
    .prepare(
      `SELECT id, title, starts_at, duration_min FROM stream_events WHERE streamer_id=?1 AND hidden=0 AND status IN ('scheduled','live')
        AND (status='live' OR starts_at <= ?2) AND ?2 < starts_at + duration_min*60000 ORDER BY starts_at DESC, id LIMIT 1`,
    )
    .bind(streamerId, now)
    .first<{
      id: string;
      title: string;
      starts_at: number;
      duration_min: number;
    }>();
  if (!row) return null;
  const window = scheduleWindowSchema.safeParse({
    eventId: row.id,
    startsAt: row.starts_at,
    endsAt: row.starts_at + row.duration_min * 60_000,
    title: row.title,
  });
  return window.success ? window.data : null;
}

const bucketRows = z.array(
  z.object({
    bucket: z.number().int().nonnegative(),
    n: z.number().int().nonnegative(),
  }),
);
const topicRow = z.object({
  topics: z.number().int().nonnegative(),
  authors: z.number().int().nonnegative(),
});
const timeRows = z.array(z.object({ featured_at: z.number().int().nonnegative() }));
const platformRows = z.array(z.object({ platform: z.enum(CHANNEL_PLATFORMS) }));

/** The poll votes of the page in the range: their time is the latest vote of a person on a poll. */
const VOTES = `SELECT CAST((v.voted_at - ?2) / ${BUCKET_MS} AS INTEGER) AS bucket, count(*) AS n FROM entry_votes v
  JOIN entries e ON e.id = v.entry_id
  WHERE e.streamer_id = ?1 AND e.kind IN ('choice','binary') AND v.voted_at >= ?2 AND v.voted_at < ?3 GROUP BY bucket`;
const FEATURES =
  "FROM stream_features f JOIN entries e ON e.id = f.entry_id WHERE f.streamer_id = ?1 AND f.featured_at >= ?2 AND f.featured_at < ?3";

/** The report with the facts of the page in its range. */
async function withPage(db: D1Database, streamerId: string, write: ReportWrite): Promise<SessionReport> {
  const { report, end } = write;
  const start: number = report.summary.startedAt;
  const [votes, topics, markers, unread] = await db.batch([
    db.prepare(VOTES).bind(streamerId, start, end),
    db
      .prepare(`SELECT count(DISTINCT f.entry_id) AS topics, count(DISTINCT e.author_id) AS authors ${FEATURES}`)
      .bind(streamerId, start, end),
    db
      .prepare(`SELECT f.featured_at ${FEATURES} ORDER BY f.featured_at LIMIT ${MAX_MARKERS}`)
      .bind(streamerId, start, end),
    db
      .prepare("SELECT platform FROM channel_connections WHERE streamer_id = ? AND support_events = 0")
      .bind(streamerId),
  ]);
  const timeline: SessionTimeline = { ...report.timeline };
  // The buckets of the time range: a report from the schedule alone has no chat lists to take the length from.
  const length: number = Math.min(MAX_BUCKETS, Math.max(0, Math.ceil((end - start) / BUCKET_MS)));
  timeline.votes = Array.from({ length }, (): number => 0);
  let pollVotes = 0;
  for (const row of bucketRows.parse(votes.results)) {
    pollVotes += row.n;
    if (length > 0) timeline.votes[Math.min(row.bucket, length - 1)] += row.n;
  }
  timeline.markers = timeRows.parse(markers.results).map((row) => ({ at: row.featured_at, kind: "topic" as const }));
  const featured = topicRow.parse(topics.results[0] ?? { topics: 0, authors: 0 });
  const platforms = { ...report.summary.platforms };
  // A connection that does not read support events has no support counts: the report says why.
  for (const { platform } of platformRows.parse(unread.results)) {
    const counts = platforms[platform];
    if (counts) platforms[platform] = { ...counts, support: null };
  }
  const summary = {
    ...report.summary,
    platforms,
    page: {
      pollVotes,
      topicsFeatured: featured.topics,
      authorsCredited: featured.authors,
    },
  };
  return { summary, timeline };
}

// A report that its owner deleted is not written again: a later write of its recorder finds its time in
// stream_report_deletions. The WHERE also keeps SQLite from reading ON CONFLICT as a join constraint.
const UPSERT = `INSERT INTO stream_sessions
    (id, streamer_id, status, started_at, ended_at, started_by, ended_by, event_id, title, summary, timeline, created_at, updated_at)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, (SELECT id FROM stream_events WHERE id = ?8 AND streamer_id = ?2), ?9, ?10, ?11, ?12, ?12
  WHERE NOT EXISTS (SELECT 1 FROM stream_report_deletions WHERE streamer_id = ?2 AND started_at = ?4)
  ON CONFLICT (id) DO UPDATE SET status = excluded.status, ended_at = excluded.ended_at, ended_by = excluded.ended_by,
    event_id = coalesce(excluded.event_id, stream_sessions.event_id), title = excluded.title, summary = excluded.summary,
    timeline = excluded.timeline, updated_at = excluded.updated_at
  WHERE stream_sessions.status = 'live' AND stream_sessions.streamer_id = excluded.streamer_id`;

/**
 * Writes a report: the row of the session, and at the end the votes of each poll and the features of each topic.
 * Each write can run again with the same result. False: the report is not valid, and nothing is written.
 */
export async function writeReport(
  db: D1Database,
  streamerId: string,
  write: ReportWrite,
  now: number,
): Promise<boolean> {
  const parsed = sessionReportSchema.safeParse(await withPage(db, streamerId, write));
  if (!parsed.success) return false;
  const { summary, timeline } = parsed.data;
  const { id, opening, closing: ended, end } = write;
  const statements: D1PreparedStatement[] = [
    db
      .prepare(UPSERT)
      .bind(
        id,
        streamerId,
        ended ? "ended" : "live",
        opening.startedAt,
        ended?.endedAt ?? null,
        opening.startedBy,
        ended?.endedBy ?? null,
        opening.eventId,
        opening.title,
        JSON.stringify(summary),
        JSON.stringify(timeline),
        now,
      ),
  ];
  if (ended) statements.push(...sessionFacts(db, id, streamerId, opening.startedAt, end));
  await db.batch(statements);
  return true;
}

/**
 * The votes of each poll and the features of each topic of an ended session, from the facts of the page in its time
 * range. Each statement can run again with the same result. They write only when the session ended at `end`: a late
 * write of a recorder after the hourly job ended its session as lost changes nothing.
 */
const ENDED_AT_END =
  "SELECT 1 FROM stream_sessions s WHERE s.id = ?1 AND s.streamer_id = ?2 AND s.status = 'ended' AND s.ended_at = ?4";

export function sessionFacts(
  db: D1Database,
  id: string,
  streamerId: string,
  start: number,
  end: number,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `INSERT OR REPLACE INTO stream_session_polls (session_id, entry_id, votes)
          SELECT ?1, v.entry_id, count(*) FROM entry_votes v JOIN entries e ON e.id = v.entry_id
          WHERE e.streamer_id = ?2 AND e.kind IN ('choice','binary') AND v.voted_at >= ?3 AND v.voted_at < ?4
            AND EXISTS (${ENDED_AT_END})
          GROUP BY v.entry_id`,
      )
      .bind(id, streamerId, start, end),
    db
      .prepare(
        `INSERT OR REPLACE INTO stream_session_topics (session_id, entry_id, first_featured_at, times)
          SELECT ?1, entry_id, min(featured_at), count(*) FROM stream_features
          WHERE streamer_id = ?2 AND featured_at >= ?3 AND featured_at < ?4 AND EXISTS (${ENDED_AT_END})
          GROUP BY entry_id`,
      )
      .bind(id, streamerId, start, end),
  ];
}
