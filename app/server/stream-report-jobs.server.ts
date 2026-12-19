import { z } from "zod";
import type { AppEnv } from "../env";
import { logError } from "./http.server";
import { STREAM_REPORT_RETENTION_MS, type SessionReport } from "../lib/stream-report";
import { BUCKET_MS, type SessionClosing, type SessionOpening } from "../lib/stream-session";
import { inTurn } from "./sequence";
import { sessionFacts, writeReport, type ReportWrite } from "./session-store.server";

/**
 * The hourly jobs of the stream reports (docs/stream-reports.md): the end of a live session that its recorder lost,
 * the reports of scheduled streams without a session (R8), and the retention of the reports.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A live session without a write for this long is lost: a live recorder writes at least each few minutes. */
export const LOST_AFTER_MS = 6 * HOUR_MS;
/** A scheduled stream gets its report this long after its end, so a write of its recorder can land first. */
export const SCHEDULE_REPORT_DELAY_MS = HOUR_MS;
/** The latest end of a scheduled stream that gets a report. The facts of a page stay for 3 days at least. */
export const SCHEDULE_REPORT_WINDOW_MS = 2 * DAY_MS;
/** The most sessions or scheduled streams of one run. The next run takes the rest. */
export const JOB_BATCH = 100;

const lostRows = z.array(
  z.object({ id: z.string(), streamer_id: z.string(), started_at: z.number().int(), updated_at: z.number().int() }),
);

const eventRows = z.array(
  z.object({
    id: z.string(),
    streamer_id: z.string(),
    title: z.string(),
    starts_at: z.number().int(),
    ends_at: z.number().int(),
  }),
);

/** The live sessions without a write since `?1`: stream_sessions_status_idx finds them. */
export const LOST_SQL =
  "SELECT id, streamer_id, started_at, updated_at FROM stream_sessions WHERE status = 'live' AND updated_at < ?1 ORDER BY updated_at LIMIT ?2";

const ends = "e.starts_at + e.duration_min * 60000";

/**
 * The scheduled streams that ended from `?1` to `?2` with activity and without a session. A stream is a day long at
 * most, so stream_events_starts_idx finds them from their start.
 */
export const SCHEDULE_SQL = `SELECT e.id, e.streamer_id, e.title, e.starts_at, ${ends} AS ends_at FROM stream_events e
        WHERE e.status IN ('scheduled', 'live', 'ended') AND e.starts_at >= ?1 - ${DAY_MS} AND e.starts_at < ?2
          AND ${ends} >= ?1 AND ${ends} <= ?2
          AND NOT EXISTS (SELECT 1 FROM stream_sessions s WHERE s.streamer_id = e.streamer_id
            AND s.started_at < ${ends} AND coalesce(s.ended_at, ?3) > e.starts_at)
          AND NOT EXISTS (SELECT 1 FROM stream_report_deletions d WHERE d.streamer_id = e.streamer_id
            AND d.started_at < ${ends} AND d.ended_at > e.starts_at)
          AND (EXISTS (SELECT 1 FROM entry_votes v JOIN entries n ON n.id = v.entry_id WHERE n.streamer_id = e.streamer_id
                AND n.kind IN ('choice', 'binary') AND v.voted_at >= e.starts_at AND v.voted_at < ${ends})
            OR EXISTS (SELECT 1 FROM stream_features f WHERE f.streamer_id = e.streamer_id
                AND f.featured_at >= e.starts_at AND f.featured_at < ${ends}))
        ORDER BY e.starts_at LIMIT ?4`;

/** A session of page `?1` in the time from `?2` to `?3`, or a report that the owner deleted in that time. */
const OVERLAP_SQL = `SELECT 1 AS hit FROM stream_sessions WHERE streamer_id = ?1 AND started_at < ?3 AND coalesce(ended_at, ?4) > ?2
  UNION ALL SELECT 1 FROM stream_report_deletions WHERE streamer_id = ?1 AND started_at < ?3 AND ended_at > ?2 LIMIT 1`;

/**
 * The deletions of reports that ended before `?1`. A scheduled stream that overlaps one ends at most a day after it,
 * so after SCHEDULE_REPORT_WINDOW_MS and a day, no stream in its time can get a report.
 */
export const DELETION_SQL = `DELETE FROM stream_report_deletions WHERE rowid IN (SELECT rowid FROM stream_report_deletions
  WHERE ended_at < ?1 LIMIT 5000)`;

/** The ended reports before `?1`: stream_sessions_status_idx finds them, as the last write is at or after the end. */
export const RETENTION_SQL = `DELETE FROM stream_sessions WHERE id IN (SELECT id FROM stream_sessions
  WHERE status = 'ended' AND updated_at < ?1 AND ended_at < ?1 LIMIT 5000)`;

/**
 * R9: ends each live session that has no write for LOST_AFTER_MS, with the reason `lost`. Its end is its last write.
 * The summary of its last checkpoint stays, with the end. The final write of a recorder that comes back later
 * changes nothing: a write changes only a live session.
 */
