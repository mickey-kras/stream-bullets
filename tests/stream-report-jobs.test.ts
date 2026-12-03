import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../app/env";
import type { ActivityChat } from "../app/lib/activity";
import {
  STREAM_REPORT_RETENTION_MS,
  sessionSummarySchema,
  sessionTimelineSchema,
  type SessionSummary,
  type SessionTimeline,
} from "../app/lib/stream-report";
import { BUCKET_MS, GRACE_MS } from "../app/lib/stream-session";
import { SessionHost } from "../app/server/session-host";
import { writeReport } from "../app/server/session-store.server";
import { deleteStreamReport } from "../app/server/stream-reports.server";
import {
  closeLostSessions,
  deleteOldReports,
  DELETION_SQL,
  LOST_AFTER_MS,
  LOST_SQL,
  RETENTION_SQL,
  runStreamReportJobs,
  SCHEDULE_REPORT_DELAY_MS,
  SCHEDULE_SQL,
  scheduleOnlyReports,
} from "../app/server/stream-report-jobs.server";
import { createTestDatabase, type TestDatabase } from "./helpers/database";
import { faultyDatabase, RoomState } from "./helpers/room";

/** The hourly jobs of the stream reports, and the expiry of the person keys of a page without a new session. */

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const page = "70000000-0000-4000-8000-000000000501";

let database: TestDatabase;
let db: D1Database;

interface Row {
  id: string;
  status: string;
  started_at: number;
  ended_at: number | null;
  started_by: string;
  ended_by: string | null;
  event_id: string | null;
  summary: SessionSummary;
  timeline: SessionTimeline;
}

async function rows(): Promise<Row[]> {
  const { results } = await db
    .prepare(
      "SELECT id,status,started_at,ended_at,started_by,ended_by,event_id,summary,timeline FROM stream_sessions ORDER BY started_at",
    )
    .all<Omit<Row, "summary" | "timeline"> & { summary: string; timeline: string }>();
  return results.map((row) => ({
    ...row,
    summary: sessionSummarySchema.parse(JSON.parse(row.summary)),
    timeline: sessionTimelineSchema.parse(JSON.parse(row.timeline)),
  }));
}

function summary(startedAt: number, endedAt: number | null): SessionSummary {
  return {
    v: 1,
    startedAt,
    endedAt,
    startedBy: "twitch",
    endedBy: endedAt === null ? null : "provider",
    title: null,
    platforms: {},
    page: { pollVotes: 0, topicsFeatured: 0, authorsCredited: 0 },
    historySince: null,
  };
}

function timeline(start: number): SessionTimeline {
  return { v: 1, bucketMs: BUCKET_MS, start, chat: {}, support: {}, votes: [], intervals: [], gaps: [], markers: [] };
}

