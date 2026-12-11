import { z } from "zod";
import { CHANNEL_PLATFORMS } from "../../db/enums";
import type { AppEnv } from "../env";
import type { ActivityPlatform } from "../lib/activity";
import { directTipTotals, ledgerSumsSchema, type DirectTipTotals, type LedgerSums } from "../lib/direct-tips";
import { sessionReportSchema, type SessionReport } from "../lib/stream-report";
import { SESSION_ENDS, SESSION_STARTS, SESSION_STATUSES } from "../lib/stream-session";
import type { ReportDetail, ReportListItem } from "../lib/stream-report-view";
import { reportViolations, reportViolationsStatement } from "./chat-ai-check.server";
import { HttpError } from "./http.server";
import { callIngest } from "./ingest-call.server";

/**
 * The stream reports of a page for its owner (docs/stream-reports.md): the list, one report with its polls and
 * topics, the deletion of one report, the data export, and the deletion of the key of one viewer. A report has
 * counts only: no names, no platform user IDs, and no person keys. The one exception is the part "Violations this
 * stream": it reads the violation records of the AI check, with their display names (docs/chat-bot.md#ai-check).
 */

/** The most reports of one page in one list. */
export const REPORT_PAGE_SIZE = 50;

const rowSchema = z.object({
  id: z.string(),
  status: z.enum(SESSION_STATUSES),
  started_at: z.number().int(),
  ended_at: z.number().int().nullable(),
  started_by: z.enum(SESSION_STARTS),
  ended_by: z.enum(SESSION_ENDS).nullable(),
  event_id: z.string().nullable(),
  title: z.string().nullable(),
});
type ReportRow = z.infer<typeof rowSchema>;

const COLUMNS = "id, status, started_at, ended_at, started_by, ended_by, event_id, title";

function listItem(row: ReportRow): ReportListItem {
  return {
    id: row.id,
    status: row.status,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    startedBy: row.started_by,
    endedBy: row.ended_by,
    eventId: row.event_id,
    title: row.title,
  };
}

/** The reports of a page, the newest first. `before` continues a list at the start of its last report. */
export async function listStreamReports(
  env: AppEnv,
  streamerId: string,
  before: number | null,
): Promise<{ reports: ReportListItem[]; next: number | null }> {
  const { results } = await env.DB.prepare(
    `SELECT ${COLUMNS} FROM stream_sessions WHERE streamer_id = ?1 AND started_at < ?2 ORDER BY started_at DESC LIMIT ?3`,
  )
    .bind(streamerId, before ?? Number.MAX_SAFE_INTEGER, REPORT_PAGE_SIZE + 1)
    .all();
  const rows: ReportRow[] = z.array(rowSchema).parse(results);
  const page: ReportRow[] = rows.slice(0, REPORT_PAGE_SIZE);
  const next: number | null = rows.length > REPORT_PAGE_SIZE ? (page.at(-1)?.started_at ?? null) : null;
  return { reports: page.map(listItem), next };
}

const pollRows = z.array(z.object({ entry_id: z.string(), title: z.string(), votes: z.number().int() }));
const topicRows = z.array(
  z.object({ entry_id: z.string(), title: z.string(), first_featured_at: z.number().int(), times: z.number().int() }),
);

