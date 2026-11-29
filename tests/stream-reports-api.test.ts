import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../app/env";
import type { ActivityChat } from "../app/lib/activity";
import { CSV_BOM, CSV_COLUMNS } from "../app/lib/session-csv";
import { BUCKET_MS } from "../app/lib/stream-session";
import type { SessionSummary, SessionTimeline } from "../app/lib/stream-report";
import { exportAccount } from "../app/server/account.server";
import { ChannelIngest } from "../app/server/channel-ingest";
import type { ReportDetail, ReportListItem } from "../app/lib/stream-report-view";
import { forgetViewer, REPORT_PAGE_SIZE } from "../app/server/stream-reports.server";
import { apiCaller } from "./helpers/api";
import { createTestDatabase, type TestDatabase } from "./helpers/database";
import { installWorkersRuntime, RoomNamespace, type RoomState } from "./helpers/room";

vi.mock("cloudflare:workers", () => import("./helpers/room"));

/** The stream reports of the owner's page: the list, one report, the CSV, the deletion, the export, and the forget. */

const origin = "https://reports.example.test";
const secret = "test-only-secret-1f2e3d4c5b6a7980a1b2c3d4e5f60718";
const day = 86_400_000;
const T0 = 1_790_000_000_000;
const page = "60000000-0000-4000-8000-000000000001";
const rivalPage = "60000000-0000-4000-8000-000000000002";
const ids = {
  ended: "61000000-0000-4000-8000-000000000001",
  live: "61000000-0000-4000-8000-000000000002",
  rival: "61000000-0000-4000-8000-000000000003",
};

let database: TestDatabase;
let env: AppEnv;
let ingest: RoomNamespace<ChannelIngest>;

const { call } = apiCaller(() => env, origin, secret);

function summary(startedAt: number, endedAt: number | null): SessionSummary {
  return {
    v: 1,
    startedAt,
    endedAt,
    startedBy: "twitch",
    endedBy: endedAt === null ? null : "provider",
    title: "Evening stream",
    platforms: {
      twitch: {
        chatMessages: 12,
        removedMessages: 1,
        peopleInChat: 4,
        atLeast: false,
        contributors: { total: 4, seenBefore: 1 },
        support: { events: { follow: 2 }, amounts: {}, money: {}, anonymous: 0 },
      },
    },
    page: { pollVotes: 3, topicsFeatured: 1, authorsCredited: 1 },
    historySince: null,
  };
}

function timeline(start: number): SessionTimeline {
  return {
    v: 1,
    bucketMs: BUCKET_MS,
    start,
    chat: { twitch: [12] },
    support: { twitch: [2] },
    votes: [3],
    intervals: [{ platform: "twitch", from: start, to: start + BUCKET_MS, endedBy: "provider" }],
    gaps: [],
    markers: [],
  };
}

function sessionRow(id: string, streamerId: string, startedAt: number, ended: boolean): D1PreparedStatement {
  const endedAt: number | null = ended ? startedAt + BUCKET_MS : null;
  return env.DB.prepare(
    `INSERT INTO stream_sessions (id,streamer_id,status,started_at,ended_at,started_by,ended_by,title,summary,timeline,created_at,updated_at)
      VALUES (?1,?2,?3,?4,?5,'twitch',?6,'Evening stream',?7,?8,?4,?4)`,
  ).bind(
    id,
    streamerId,
    ended ? "ended" : "live",
    startedAt,
    endedAt,
    ended ? "provider" : null,
    JSON.stringify(summary(startedAt, endedAt)),
    JSON.stringify(timeline(startedAt)),
  );
}

async function seed(): Promise<void> {
  const now = Date.now();
  const users = JSON.stringify(["owner", "rival", "viewer"]);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare(
      `INSERT INTO user (id,name,email,email_verified,created_at,updated_at)
        SELECT value, 'Name '||value, value||'@example.test', 1, ?1, ?1 FROM json_each(?2)`,
    ).bind(now, users),
    env.DB.prepare(
      `INSERT INTO session (id,token,user_id,expires_at,created_at,updated_at)
        SELECT 's-'||value, value||'-session-token', value, ?1, ?2, ?2 FROM json_each(?3)`,
    ).bind(now + day, now, users),
    env.DB.prepare(
      `INSERT INTO streamers (id,owner_id,handle,name,about,is_official,status) VALUES
        (?1,'owner','report_page','Host','',0,'active'), (?2,'rival','rival_page','Rival','',0,'active')`,
    ).bind(page, rivalPage),
    env.DB.prepare(
      `INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at) VALUES
        ('r-poll',?1,'owner','choice','Next game?','["a","b"]',1), ('r-topic',?1,'viewer','topic','Speedrun tips','[]',1)`,
    ).bind(page),
    sessionRow(ids.ended, page, T0, true),
    sessionRow(ids.live, page, T0 + day, false),
    sessionRow(ids.rival, rivalPage, T0, true),
    env.DB.prepare("INSERT INTO stream_session_polls (session_id,entry_id,votes) VALUES (?,'r-poll',3)").bind(
      ids.ended,
    ),
    env.DB.prepare(
      "INSERT INTO stream_session_topics (session_id,entry_id,first_featured_at,times) VALUES (?,'r-topic',?,2)",
    ).bind(ids.ended, T0 + 60_000),
  ]);
}