export async function closeLostSessions(db: D1Database, now: number): Promise<number> {
  const { results } = await db
    .prepare(LOST_SQL)
    .bind(now - LOST_AFTER_MS, JOB_BATCH)
    .all();
  const rows = lostRows.parse(results);
  if (rows.length === 0) return 0;
  // One batch ends all of them: one round trip, and a failure writes none of them.
  await db.batch(
    rows.flatMap((row): D1PreparedStatement[] => {
      const endedAt: number = Math.max(row.started_at, row.updated_at);
      return [
        db
          .prepare(
            `UPDATE stream_sessions SET status = 'ended', ended_at = ?2, ended_by = 'lost', updated_at = ?3,
              summary = json_set(summary, '$.endedAt', CAST(?2 AS INTEGER), '$.endedBy', 'lost')
              WHERE id = ?1 AND status = 'live' AND updated_at = ?4`,
          )
          .bind(row.id, endedAt, now, row.updated_at),
        ...sessionFacts(db, row.id, row.streamer_id, row.started_at, endedAt),
      ];
    }),
  );
  return rows.length;
}

/** An empty report of a scheduled stream: D1 adds the votes and the topics of its time when it is written. */
function scheduleReport(opening: SessionOpening, closing: SessionClosing): SessionReport {
  return {
    summary: {
      v: 1,
      startedAt: opening.startedAt,
      endedAt: closing.endedAt,
      startedBy: "schedule",
      endedBy: "schedule",
      title: opening.title,
      platforms: {},
      page: { pollVotes: 0, topicsFeatured: 0, authorsCredited: 0 },
      historySince: null,
    },
    timeline: {
      v: 1,
      bucketMs: BUCKET_MS,
      start: opening.startedAt,
      chat: {},
      support: {},
      votes: [],
      intervals: [],
      gaps: [],
      markers: [],
    },
  };
}

/**
 * R8 (`SCHEDULE_ONLY_REPORTS`): a scheduled stream that ended, with no session in its time, gets a report when the
 * page had activity in its time: a poll vote or a featured topic. The check for a session makes a run that comes
 * again write nothing.
 */
export async function scheduleOnlyReports(db: D1Database, now: number): Promise<number> {
  const latest: number = now - SCHEDULE_REPORT_DELAY_MS;
  const earliest: number = now - SCHEDULE_REPORT_WINDOW_MS;
  const { results } = await db.prepare(SCHEDULE_SQL).bind(earliest, latest, now, JOB_BATCH).all();
  const rows = eventRows.parse(results);
  let written = 0;
  // One stream after the other: a report of this run can cover the time of a later stream of the same page, so the
  // check of each stream runs after the write of the one before.
  const checked = inTurn(rows, async (row: (typeof rows)[number]) => ({
    row,
    overlap: await db
      .prepare(OVERLAP_SQL)
      .bind(row.streamer_id, row.starts_at, row.ends_at, now)
      .first<{ hit: number }>(),
  }));
  for await (const { row, overlap } of checked) {
    if (overlap !== null) continue;
    const opening: SessionOpening = {
      startedAt: row.starts_at,
      startedBy: "schedule",
      eventId: row.id,
      title: row.title,
    };
    const closing: SessionClosing = { ...opening, endedAt: row.ends_at, endedBy: "schedule", intervals: [] };
    const write: ReportWrite = {
      id: crypto.randomUUID(),
      opening,
      closing,
      report: scheduleReport(opening, closing),
      end: row.ends_at,
    };
    if (await writeReport(db, row.streamer_id, write, now)) written += 1;
    else console.warn("stream_session_report_invalid");
  }
  return written;
}

/** Deletes the reports that ended more than STREAM_REPORT_RETENTION_MS ago. Their polls and topics go with them. */
export async function deleteOldReports(db: D1Database, now: number): Promise<void> {
  const cutoff: number = now - STREAM_REPORT_RETENTION_MS;
  await db.batch([
    db.prepare(RETENTION_SQL).bind(cutoff),
    db.prepare(DELETION_SQL).bind(now - SCHEDULE_REPORT_WINDOW_MS - DAY_MS),
  ]);
}

/** The hourly run. Each job runs on its own: a failure of one does not stop the others. The run fails after them. */
export async function runStreamReportJobs(env: AppEnv, now: number): Promise<void> {
  const jobs: Record<string, (db: D1Database, now: number) => Promise<unknown>> = {
    lost: closeLostSessions,
    schedule: scheduleOnlyReports,
    retention: deleteOldReports,
  };
  const names: string[] = Object.keys(jobs);
  const results = await Promise.allSettled(names.map((name: string): Promise<unknown> => jobs[name](env.DB, now)));
  const failed: string[] = [];
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") continue;
    failed.push(names[index]);
    logError(`stream_report_${names[index]}_failed`, result.reason);
  }
  if (failed.length > 0) throw new Error(`Stream report jobs failed: ${failed.join(", ")}`);
}
