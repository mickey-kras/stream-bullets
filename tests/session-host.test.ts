import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { AppEnv } from "../app/env";
import type { ActivityChat, ActivityEvent, ActivityPlatform, ActivitySupport, IngestEvent } from "../app/lib/activity";
import {
  sessionSummarySchema,
  sessionTimelineSchema,
  type SessionSummary,
  type SessionTimeline,
} from "../app/lib/stream-report";
import { BUCKET_MS, GRACE_MS, SILENCE_CHECK_MS } from "../app/lib/stream-session";
import { ChannelIngest } from "../app/server/channel-ingest";
import type { Connection } from "../app/server/channel-ingest-state";
import { YoutubePoller } from "../app/server/channel-ingest-youtube";
import { CHECKPOINT_MS, MAX_WRITE_ATTEMPTS, SessionHost, WRITE_RETRY_MS } from "../app/server/session-host";
import { createTestDatabase, type TestDatabase } from "./helpers/database";
import {
  FakeSocket,
  faultyDatabase,
  installWorkersRuntime,
  RoomNamespace,
  RoomState,
  serverSocketOf,
} from "./helpers/room";

vi.mock("cloudflare:workers", () => import("./helpers/room"));

/** The stream session recorder in the page's ingest object: sessions, counts, reports in D1, and privacy. */

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const page = "70000000-0000-4000-8000-000000000047";

let database: TestDatabase;
let env: AppEnv;
let ingest: RoomNamespace<ChannelIngest>;
let deliveries = 0;

interface SessionRow {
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

function url(path: string, query: Record<string, string> = {}): string {
  return `https://channel-ingest.internal/${path}?${new URLSearchParams({ streamerId: page, ...query })}`;
}

function post(path: string, body?: unknown, query: Record<string, string> = {}): Promise<Response> {
  return ingest.get(ingest.idFromName(page)).fetch(url(path, query), {
    method: "POST",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
}

function state(): RoomState {
  return ingest.entry(page).state;
}

/** One delivery of the Worker for the connected channel. */
async function deliver(events: IngestEvent[], platform: ActivityPlatform = "twitch"): Promise<void> {
  deliveries += 1;
  const response = await post("event", { deliveryId: `d${deliveries}`, channelId: "111", events }, { platform });
  expect(response.status).toBe(204);
}

function live(platform: ActivityPlatform, isLive: boolean, startedAt?: number): Promise<void> {
  return deliver(
    [{ kind: "stream", platform, live: isLive, receivedAt: Date.now(), ...(startedAt ? { startedAt } : {}) }],
    platform,
  );
}

function chat(messageId: string, userId: string, platform: ActivityPlatform = "twitch"): ActivityChat {
  return {
    kind: "chat",
    id: `${platform}:${messageId}`,
    platform,
    channelId: "111",
    messageId,
    user: { id: userId, displayName: `Name of ${userId}` },
    text: "hello",
    fragments: [{ type: "text", text: "hello" }],
    badges: [],
    sentAt: null,
    receivedAt: Date.now(),
    live: true,
  };
}

function support(
  kind: ActivitySupport["kind"],
  deliveryId: string,
  fields: Partial<ActivitySupport> = {},
): ActivitySupport {
  return {
    kind,
    id: `twitch:${deliveryId}`,
    platform: "twitch",
    deliveryId,
    sender: { id: "supporter-id-9", displayName: "Supporter Name" },
    anonymous: false,
    amount: null,
    currency: null,
    receivedAt: Date.now(),
    replay: false,
    ...fields,
  };
}

async function rows(): Promise<SessionRow[]> {
  const { results } = await database.db
    .prepare(
      "SELECT id,status,started_at,ended_at,started_by,ended_by,event_id,summary,timeline FROM stream_sessions WHERE streamer_id=? ORDER BY started_at",
    )
    .bind(page)
    .all<Omit<SessionRow, "summary" | "timeline"> & { summary: string; timeline: string }>();
  return results.map((row) => ({
    ...row,
    summary: sessionSummarySchema.parse(JSON.parse(row.summary)),
    timeline: sessionTimelineSchema.parse(JSON.parse(row.timeline)),
  }));
}

async function only(): Promise<SessionRow> {
  const all: SessionRow[] = await rows();
  expect(all).toHaveLength(1);
  return all[0];
}

/** Runs each alarm that is due until `at`, as the runtime does, then sets the clock to `at`. */
async function runUntil(at: number): Promise<void> {
  for (let round = 0; round < 50; round++) {
    const alarm: number | null = state().storage.alarm;
    if (alarm === null || alarm > at) break;
    await state().storage.deleteAlarm();
    vi.setSystemTime(Math.max(Date.now(), alarm));
    await ingest.entry(page).room.alarm();
  }
  vi.setSystemTime(at);
}

/** An activity socket of the owner. */
async function listen(): Promise<FakeSocket> {
  const response = await ingest
    .get(ingest.idFromName(page))
    .fetch(url("subscribe"), { headers: { Upgrade: "websocket", "X-SB-Owner": "1" } });
  expect(response.status).toBe(101);
  return serverSocketOf(response.webSocket);
}

function tableRows(table: string): Record<string, unknown>[] {
  return state().storage.sql.exec<Record<string, unknown>>(`SELECT * FROM ${table}`).toArray();
}

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
});

afterAll(async (): Promise<void> => database.dispose());

beforeEach(async (): Promise<void> => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: T0 });
  installWorkersRuntime();
  deliveries = 0;
  env = {
    DB: database.db,
    IMAGES: database.bucket,
    POLL_ROOMS: {} as DurableObjectNamespace,
    CHANNEL_INGEST: {} as DurableObjectNamespace,
    REQUEST_LIMITER: {} as RateLimit,
    APP_ORIGIN: "https://sessions.example.test",
    BETTER_AUTH_SECRET: "x".repeat(40),
  };
  ingest = new RoomNamespace(
    (roomState: RoomState) => new ChannelIngest(roomState as unknown as DurableObjectState, env),
  );
  env.CHANNEL_INGEST = ingest as unknown as DurableObjectNamespace;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare(
      "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('owner','O','o@x.test',1,1,1)",
    ),
    env.DB.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES (?,'owner','session_page','Host')").bind(
      page,
    ),
    env.DB.prepare(
      `INSERT INTO channel_connections
        (id,streamer_id,platform,external_id,display_name,scopes,status,created_at,updated_at,support_events)
        VALUES ('conn-t',?1,'twitch','111','Host','','active',1,1,1), ('conn-k',?1,'kick','111','Host','','active',1,1,1)`,
    ).bind(page),
  ]);
});