async function body<T>(response: Response): Promise<T> {
  return await response.json();
}

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
});

afterAll(async (): Promise<void> => database.dispose());

beforeEach(async (): Promise<void> => {
  installWorkersRuntime();
  env = {
    DB: database.db,
    IMAGES: database.bucket,
    POLL_ROOMS: {} as DurableObjectNamespace,
    CHANNEL_INGEST: {} as DurableObjectNamespace,
    REQUEST_LIMITER: {} as RateLimit,
    APP_ORIGIN: origin,
    BETTER_AUTH_SECRET: secret,
  };
  ingest = new RoomNamespace((state: RoomState) => new ChannelIngest(state as unknown as DurableObjectState, env));
  env.CHANNEL_INGEST = ingest as unknown as DurableObjectNamespace;
  await seed();
});

afterEach((): void => {
  vi.restoreAllMocks();
});

describe("the list of reports", (): void => {
  it("has the reports of the owner's page only, the newest first", async (): Promise<void> => {
    const response = await call("GET", "stream-reports", { user: "owner" });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const { reports, next } = await body<{ reports: ReportListItem[]; next: number | null }>(response);
    expect(reports.map((report: ReportListItem) => [report.id, report.status])).toEqual([
      [ids.live, "live"],
      [ids.ended, "ended"],
    ]);
    expect(reports[1]).toMatchObject({ startedAt: T0, endedAt: T0 + BUCKET_MS, title: "Evening stream" });
    expect(next).toBeNull();
  });

  it("continues at the start of the last report of a full list", async (): Promise<void> => {
    await env.DB.batch(
      Array.from({ length: REPORT_PAGE_SIZE }, (_, index: number) =>
        sessionRow(`62000000-0000-4000-8000-${String(index).padStart(12, "0")}`, page, T0 - (index + 1) * day, true),
      ),
    );
    const first = await body<{ reports: ReportListItem[]; next: number | null }>(
      await call("GET", "stream-reports", { user: "owner" }),
    );
    expect(first.reports).toHaveLength(REPORT_PAGE_SIZE);
    expect(first.next).toBe(first.reports.at(-1)?.startedAt);
    const second = await body<{ reports: ReportListItem[]; next: number | null }>(
      await call("GET", `stream-reports?before=${first.next}`, { user: "owner" }),
    );
    expect(second.reports).toHaveLength(2);
    expect(second.next).toBeNull();
  });

  it("refuses a visitor, an account without a page, a request from another site, and an unknown parameter", async (): Promise<void> => {
    expect((await call("GET", "stream-reports")).status).toBe(401);
    expect((await call("GET", "stream-reports", { user: "viewer" })).status).toBe(404);
    const crossSite = await call("GET", "stream-reports", {
      user: "owner",
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(crossSite.status).toBe(403);
    expect((await call("GET", "stream-reports?page=2", { user: "owner" })).status).toBe(400);
  });
});

describe("one report", (): void => {
  it("has the summary, the timeline, and the titles of its polls and topics", async (): Promise<void> => {
    const detail = await body<ReportDetail>(await call("GET", `stream-reports/${ids.ended}`, { user: "owner" }));
    expect(detail.report.summary.platforms.twitch?.chatMessages).toBe(12);
    expect(detail.report.timeline.votes).toEqual([3]);
    expect(detail.polls).toEqual([{ entryId: "r-poll", title: "Next game?", votes: 3 }]);
    expect(detail.topics).toEqual([
      { entryId: "r-topic", title: "Speedrun tips", firstFeaturedAt: T0 + 60_000, times: 2 },
    ]);
  });

  it("is not found for a report of another page", async (): Promise<void> => {
    expect((await call("GET", `stream-reports/${ids.rival}`, { user: "owner" })).status).toBe(404);
    expect((await call("GET", `stream-reports/${ids.rival}/csv`, { user: "owner" })).status).toBe(404);
  });

  it("downloads as a CSV file with the columns of the format", async (): Promise<void> => {
    const response = await call("GET", `stream-reports/${ids.ended}/csv`, { user: "owner" });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("Content-Disposition")).toBe(
      `attachment; filename="streambullets-stream-report-${new Date(T0).toISOString().slice(0, 10)}.csv"`,
    );
    const text: string = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await response.arrayBuffer());
    expect(text.startsWith(CSV_BOM)).toBe(true);
    expect(text.slice(CSV_BOM.length).split("\r\n")[0]).toBe(CSV_COLUMNS.join(","));
    expect(text).toContain("totals,twitch,chat_messages");
  });
});