/** A stored report, or null for one that is not valid JSON of the report schemas. */
function parsedReport(summary: string, timeline: string): SessionReport | null {
  let value: unknown;
  try {
    value = { summary: JSON.parse(summary) as unknown, timeline: JSON.parse(timeline) as unknown };
  } catch {
    return null;
  }
  const parsed = sessionReportSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Parses a stored report. A report that is not valid is an error of the server: the log has no content of it. */
function storedReport(summary: string, timeline: string): SessionReport {
  const report: SessionReport | null = parsedReport(summary, timeline);
  if (report !== null) return report;
  console.error("stream_report_stored_invalid");
  throw new HttpError(500, "This report cannot be read.");
}

/**
 * The sums of the direct tips of one report from the tip ledger (docs/stream-reports.md#direct-tips), for each kind
 * and currency. The tips are the tips of the page in the time of the report: from its start to before its end, or to
 * `?3` (now) while it is live. A tip at the end is of the next report, as a vote is. The refunds are the refunds of
 * those tips, whatever their own time. The query reads no name and no message. `?1` is the report, `?2` the page.
 */
export const DIRECT_TIPS_SQL = `WITH tips AS (
    SELECT l.service, l.external_id, l.currency, l.amount, l.fee FROM stream_sessions s
      JOIN tip_ledger l ON l.streamer_id = s.streamer_id AND l.kind = 'tip'
        AND l.occurred_at >= s.started_at AND l.occurred_at < coalesce(s.ended_at, ?3 + 1)
     WHERE s.id = ?1 AND s.streamer_id = ?2
  )
  SELECT 'tip' AS kind, currency, count(*) AS entries, sum(amount) AS amount, count(fee) AS withFee,
      coalesce(sum(fee), 0) AS fees
    FROM tips GROUP BY currency
  UNION ALL
  SELECT 'refund' AS kind, r.currency, count(*) AS entries, sum(r.amount) AS amount, 0 AS withFee, 0 AS fees
    FROM tips t JOIN tip_ledger r ON r.streamer_id = ?2 AND r.service = t.service AND r.external_id = t.external_id
      AND r.kind = 'refund'
   GROUP BY r.currency`;

/**
 * The direct tips of a report: one total for each currency. Null: the page has no tip service and no tip in the time
 * of the report, so the report has no part for direct tips.
 */
function directTipsOf(sums: readonly LedgerSums[], connected: boolean): DirectTipTotals[] | null {
  const totals: DirectTipTotals[] = directTipTotals(sums);
  return connected || totals.length > 0 ? totals : null;
}

/**
 * One report of the page, or a 404 for a report of another page. `now` ends the time of the direct tips of a live
 * report.
 */
export async function readStreamReport(
  env: AppEnv,
  streamerId: string,
  id: string,
  now: number,
): Promise<ReportDetail> {
  const [row, polls, topics, tips, connection] = await env.DB.batch([
    env.DB.prepare(`SELECT ${COLUMNS}, summary, timeline FROM stream_sessions WHERE id = ?1 AND streamer_id = ?2`).bind(
      id,
      streamerId,
    ),
    env.DB.prepare(
      `SELECT p.entry_id, e.title, p.votes FROM stream_session_polls p JOIN entries e ON e.id = p.entry_id
        WHERE p.session_id = ? ORDER BY p.votes DESC, e.title`,
    ).bind(id),
    env.DB.prepare(
      `SELECT t.entry_id, e.title, t.first_featured_at, t.times FROM stream_session_topics t JOIN entries e ON e.id = t.entry_id
        WHERE t.session_id = ? ORDER BY t.first_featured_at`,
    ).bind(id),
    env.DB.prepare(DIRECT_TIPS_SQL).bind(id, streamerId, now),
    env.DB.prepare("SELECT EXISTS (SELECT 1 FROM tip_connections WHERE streamer_id = ?1) AS connected").bind(
      streamerId,
    ),
  ]);
  const found = z
    .array(rowSchema.extend({ summary: z.string(), timeline: z.string() }))
    .parse(row.results)
    .at(0);
  if (!found) throw new HttpError(404, "Report not found.");
  // The violations of the AI check from the start of the report to its end, or to now while it is live.
  const violations = await reportViolationsStatement(
    env.DB,
    streamerId,
    found.started_at,
    found.ended_at ?? now + 1,
  ).all();
  return {
    violations: reportViolations(violations.results),
    ...listItem(found),
    report: storedReport(found.summary, found.timeline),
    polls: pollRows
      .parse(polls.results)
      .map((poll) => ({ entryId: poll.entry_id, title: poll.title, votes: poll.votes })),
    topics: topicRows.parse(topics.results).map((topic) => ({
      entryId: topic.entry_id,
      title: topic.title,
      firstFeaturedAt: topic.first_featured_at,
      times: topic.times,
    })),
    directTips: directTipsOf(
      z.array(ledgerSumsSchema).parse(tips.results),
      z
        .array(z.object({ connected: z.number().int() }))
        .parse(connection.results)
        .at(0)?.connected === 1,
    ),
  };
}

/**
 * Deletes one ended report of the page. A live report cannot go: its recorder writes it again. The time of the report
 * stays for a few days, without its counts, so the hourly job does not make a report of a scheduled stream in it.
 */
export async function deleteStreamReport(env: AppEnv, streamerId: string, id: string): Promise<void> {
  const [, result] = await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO stream_report_deletions (streamer_id, started_at, ended_at)
        SELECT streamer_id, started_at, ended_at FROM stream_sessions WHERE id = ?1 AND streamer_id = ?2 AND status = 'ended'`,
    ).bind(id, streamerId),
    env.DB.prepare("DELETE FROM stream_sessions WHERE id = ?1 AND streamer_id = ?2 AND status = 'ended'").bind(
      id,
      streamerId,
    ),
  ]);
  if (result.meta.changes > 0) return;
  const live = await env.DB.prepare("SELECT 1 AS live FROM stream_sessions WHERE id = ?1 AND streamer_id = ?2")
    .bind(id, streamerId)
    .first<{ live: number }>();
  throw live
    ? new HttpError(409, "A live report can be deleted after its stream ends.")
    : new HttpError(404, "Report not found.");
}

/** A report in the data export of its owner. The polls and topics have their entry IDs. */
export interface StreamReportExport {
  id: string;
  status: ReportRow["status"];
  startedAt: string;
  endedAt: string | null;
  startedBy: ReportRow["started_by"];
  endedBy: ReportRow["ended_by"];
  eventId: string | null;
  title: string | null;
  summary: SessionReport["summary"] | null;
  timeline: SessionReport["timeline"] | null;
  polls: { entryId: string; votes: number }[];
  topics: { entryId: string; firstFeaturedAt: string; times: number }[];
}

function isoOf(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function bySession<T extends { session_id: string }>(rows: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) groups.set(row.session_id, [...(groups.get(row.session_id) ?? []), row]);
  return groups;
}

/** The reports of a page for the data export. A stored report that is not valid is in it without its counts. */
export async function exportStreamReports(env: AppEnv, streamerId: string): Promise<StreamReportExport[]> {
  const [sessions, polls, topics] = await env.DB.batch([
    env.DB.prepare(
      `SELECT ${COLUMNS}, summary, timeline FROM stream_sessions WHERE streamer_id = ? ORDER BY started_at`,
    ).bind(streamerId),
    env.DB.prepare(
      `SELECT p.session_id, p.entry_id, p.votes FROM stream_session_polls p JOIN stream_sessions s ON s.id = p.session_id
        WHERE s.streamer_id = ?`,
    ).bind(streamerId),
    env.DB.prepare(
      `SELECT t.session_id, t.entry_id, t.first_featured_at, t.times FROM stream_session_topics t
        JOIN stream_sessions s ON s.id = t.session_id WHERE s.streamer_id = ?`,
    ).bind(streamerId),
  ]);
  const pollsOf = bySession(
    z.array(z.object({ session_id: z.string(), entry_id: z.string(), votes: z.number().int() })).parse(polls.results),
  );
  const topicsOf = bySession(
    z
      .array(
        z.object({
          session_id: z.string(),
          entry_id: z.string(),
          first_featured_at: z.number().int(),
          times: z.number().int(),
        }),
      )
      .parse(topics.results),
  );
  return z
    .array(rowSchema.extend({ summary: z.string(), timeline: z.string() }))
    .parse(sessions.results)
    .map((row): StreamReportExport => {
      const report: SessionReport | null = parsedReport(row.summary, row.timeline);
      return {
        id: row.id,
        status: row.status,
        startedAt: new Date(row.started_at).toISOString(),
        endedAt: isoOf(row.ended_at),
        startedBy: row.started_by,
        endedBy: row.ended_by,
        eventId: row.event_id,
        title: row.title,
        summary: report?.summary ?? null,
        timeline: report?.timeline ?? null,
        polls: (pollsOf.get(row.id) ?? []).map((poll) => ({ entryId: poll.entry_id, votes: poll.votes })),
        topics: (topicsOf.get(row.id) ?? []).map((topic) => ({
          entryId: topic.entry_id,
          firstFeaturedAt: new Date(topic.first_featured_at).toISOString(),
          times: topic.times,
        })),
      };
    });
}

/** The request of an administrator: delete the key of one viewer of one page. */
export const forgetViewerSchema = z.object({
  handle: z.string().min(1).max(64),
  platform: z.enum(CHANNEL_PLATFORMS),
  userId: z.string().min(1).max(128),
});

/**
 * Deletes the person key of one viewer of a page, for a request of a viewer without an account. The page object
 * makes the key again from the platform user ID: the ID itself is never stored. False: the page has no such key.
 */
export async function forgetViewer(
  env: AppEnv,
  streamerId: string,
  platform: ActivityPlatform,
  userId: string,
): Promise<boolean> {
  const response = await callIngest(env, streamerId, "session-forget", {
    platform,
    init: { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId }) },
  });
  if (!response.ok) throw new HttpError(502, "The page did not answer.");
  const forgotten: boolean = z.object({ forgotten: z.boolean() }).parse(await response.json()).forgotten;
  // The violation records of the AI check name the viewer too: they go with the key.
  const records = await env.DB.prepare(
    "DELETE FROM chat_violations WHERE streamer_id=? AND platform=? AND platform_user_id=?",
  )
    .bind(streamerId, platform, userId)
    .run();
  return forgotten || records.meta.changes > 0;
}