afterEach((): void => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("a session of the ingest object", (): void => {
  it("opens at the online signal and ends at the offline signal after the grace time", async (): Promise<void> => {
    await live("twitch", true, T0 - MINUTE);
    const opened: SessionRow = await only();
    expect(opened).toMatchObject({ status: "live", started_at: T0 - MINUTE, started_by: "twitch", ended_at: null });

    vi.setSystemTime(T0 + 6 * MINUTE);
    await deliver([chat("m1", "viewer-1"), chat("m2", "viewer-2"), chat("m3", "viewer-1")]);
    await deliver([{ kind: "delete", platform: "twitch", messageId: "m2", receivedAt: Date.now() }]);
    vi.setSystemTime(T0 + 30 * MINUTE);
    await live("twitch", false);
    // Chat in the grace time does not count.
    vi.setSystemTime(T0 + 32 * MINUTE);
    await deliver([chat("m4", "viewer-3")]);
    await runUntil(T0 + 30 * MINUTE + GRACE_MS + MINUTE);

    const ended: SessionRow = await only();
    expect(ended).toMatchObject({ id: opened.id, status: "ended", ended_at: T0 + 30 * MINUTE, ended_by: "provider" });
    expect(ended.summary.platforms.twitch).toMatchObject({
      chatMessages: 3,
      removedMessages: 1,
      peopleInChat: 2,
      atLeast: false,
      contributors: { total: 2, seenBefore: 0 },
    });
    expect(ended.timeline.chat.twitch?.reduce((sum: number, n: number) => sum + n, 0)).toBe(3);
    expect(ended.timeline.chat.twitch?.[Math.floor((7 * MINUTE) / BUCKET_MS)]).toBe(3);
    expect(ended.timeline.intervals).toEqual([
      { platform: "twitch", from: T0 - MINUTE, to: T0 + 30 * MINUTE, endedBy: "provider" },
    ]);
    // The end clears the tables of the open session.
    for (const table of ["session_counts", "session_buckets", "session_people", "session_gaps", "session_outbox"])
      expect(tableRows(table), table).toEqual([]);
  });

  it("starts the time range of the topic on stream at the first report, and ends it with the session", async (): Promise<void> => {
    const topic = "50000000-0000-4000-8000-000000000001";
    const layers = { items: { topic: { ref: topic } }, cells: { horizontal: { topic: { c: 0, r: 0, w: 8, h: 4 } } } };
    const roomCalls: string[] = [];
    env.POLL_ROOMS = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (target: string): Promise<Response> => {
          roomCalls.push(new URL(target).pathname);
          return Promise.resolve(new Response(null, { status: 204 }));
        },
      }),
    } as unknown as DurableObjectNamespace;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO entries (id,streamer_id,author_id,kind,title,created_at) VALUES (?,?,'owner','topic','Topic',1)",
      ).bind(topic, page),
      env.DB.prepare("INSERT INTO overlay_state (streamer_id,layers,updated_at) VALUES (?,?,1)").bind(
        page,
        JSON.stringify(layers),
      ),
    ]);
    const ranges = async (): Promise<Record<string, unknown>[]> =>
      (
        await env.DB.prepare(
          "SELECT session_id,comment_id,source,started_at,ended_at,ended_by FROM answer_ranges WHERE streamer_id=?",
        )
          .bind(page)
          .all<Record<string, unknown>>()
      ).results;

    await live("twitch", true, T0 - MINUTE);
    const session: SessionRow = await only();
    const open = { session_id: session.id, comment_id: null, source: "auto", started_at: T0 };
    expect(await ranges()).toEqual([{ ...open, ended_at: null, ended_by: null }]);
    // The pages of the owner load the state of the reply.
    expect(roomCalls).toEqual(["/overlay"]);
    // A checkpoint is not a start: it changes nothing.
    await runUntil(T0 + CHECKPOINT_MS + MINUTE);
    expect(await ranges()).toEqual([{ ...open, ended_at: null, ended_by: null }]);
    expect(roomCalls).toEqual(["/overlay"]);

    vi.setSystemTime(T0 + 30 * MINUTE);
    await live("twitch", false);
    await runUntil(T0 + 30 * MINUTE + GRACE_MS + MINUTE);
    expect((await only()).status).toBe("ended");
    // The range ends at the end of the session, not at the end of the grace time.
    expect(await ranges()).toEqual([{ ...open, ended_at: T0 + 30 * MINUTE, ended_by: "stream" }]);
    expect(roomCalls).toEqual(["/overlay", "/overlay"]);
  });

  it("writes the counts of a live session at each checkpoint", async (): Promise<void> => {
    await live("twitch", true);
    vi.setSystemTime(T0 + MINUTE);
    await deliver([chat("m1", "viewer-1")]);
    expect((await only()).summary.platforms.twitch?.chatMessages ?? 0).toBe(0);
    await runUntil(T0 + CHECKPOINT_MS + MINUTE);
    const row: SessionRow = await only();
    expect(row.status).toBe("live");
    expect(row.summary.platforms.twitch?.chatMessages).toBe(1);
  });

  it("counts the support that the platform sends; an anonymous event is only a count", async (): Promise<void> => {
    await live("twitch", true);
    await deliver([
      support("follow", "s1"),
      support("gift", "s2", { amount: 5 }),
      support("gift", "s3", { amount: 2, anonymous: true, sender: null }),
      support("bits", "s4", { amount: 100 }),
    ]);
    await live("twitch", false);
    await runUntil(T0 + GRACE_MS + MINUTE);
    const twitch = (await only()).summary.platforms.twitch;
    expect(twitch?.support).toEqual({
      events: { follow: 1, gift: 2, bits: 1 },
      amounts: { gift: 7, bits: 100 },
      money: {},
      anonymous: 1,
    });
    expect(twitch?.contributors).toEqual({ total: 1, seenBefore: 0 });
    expect(twitch?.peopleInChat).toBe(0);
  });

  it("counts a removed message one time when its removal comes again", async (): Promise<void> => {
    await live("twitch", true);
    const removal: IngestEvent = { kind: "delete", platform: "twitch", messageId: "m1", receivedAt: Date.now() };
    await deliver([chat("m1", "viewer-1"), chat("m2", "viewer-1"), removal]);
    // A YouTube page that comes again after a reconnect has the same removal, in a new delivery.
    await deliver([removal]);
    await deliver([removal, { ...removal, messageId: "m2" }]);
    await live("twitch", false);
    await runUntil(T0 + GRACE_MS + MINUTE);
    expect((await only()).summary.platforms.twitch).toMatchObject({ chatMessages: 2, removedMessages: 2 });
  });

  it("has no support counts for a connection that does not read support events", async (): Promise<void> => {
    await env.DB.prepare("UPDATE channel_connections SET support_events=0 WHERE id='conn-t'").run();
    await live("twitch", true);
    await deliver([chat("m1", "viewer-1"), support("follow", "s1")]);
    await live("twitch", false);
    await runUntil(T0 + GRACE_MS + MINUTE);
    const twitch = (await only()).summary.platforms.twitch;
    expect(twitch?.support).toBeNull();
    expect(twitch?.chatMessages).toBe(1);
  });

  it("counts the poll votes and the featured topics in the time of the session", async (): Promise<void> => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at) VALUES
          ('s-topic',?1,'owner','topic','Topic','[]',1), ('s-poll',?1,'owner','choice','Poll','["x","y"]',1)`,
      ).bind(page),
      env.DB.prepare(
        `INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES
          ('voter-a','A','a@x.test',1,1,1), ('voter-b','B','b@x.test',1,1,1), ('voter-c','C','c@x.test',1,1,1)`,
      ),
      // Two votes in the session, one before it.
      env.DB.prepare(
        `INSERT INTO entry_votes (entry_id,user_id,choice,voted_at) VALUES
          ('s-poll','voter-a',0,?1), ('s-poll','voter-b',1,?2), ('s-poll','voter-c',1,?3)`,
      ).bind(T0 + 2 * MINUTE, T0 + 12 * MINUTE, T0 - MINUTE),
      env.DB.prepare(
        "INSERT INTO stream_features (streamer_id,entry_id,featured_at) VALUES (?1,'s-topic',?2), (?1,'s-topic',?3)",
      ).bind(page, T0 + 3 * MINUTE, T0 + 4 * MINUTE),
    ]);
    await live("twitch", true);
    vi.setSystemTime(T0 + 20 * MINUTE);
    await live("twitch", false);
    await runUntil(T0 + 20 * MINUTE + GRACE_MS + MINUTE);
    const row: SessionRow = await only();
    expect(row.status).toBe("ended");
    expect(row.summary.page).toEqual({ pollVotes: 2, topicsFeatured: 1, authorsCredited: 1 });
    expect(row.timeline.votes.slice(0, 3)).toEqual([1, 0, 1]);
    expect(row.timeline.markers).toEqual([
      { at: T0 + 3 * MINUTE, kind: "topic" },
      { at: T0 + 4 * MINUTE, kind: "topic" },
    ]);
    const polls = await env.DB.prepare("SELECT entry_id,votes FROM stream_session_polls WHERE session_id=?")
      .bind(row.id)
      .all();
    expect(polls.results).toEqual([{ entry_id: "s-poll", votes: 2 }]);
    const topics = await env.DB.prepare(
      "SELECT entry_id,first_featured_at,times FROM stream_session_topics WHERE session_id=?",
    )
      .bind(row.id)
      .all();
    expect(topics.results).toEqual([{ entry_id: "s-topic", first_featured_at: T0 + 3 * MINUTE, times: 2 }]);
  });

  it("finds a returning contributor in the next session", async (): Promise<void> => {
    await live("twitch", true);
    await deliver([chat("m1", "viewer-1")]);
    await live("twitch", false);
    await runUntil(T0 + GRACE_MS + MINUTE);
    vi.setSystemTime(T0 + 60 * MINUTE);
    await live("twitch", true);
    await deliver([chat("m2", "viewer-1"), chat("m3", "viewer-2")]);
    await live("twitch", false);
    await runUntil(T0 + 60 * MINUTE + GRACE_MS + MINUTE);
    const [first, second] = await rows();
    expect(first.summary.historySince).toBeNull();
    expect(second.summary.historySince).toBe(T0);
    expect(second.summary.platforms.twitch?.contributors).toEqual({ total: 2, seenBefore: 1 });
  });

  it("starts a session at the start of a live stream of the schedule when chat comes", async (): Promise<void> => {
    await env.DB.prepare(
      `INSERT INTO stream_events (id,streamer_id,title,starts_at,duration_min,platform,url,tz,created_at,updated_at)
        VALUES ('e-live',?,'Scheduled',?,60,'twitch','https://www.twitch.tv/host','UTC',1,1)`,
    )
      .bind(page, T0 - 10 * MINUTE)
      .run();
    await deliver([chat("m1", "viewer-1")]);
    expect(await only()).toMatchObject({ started_by: "schedule", started_at: T0 - 10 * MINUTE, event_id: "e-live" });
    await runUntil(T0 + 50 * MINUTE + GRACE_MS + MINUTE);
    const row: SessionRow = await only();
    expect(row).toMatchObject({ status: "ended", ended_by: "schedule", ended_at: T0 + 50 * MINUTE });
    expect(row.summary.title).toBe("Scheduled");
    expect(row.summary.platforms.twitch?.chatMessages).toBe(1);
  });

  it("keeps a report that D1 refused in its outbox and writes it at a later alarm", async (): Promise<void> => {
    const faulty = faultyDatabase(database.db);
    env.DB = faulty.db;
    faulty.fail(/stream_sessions/);
    const error = vi.spyOn(console, "error").mockImplementation((): void => {});
    await live("twitch", true);
    expect(error).toHaveBeenCalledWith("stream_session_write_failed", { cause: "Error", attempts: 1 });
    expect(await rows()).toEqual([]);
    expect(tableRows("session_outbox")).toHaveLength(1);
    // Deliveries before the retry time do not try the write again.
    await deliver([chat("m1", "viewer-1")]);
    await deliver([chat("m2", "viewer-2")]);
    expect(tableRows("session_outbox").map((row) => row.attempts)).toEqual([1]);
    faulty.heal();
    await runUntil(T0 + WRITE_RETRY_MS + 1);
    expect((await only()).status).toBe("live");
    expect(tableRows("session_outbox")).toEqual([]);
  });

  it("keeps no name, platform user ID, or message of a person", async (): Promise<void> => {
    await live("twitch", true);
    await deliver([chat("m1", "viewer-secret-1"), support("gift", "s2", { amount: 5 })]);
    vi.setSystemTime(T0 + 6 * MINUTE);
    await runUntil(T0 + CHECKPOINT_MS + MINUTE);
    const stored = JSON.stringify([
      ...["session_kv", "session_counts", "session_people", "page_people", "session_outbox", "session_support"].map(
        tableRows,
      ),
      await rows(),
    ]);
    for (const value of ["viewer-secret-1", "supporter-id-9", "Name of", "Supporter Name", "hello"])
      expect(stored).not.toContain(value);
    expect(tableRows("session_people")).toHaveLength(2);
  });

  it("records the time between the last listener and the next one as an unwatched gap of YouTube", async (): Promise<void> => {
    await env.DB.prepare(
      `INSERT INTO channel_connections
        (id,streamer_id,platform,external_id,display_name,scopes,status,created_at,updated_at,support_events)
        VALUES ('conn-y',?,'youtube','111','Host','','active',1,1,1)`,
    )
      .bind(page)
      .run();
    const first: FakeSocket = await listen();
    await live("youtube", true);
    vi.setSystemTime(T0 + MINUTE);
    first.close();
    ingest.entry(page).room.webSocketClose(first as unknown as WebSocket);
    // A new listener comes before any alarm of the recorder.
    vi.setSystemTime(T0 + 3 * MINUTE);
    await listen();
    vi.setSystemTime(T0 + 4 * MINUTE);
    await live("youtube", false);
    await runUntil(T0 + 4 * MINUTE + GRACE_MS + MINUTE);
    const row: SessionRow = await only();
    // The poll of the test has no provider: its error is an outage, which this test does not check.
    const unwatched = row.timeline.gaps.filter((gap) => gap.reason === "unwatched");
    expect(unwatched).toEqual([{ platform: "youtube", reason: "unwatched", from: T0 + MINUTE, to: T0 + 3 * MINUTE }]);
    expect(row.summary.platforms.youtube?.atLeast).toBe(true);
  });

  it("forgets everything when the account goes away", async (): Promise<void> => {
    await live("twitch", true);
    await deliver([chat("m1", "viewer-1")]);
    expect((await post("close")).status).toBe(204);
    for (const table of ["session_kv", "session_people", "page_people", "session_outbox"])
      expect(tableRows(table), table).toEqual([]);
  });
});

describe("the session host", (): void => {
  function standalone(
    check: Mock<(platform: ActivityPlatform) => Promise<boolean | null>>,
    listening = true,
    db: D1Database = env.DB,
  ): {
    host: SessionHost;
    sql: SqlStorage;
  } {
    const storage = new RoomState({ toString: (): string => "standalone" }).storage;
    const sql = storage.sql as unknown as SqlStorage;
    const host = new SessionHost({
      sql,
      db,
      streamerId: (): string => page,
      schedule: (): Promise<void> => Promise.resolve(),
      listening: (): boolean => listening,
      check,
      written: (): Promise<void> => Promise.resolve(),
    });
    host.load();
    return { host, sql };
  }

  const event = (fields: Partial<ActivitySupport>): ActivityEvent => support("gift", "r1", { amount: 5, ...fields });

  it("ends a channel at its last activity when a check says that it is offline", async (): Promise<void> => {
    const check = vi.fn((): Promise<boolean | null> => Promise.resolve(false));
    const { host } = standalone(check);
    host.signal({ kind: "stream", platform: "twitch", live: true, receivedAt: T0 }, T0);
    host.receive(chat("m1", "viewer-1"), T0 + MINUTE);
    vi.setSystemTime(T0 + MINUTE + SILENCE_CHECK_MS);
    await host.alarm(Date.now());
    expect(check).toHaveBeenCalledWith("twitch");
    vi.setSystemTime(T0 + MINUTE + SILENCE_CHECK_MS + GRACE_MS);
    await host.alarm(Date.now());
    expect(await only()).toMatchObject({ status: "ended", ended_by: "provider", ended_at: T0 + MINUTE });
  });

  it("never counts a replay, a topic credit, a direct tip, or chat that is not live", (): void => {
    const { host, sql } = standalone(vi.fn((): Promise<boolean | null> => Promise.resolve(null)));
    host.signal({ kind: "stream", platform: "twitch", live: true, receivedAt: T0 }, T0);
    host.receive(event({ replay: true }), T0);
    host.receive({ ...chat("m1", "viewer-1"), live: false }, T0);
    host.receive(support("topic", "t1", { platform: "direct", id: "direct:t1" }), T0);
    // A direct tip is in the report from the tip ledger, apart from the support of the platforms.
    host.receive(support("tip", "x1", { platform: "direct", id: "direct:x1", amount: 5_000_000, currency: "USD" }), T0);
    expect(sql.exec("SELECT * FROM session_support").toArray()).toEqual([]);
    expect(sql.exec("SELECT * FROM session_people").toArray()).toEqual([]);
    host.receive(event({}), T0);
    expect(sql.exec("SELECT kind, events, amount FROM session_support").toArray()).toEqual([
      { kind: "gift", events: 1, amount: 5 },
    ]);
  });

  it("counts a support event one time in a session, also when it comes again much later", (): void => {
    const { host, sql } = standalone(vi.fn((): Promise<boolean | null> => Promise.resolve(null)));
    host.signal({ kind: "stream", platform: "twitch", live: true, receivedAt: T0 }, T0);
    host.receive(event({ sentAt: T0 + MINUTE }), T0 + MINUTE);
    // The ingest object forgot the ID after 15 minutes, so the event of a page that comes again reaches the recorder.
    host.receive(event({ sentAt: T0 + MINUTE }), T0 + 60 * MINUTE);
    host.receive(support("gift", "r2", { amount: 1 }), T0 + 60 * MINUTE);
    expect(sql.exec("SELECT kind, events, amount FROM session_support").toArray()).toEqual([
      { kind: "gift", events: 2, amount: 6 },
    ]);
    expect(sql.exec("SELECT sum(support) AS n FROM session_buckets").toArray()).toEqual([{ n: 2 }]);
  });

  it("does not count a support event from before the session; an event without a time counts", (): void => {
    const { host, sql } = standalone(vi.fn((): Promise<boolean | null> => Promise.resolve(null)));
    host.signal({ kind: "stream", platform: "twitch", live: true, receivedAt: T0 }, T0);
    // The first YouTube page after a connect can hold a Super Chat of an earlier stream.
    host.receive(event({ sentAt: T0 - 1 }), T0 + MINUTE);
    expect(sql.exec("SELECT * FROM session_support").toArray()).toEqual([]);
    expect(sql.exec("SELECT * FROM session_people").toArray()).toEqual([]);
    host.receive(support("gift", "r2", { amount: 2, sentAt: T0 }), T0 + MINUTE);
    host.receive(support("gift", "r3", { amount: 3 }), T0 + MINUTE);
    expect(sql.exec("SELECT kind, events, amount FROM session_support").toArray()).toEqual([
      { kind: "gift", events: 2, amount: 5 },
    ]);
  });

  it("clears the IDs of the counted support at the end of the session", async (): Promise<void> => {
    const { host, sql } = standalone(vi.fn((): Promise<boolean | null> => Promise.resolve(null)));
    host.signal({ kind: "stream", platform: "twitch", live: true, receivedAt: T0 }, T0);
    host.receive(event({}), T0);
    expect(sql.exec("SELECT id FROM session_support_ids").toArray()).toEqual([{ id: "twitch:r1" }]);
    host.signal({ kind: "stream", platform: "twitch", live: false, receivedAt: T0 + MINUTE }, T0 + MINUTE);
    vi.setSystemTime(T0 + MINUTE + GRACE_MS);
    await host.alarm(Date.now());
    expect(sql.exec("SELECT id FROM session_support_ids").toArray()).toEqual([]);
  });

  it("drops the person keys of a disconnected platform: its contributors are not available", async (): Promise<void> => {
    const { host, sql } = standalone(vi.fn((): Promise<boolean | null> => Promise.resolve(null)));
    host.signal({ kind: "stream", platform: "twitch", live: true, receivedAt: T0 }, T0);
    host.receive(chat("m1", "viewer-1"), T0);
    host.dropPlatform("twitch");
    expect(sql.exec("SELECT * FROM session_people").toArray()).toEqual([]);
    host.signal({ kind: "stream", platform: "twitch", live: false, receivedAt: T0 }, T0 + MINUTE);
    await host.alarm(T0 + MINUTE + GRACE_MS);
    const twitch = (await only()).summary.platforms.twitch;
    expect(twitch?.contributors).toBeNull();
    expect(twitch?.chatMessages).toBe(1);
  });

  it("marks the counts of a platform as low when the admission dropped its events", async (): Promise<void> => {
    const { host } = standalone(vi.fn((): Promise<boolean | null> => Promise.resolve(null)));
    host.signal({ kind: "stream", platform: "twitch", live: true, receivedAt: T0 }, T0);
    host.receive(chat("m1", "viewer-1"), T0);
    host.dropped([chat("m2", "viewer-2")], T0);
    host.signal({ kind: "stream", platform: "twitch", live: false, receivedAt: T0 }, T0 + MINUTE);
    await host.alarm(T0 + MINUTE + GRACE_MS);
    expect((await only()).summary.platforms.twitch?.atLeast).toBe(true);
  });

  const none = (): Mock<(platform: ActivityPlatform) => Promise<boolean | null>> =>
    vi.fn((): Promise<boolean | null> => Promise.resolve(null));

  it("records an outage of a connection as a gap: the counts are then at least this many", async (): Promise<void> => {
    const { host } = standalone(none());
    host.signal({ kind: "stream", platform: "twitch", live: true, receivedAt: T0 }, T0);
    host.receive({ kind: "status", platform: "twitch", status: "error" }, T0 + 2 * MINUTE);
    host.receive({ kind: "status", platform: "twitch", status: "active" }, T0 + 5 * MINUTE);
    host.signal({ kind: "stream", platform: "twitch", live: false, receivedAt: T0 }, T0 + 6 * MINUTE);
    await host.alarm(T0 + 6 * MINUTE + GRACE_MS);
    const row: SessionRow = await only();
    expect(row.timeline.gaps).toEqual([
      { platform: "twitch", reason: "outage", from: T0 + 2 * MINUTE, to: T0 + 5 * MINUTE },
    ]);
    expect(row.summary.platforms.twitch?.atLeast).toBe(true);
  });

  it("records the time without a consumer as an unwatched gap of YouTube", async (): Promise<void> => {
    const { host } = standalone(none(), false);
    host.signal({ kind: "stream", platform: "youtube", live: true, receivedAt: T0 }, T0);
    await host.alarm(T0 + MINUTE);
    host.signal({ kind: "stream", platform: "youtube", live: false, receivedAt: T0 }, T0 + 2 * MINUTE);
    await host.alarm(T0 + 2 * MINUTE + GRACE_MS);
    const gaps = (await only()).timeline.gaps;
    expect(gaps).toEqual([{ platform: "youtube", reason: "unwatched", from: T0 + MINUTE, to: T0 + 2 * MINUTE }]);
  });

  it("drops a write that failed at each attempt, so the next write goes", async (): Promise<void> => {
    const faulty = faultyDatabase(database.db);
    const error = vi.spyOn(console, "error").mockImplementation((): void => {});
    const { host, sql } = standalone(none(), true, faulty.db);
    host.signal({ kind: "stream", platform: "twitch", live: true, receivedAt: T0 }, T0);
    faulty.fail(/stream_sessions/);
    await host.flush();
    expect(sql.exec("SELECT attempts FROM session_outbox").toArray()).toEqual([{ attempts: 1 }]);
    sql.exec("UPDATE session_outbox SET attempts = ?", MAX_WRITE_ATTEMPTS - 1);
    // Before its retry time, the write waits.
    await host.flush();
    expect(sql.exec("SELECT attempts FROM session_outbox").toArray()).toEqual([{ attempts: MAX_WRITE_ATTEMPTS - 1 }]);
    vi.setSystemTime(T0 + WRITE_RETRY_MS);
    await host.flush();
    expect(error).toHaveBeenCalledWith("stream_session_write_dropped");
    expect(sql.exec("SELECT * FROM session_outbox").toArray()).toEqual([]);
    faulty.heal();
    host.signal({ kind: "stream", platform: "twitch", live: false, receivedAt: T0 }, T0 + MINUTE);
    await host.alarm(T0 + MINUTE + GRACE_MS);
    expect((await only()).status).toBe("ended");
  });

  it("takes the live state and video of YouTube only while a poll can read them", async (): Promise<void> => {
    const active: Connection = {
      id: "conn-y",
      externalId: "UC1",
      status: "active",
      code: null,
      lastEventAt: null,
      suspended: false,
      support: true,
    };
    let connection: Connection = active;
    let listening = true;
    const poller = new YoutubePoller({
      env,
      storage: {
        get: vi.fn(<T>(): Promise<T> => Promise.resolve({ live: true, liveChatId: "chat", videoId: "abcdefghijk" } as T)),
        put: vi.fn((): Promise<void> => Promise.resolve()),
      } as unknown as Pick<DurableObjectStorage, "get" | "put">,
      streamerId: (): string => page,
      listening: (): boolean => listening,
      connection: (): Promise<Connection | null> => Promise.resolve(connection),
      setStatus: vi.fn((): Promise<void> => Promise.resolve()),
      freshTokens: vi.fn(() => Promise.reject(new Error("unused"))),
      generation: (): number => 0,
      schedule: vi.fn((): Promise<void> => Promise.resolve()),
      touch: vi.fn((): Promise<void> => Promise.resolve()),
      alertsReady: vi.fn((): Promise<boolean> => Promise.resolve(true)),
      ingest: vi.fn(),
    });
    expect(await poller.liveNow()).toBe(true);
    expect(await poller.liveVideoId()).toBe("abcdefghijk");
    // A revoked authorization stops the poll: its last live state and broadcast are old.
    connection = { ...active, status: "needs_reauth" };
    expect(await poller.liveNow()).toBeNull();
    expect(await poller.liveVideoId()).toBeNull();
    connection = active;
    listening = false;
    expect(await poller.liveNow()).toBeNull();
    expect(await poller.liveVideoId()).toBeNull();
  });

  it("keeps the money of the 16 currencies with the most events, and says at least for the others", async (): Promise<void> => {
    const { host } = standalone(none());
    host.signal({ kind: "stream", platform: "youtube", live: true, receivedAt: T0 }, T0);
    const codes = [
      "USD",
      "EUR",
      "GBP",
      "JPY",
      "CAD",
      "AUD",
      "CHF",
      "SEK",
      "NOK",
      "DKK",
      "PLN",
      "CZK",
      "HUF",
      "BRL",
      "MXN",
      "INR",
      "KRW",
    ];
    const chats = (currency: string, index: number): ActivitySupport =>
      support("super_chat", `y${currency}${index}`, {
        platform: "youtube",
        id: `youtube:${currency}${index}`,
        currency,
        amount: 1_000_000,
      });
    for (const currency of codes) host.receive(chats(currency, 0), T0);
    host.receive(chats("USD", 1), T0);
    host.signal({ kind: "stream", platform: "youtube", live: false, receivedAt: T0 }, T0 + MINUTE);
    await host.alarm(T0 + MINUTE + GRACE_MS);
    const youtube = (await only()).summary.platforms.youtube;
    expect(Object.keys(youtube?.support?.money ?? {})).toHaveLength(16);
    expect(youtube?.support?.money.USD).toBe(2_000_000);
    expect(youtube?.support?.events.super_chat).toBe(18);
    expect(youtube?.atLeast).toBe(true);
  });
});