async function addSession(
  id: string,
  startedAt: number,
  updatedAt: number,
  endedAt: number | null = null,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO stream_sessions (id,streamer_id,status,started_at,ended_at,started_by,ended_by,summary,timeline,created_at,updated_at)
        VALUES (?1,?2,?3,?4,?5,'twitch',?6,?7,?8,?4,?9)`,
    )
    .bind(
      id,
      page,
      endedAt === null ? "live" : "ended",
      startedAt,
      endedAt,
      endedAt === null ? null : "provider",
      JSON.stringify(summary(startedAt, endedAt)),
      JSON.stringify(timeline(startedAt)),
      updatedAt,
    )
    .run();
}

async function addEvent(id: string, startsAt: number, minutes: number, status = "scheduled"): Promise<void> {
  await db
    .prepare(
      `INSERT INTO stream_events (id,streamer_id,title,starts_at,duration_min,platform,url,status,tz,created_at,updated_at)
        VALUES (?,?,'Planned',?,?,'twitch','https://www.twitch.tv/host',?,'UTC',1,1)`,
    )
    .bind(id, page, startsAt, minutes, status)
    .run();
}

async function vote(user: string, at: number): Promise<void> {
  await db.batch([
    db
      .prepare("INSERT OR IGNORE INTO user (id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,1,1,1)")
      .bind(user, user, `${user}@x.test`),
    db.prepare("INSERT INTO entry_votes (entry_id,user_id,choice,voted_at) VALUES ('j-poll',?,0,?)").bind(user, at),
  ]);
}

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
  db = database.db;
});

afterAll(async (): Promise<void> => database.dispose());

beforeEach(async (): Promise<void> => {
  await db.batch([
    db.prepare("DELETE FROM user"),
    db.prepare(
      "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('owner','O','o@x.test',1,1,1)",
    ),
    db.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES (?,'owner','jobs_page','Host')").bind(page),
    db
      .prepare(
        `INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at) VALUES
          ('j-poll',?1,'owner','choice','Poll','["x","y"]',1), ('j-topic',?1,'owner','topic','Topic','[]',1)`,
      )
      .bind(page),
  ]);
});

afterEach((): void => {
  vi.restoreAllMocks();
});

describe("a lost session", (): void => {
  it("ends at its last write with the reason lost, and keeps the counts of its last checkpoint", async (): Promise<void> => {
    await addSession("10000000-0000-4000-8000-000000000001", T0, T0 + HOUR);
    await addSession("10000000-0000-4000-8000-000000000002", T0, T0 + 3 * HOUR);
    await vote("voter-1", T0 + MINUTE);
    expect(await closeLostSessions(db, T0 + HOUR + LOST_AFTER_MS + 1)).toBe(1);
    const [lost, live] = await rows();
    expect(lost).toMatchObject({ status: "ended", ended_at: T0 + HOUR, ended_by: "lost" });
    expect(lost.summary).toMatchObject({ endedAt: T0 + HOUR, endedBy: "lost" });
    expect(live.status).toBe("live");
    const polls = await db.prepare("SELECT session_id, votes FROM stream_session_polls").all();
    expect(polls.results).toEqual([{ session_id: lost.id, votes: 1 }]);
    // A run that comes again finds nothing.
    expect(await closeLostSessions(db, T0 + HOUR + LOST_AFTER_MS + 2)).toBe(0);
  });

  it("keeps its polls when the recorder writes its final report later", async (): Promise<void> => {
    const id = "10000000-0000-4000-8000-000000000011";
    await addSession(id, T0, T0 + HOUR);
    await vote("voter-1", T0 + MINUTE);
    await closeLostSessions(db, T0 + HOUR + LOST_AFTER_MS + 1);
    // A vote after the lost end, and a final write of the recorder that ends later.
    await vote("voter-2", T0 + 2 * HOUR);
    const opening = { startedAt: T0, startedBy: "twitch" as const, eventId: null, title: null };
    const end: number = T0 + 3 * HOUR;
    const written: boolean = await writeReport(
      db,
      page,
      {
        id,
        opening,
        closing: { ...opening, endedAt: end, endedBy: "provider", intervals: [] },
        report: { summary: summary(T0, end), timeline: timeline(T0) },
        end,
      },
      T0 + HOUR + LOST_AFTER_MS + 2,
    );
    expect(written).toBe(true);
    const [row] = await rows();
    expect(row).toMatchObject({ ended_by: "lost", ended_at: T0 + HOUR });
    const polls = await db.prepare("SELECT votes FROM stream_session_polls WHERE session_id = ?").bind(id).all();
    expect(polls.results).toEqual([{ votes: 1 }]);
  });
});

describe("a report of a scheduled stream without a session", (): void => {
  const end: number = T0 + 60 * MINUTE;
  const due: number = end + SCHEDULE_REPORT_DELAY_MS;

  it("has the poll votes and the topics of its time", async (): Promise<void> => {
    await addEvent("e-1", T0, 60);
    await vote("voter-1", T0 + 7 * MINUTE);
    await vote("voter-2", end + MINUTE);
    await db
      .prepare("INSERT INTO stream_features (streamer_id,entry_id,featured_at) VALUES (?,'j-topic',?)")
      .bind(page, T0 + 20 * MINUTE)
      .run();
    expect(await scheduleOnlyReports(db, due)).toBe(1);
    const [report] = await rows();
    expect(report).toMatchObject({
      status: "ended",
      started_at: T0,
      ended_at: end,
      started_by: "schedule",
      ended_by: "schedule",
      event_id: "e-1",
    });
    expect(report.summary.page).toEqual({ pollVotes: 1, topicsFeatured: 1, authorsCredited: 1 });
    expect(report.summary.title).toBe("Planned");
    expect(report.timeline.votes).toHaveLength(12);
    expect(report.timeline.votes[1]).toBe(1);
    expect(report.timeline.markers).toEqual([{ at: T0 + 20 * MINUTE, kind: "topic" }]);
    // A run that comes again writes nothing.
    expect(await scheduleOnlyReports(db, due + HOUR)).toBe(0);
    expect(await rows()).toHaveLength(1);
  });

  it("is not made without activity, with a session in its time, or before the wait after its end", async (): Promise<void> => {
    await addEvent("e-quiet", T0, 60);
    await addEvent("e-cancelled", T0, 60, "cancelled");
    await addEvent("e-later", T0 + 2 * HOUR, 60);
    await vote("voter-1", T0 + 2 * HOUR + MINUTE);
    expect(await scheduleOnlyReports(db, T0 + 3 * HOUR + SCHEDULE_REPORT_DELAY_MS - 1)).toBe(0);
    // A session of the recorder in the time of the stream.
    await addSession("10000000-0000-4000-8000-000000000003", T0 + 2 * HOUR + 30 * MINUTE, T0 + 4 * HOUR, T0 + 4 * HOUR);
    expect(await scheduleOnlyReports(db, T0 + 3 * HOUR + SCHEDULE_REPORT_DELAY_MS)).toBe(0);
    await db.prepare("DELETE FROM stream_sessions").run();
    await vote("voter-2", T0 + MINUTE);
    await db.prepare("UPDATE stream_events SET status='cancelled' WHERE id='e-quiet'").run();
    expect(await scheduleOnlyReports(db, T0 + 3 * HOUR + SCHEDULE_REPORT_DELAY_MS)).toBe(1);
    expect((await rows()).map((row: Row) => row.event_id)).toEqual(["e-later"]);
  });
});

describe("two scheduled streams that overlap", (): void => {
  it("get one report: the second stream is in the time of the first report", async (): Promise<void> => {
    await addEvent("e-a", T0, 60);
    await addEvent("e-b", T0 + 30 * MINUTE, 60);
    await vote("voter-1", T0 + 40 * MINUTE);
    expect(await scheduleOnlyReports(db, T0 + 90 * MINUTE + SCHEDULE_REPORT_DELAY_MS)).toBe(1);
    expect((await rows()).map((row: Row) => row.event_id)).toEqual(["e-a"]);
  });
});

describe("a report that its owner deleted", (): void => {
  it("is not made again by the hourly job, until its deletion expires", async (): Promise<void> => {
    await addEvent("e-del", T0, 60);
    await vote("voter-1", T0 + 7 * MINUTE);
    const due: number = T0 + 60 * MINUTE + SCHEDULE_REPORT_DELAY_MS;
    expect(await scheduleOnlyReports(db, due)).toBe(1);
    const [report] = await rows();
    await deleteStreamReport({ DB: db } as AppEnv, page, report.id);
    expect(await scheduleOnlyReports(db, due + HOUR)).toBe(0);
    expect(await rows()).toEqual([]);
    // The deletion keeps only the time, and it goes when no stream in that time can get a report.
    const kept = await db.prepare("SELECT * FROM stream_report_deletions").all();
    expect(kept.results).toEqual([{ streamer_id: page, started_at: T0, ended_at: T0 + 60 * MINUTE }]);
    await deleteOldReports(db, T0 + 60 * MINUTE + 3 * DAY - 1);
    expect((await db.prepare("SELECT count(*) AS n FROM stream_report_deletions").first<{ n: number }>())?.n).toBe(1);
    await deleteOldReports(db, T0 + 60 * MINUTE + 3 * DAY + 1);
    expect((await db.prepare("SELECT count(*) AS n FROM stream_report_deletions").first<{ n: number }>())?.n).toBe(0);
  });
});

describe("a lost report that its owner deleted", (): void => {
  it("is not written again by a late write of its recorder", async (): Promise<void> => {
    const id = "10000000-0000-4000-8000-000000000021";
    await addSession(id, T0, T0 + HOUR);
    await closeLostSessions(db, T0 + HOUR + LOST_AFTER_MS + 1);
    await deleteStreamReport({ DB: db } as AppEnv, page, id);
    const opening = { startedAt: T0, startedBy: "twitch" as const, eventId: null, title: null };
    const end: number = T0 + 3 * HOUR;
    await writeReport(
      db,
      page,
      {
        id,
        opening,
        closing: { ...opening, endedAt: end, endedBy: "provider", intervals: [] },
        report: { summary: summary(T0, end), timeline: timeline(T0) },
        end,
      },
      T0 + HOUR + LOST_AFTER_MS + 2,
    );
    expect(await rows()).toEqual([]);
  });
});

describe("the retention of the reports", (): void => {
  it("deletes an ended report after 365 days with its polls, and keeps the newer and the live ones", async (): Promise<void> => {
    const now: number = T0 + STREAM_REPORT_RETENTION_MS + DAY;
    await addSession("10000000-0000-4000-8000-000000000004", T0 - HOUR, T0, T0);
    await addSession("10000000-0000-4000-8000-000000000005", T0 + 2 * DAY, T0 + 2 * DAY, T0 + 2 * DAY);
    await addSession("10000000-0000-4000-8000-000000000006", T0 - HOUR, T0);
    await db
      .prepare(
        "INSERT INTO stream_session_polls (session_id,entry_id,votes) VALUES ('10000000-0000-4000-8000-000000000004','j-poll',3)",
      )
      .run();
    await deleteOldReports(db, now);
    expect((await rows()).map((row: Row) => row.id)).toEqual([
      "10000000-0000-4000-8000-000000000006",
      "10000000-0000-4000-8000-000000000005",
    ]);
    expect((await db.prepare("SELECT count(*) AS n FROM stream_session_polls").first<{ n: number }>())?.n).toBe(0);
  });
});

describe("the hourly run", (): void => {
  it("runs each job on its own, logs the one that failed, and fails after them", async (): Promise<void> => {
    const faulty = faultyDatabase(db);
    faulty.fail(/FROM stream_events e/);
    const error = vi.spyOn(console, "error").mockImplementation((): void => {});
    await addSession("10000000-0000-4000-8000-000000000007", T0, T0);
    const env = { DB: faulty.db } as AppEnv;
    await expect(runStreamReportJobs(env, T0 + LOST_AFTER_MS + 1)).rejects.toThrow(
      "Stream report jobs failed: schedule",
    );
    expect(error).toHaveBeenCalledWith("stream_report_schedule_failed", expect.objectContaining({ cause: "Error" }));
    expect((await rows())[0].ended_by).toBe("lost");
  });
});

describe("the person keys of a page without a new session", (): void => {
  it("expire at the end of the look-back time of their platform, by an alarm of the object", async (): Promise<void> => {
    const sql = new RoomState({ toString: (): string => "keys" }).storage.sql as unknown as SqlStorage;
    const schedule = vi.fn((): Promise<void> => Promise.resolve());
    const host = new SessionHost({
      sql,
      db,
      streamerId: (): string => page,
      schedule,
      listening: (): boolean => true,
      check: (): Promise<boolean | null> => Promise.resolve(null),
      written: (): Promise<void> => Promise.resolve(),
    });
    host.load();
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    try {
      host.signal({ kind: "stream", platform: "youtube", live: true, receivedAt: T0 }, T0);
      host.receive(
        {
          kind: "chat",
          id: "youtube:m1",
          platform: "youtube",
          channelId: "UC1",
          messageId: "m1",
          user: { id: "viewer-1", displayName: "Viewer" },
          text: "hi",
          fragments: [{ type: "text", text: "hi" }],
          badges: [],
          sentAt: null,
          receivedAt: T0,
          live: true,
        },
        T0,
      );
      host.signal({ kind: "stream", platform: "youtube", live: false, receivedAt: T0 }, T0 + MINUTE);
      await host.alarm(T0 + MINUTE + GRACE_MS);
      expect(sql.exec("SELECT platform, last_at FROM page_people").toArray()).toEqual([
        { platform: "youtube", last_at: T0 + MINUTE },
      ]);
      const expiry: number = T0 + MINUTE + 30 * DAY + 1;
      expect(schedule).toHaveBeenLastCalledWith(expiry);
      vi.setSystemTime(expiry);
      await host.alarm(expiry);
      expect(sql.exec("SELECT * FROM page_people").toArray()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the plans of the hourly queries", (): void => {
  it.each([
    ["lost sessions", LOST_SQL, 2, /^SEARCH stream_sessions USING INDEX stream_sessions_status_idx/],
    ["scheduled streams", SCHEDULE_SQL, 4, /^SEARCH e USING INDEX stream_events_starts_idx/],
    ["old reports", RETENTION_SQL, 1, /^SEARCH stream_sessions USING INDEX stream_sessions_status_idx/],
    [
      "old deletions",
      DELETION_SQL,
      1,
      /^SEARCH stream_report_deletions USING (COVERING )?INDEX stream_report_deletions_end_idx/,
    ],
  ] as const)(
    "find the %s with an index, without a scan of a table",
    async (_name, sql, bindings, first): Promise<void> => {
      const plan = await db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(...Array.from({ length: bindings }, (): number => T0))
        .all<{ detail: string }>();
      const details: string[] = plan.results.map((row) => row.detail);
      expect(details.some((detail: string): boolean => first.test(detail))).toBe(true);
      expect(details.filter((detail: string): boolean => detail.startsWith("SCAN"))).toEqual([]);
    },
  );
});

describe("the person keys during an open session", (): void => {
  it("stay while the session runs, so a returning contributor stays returning", async (): Promise<void> => {
    const sql = new RoomState({ toString: (): string => "open" }).storage.sql as unknown as SqlStorage;
    const host = new SessionHost({
      sql,
      db,
      streamerId: (): string => page,
      schedule: (): Promise<void> => Promise.resolve(),
      listening: (): boolean => true,
      check: (): Promise<boolean | null> => Promise.resolve(null),
      written: (): Promise<void> => Promise.resolve(),
    });
    host.load();
    const chat = (id: string, at: number): ActivityChat => ({
      kind: "chat",
      id: `youtube:${id}`,
      platform: "youtube",
      channelId: "UC1",
      messageId: id,
      user: { id: "viewer-1", displayName: "Viewer" },
      text: "hi",
      fragments: [{ type: "text", text: "hi" }],
      badges: [],
      sentAt: null,
      receivedAt: at,
      live: true,
    });
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    try {
      host.signal({ kind: "stream", platform: "youtube", live: true, receivedAt: T0 }, T0);
      host.receive(chat("m1", T0), T0);
      host.signal({ kind: "stream", platform: "youtube", live: false, receivedAt: T0 }, T0 + MINUTE);
      await host.alarm(T0 + MINUTE + GRACE_MS);
      // The next session starts an hour before the key expires, and runs past that time.
      const start: number = T0 + MINUTE + 30 * DAY - HOUR;
      vi.setSystemTime(start);
      host.signal({ kind: "stream", platform: "youtube", live: true, receivedAt: start }, start);
      host.receive(chat("m2", start), start);
      vi.setSystemTime(start + 2 * HOUR);
      host.receive(chat("m3", start + 2 * HOUR), start + 2 * HOUR);
      await host.alarm(start + 2 * HOUR);
      expect(sql.exec("SELECT count(*) AS n FROM page_people").toArray()).toEqual([{ n: 1 }]);
      host.signal({ kind: "stream", platform: "youtube", live: false, receivedAt: start }, start + 2 * HOUR);
      vi.setSystemTime(start + 2 * HOUR + GRACE_MS);
      await host.alarm(start + 2 * HOUR + GRACE_MS);
      const second: Row | undefined = (await rows()).at(-1);
      expect(second?.summary.platforms.youtube?.contributors).toEqual({ total: 1, seenBefore: 1 });
    } finally {
      vi.useRealTimers();
    }
  });
});