describe("the deletion of a report", (): void => {
  it("deletes an ended report of the page with its polls and topics", async (): Promise<void> => {
    expect((await call("DELETE", `stream-reports/${ids.ended}`, { user: "owner" })).status).toBe(200);
    expect((await call("GET", `stream-reports/${ids.ended}`, { user: "owner" })).status).toBe(404);
    const polls = await env.DB.prepare("SELECT count(*) AS n FROM stream_session_polls").first<{ n: number }>();
    expect(polls?.n).toBe(0);
  });

  it("refuses a live report, and a report of another page", async (): Promise<void> => {
    expect((await call("DELETE", `stream-reports/${ids.live}`, { user: "owner" })).status).toBe(409);
    expect((await call("DELETE", `stream-reports/${ids.rival}`, { user: "owner" })).status).toBe(404);
    expect((await call("DELETE", `stream-reports/${ids.ended}`, { user: "rival" })).status).toBe(404);
  });
});

describe("the data export", (): void => {
  it("has the reports of the owner's page with their counts, and no report for a viewer", async (): Promise<void> => {
    const exported = await exportAccount(env, "owner");
    const reports = exported.streamerPage?.streamReports ?? [];
    expect(reports.map((report) => report.id)).toEqual([ids.ended, ids.live]);
    expect(reports[0]).toMatchObject({
      startedAt: new Date(T0).toISOString(),
      polls: [{ entryId: "r-poll", votes: 3 }],
      topics: [{ entryId: "r-topic", firstFeaturedAt: new Date(T0 + 60_000).toISOString(), times: 2 }],
    });
    expect(reports[0].summary?.platforms.twitch?.chatMessages).toBe(12);
    expect((await exportAccount(env, "viewer")).streamerPage).toBeNull();
  });
});

describe("the forget of a viewer", (): void => {
  it("deletes the key of one viewer of the page, and says when the page has none", async (): Promise<void> => {
    await env.DB.prepare(
      `INSERT INTO channel_connections
        (id,streamer_id,platform,external_id,display_name,scopes,status,created_at,updated_at,support_events)
        VALUES ('conn-r',?,'twitch','111','Host','','active',1,1,1)`,
    )
      .bind(page)
      .run();
    const deliver = async (deliveryId: string, events: unknown[]): Promise<void> => {
      const response = await ingest
        .get(ingest.idFromName(page))
        .fetch(`https://channel-ingest.internal/event?streamerId=${page}&platform=twitch`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ deliveryId, channelId: "111", events }),
        });
      expect(response.status).toBe(204);
    };
    const chat: ActivityChat = {
      kind: "chat",
      id: "twitch:f1",
      platform: "twitch",
      channelId: "111",
      messageId: "f1",
      user: { id: "viewer-9", displayName: "Nine" },
      text: "hi",
      fragments: [{ type: "text", text: "hi" }],
      badges: [],
      sentAt: null,
      receivedAt: Date.now(),
      live: true,
    };
    await deliver("f-online", [{ kind: "stream", platform: "twitch", live: true, receivedAt: Date.now() }]);
    await deliver("f-chat", [chat]);
    const people = (): number =>
      ingest.entry(page).state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM session_people").toArray()[0]
        .n;
    expect(people()).toBe(1);
    expect(await forgetViewer(env, page, "twitch", "viewer-9")).toBe(true);
    expect(people()).toBe(0);
    // The open session counts one person less: its counts of the platform are "at least" now.
    const counts = ingest
      .entry(page)
      .state.storage.sql.exec("SELECT short FROM session_counts WHERE platform = 'twitch'");
    expect(counts.toArray()).toEqual([{ short: 1 }]);
    expect(await forgetViewer(env, page, "twitch", "viewer-9")).toBe(false);
  });
});
