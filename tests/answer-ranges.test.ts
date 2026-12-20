import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../app/env";
import { DEFAULT_LAYERS, mergeLayers, type OverlayLayers, type TopicItem } from "../app/lib/overlay-layers";
import { closeLostRanges, syncAnswerRanges, wantedRanges } from "../app/server/answer-ranges.server";
import { getOverlayData, getOverlayState, refreshCardTranslation } from "../app/server/overlay.server";
import { sha256 } from "../app/server/translation.server";
import type {
  AnswerRange,
  CommentAnswer,
  DiscussionSnapshot,
  Entry,
  OverlayComment,
  OverlayData,
  OverlayState,
} from "../app/types";
import { apiCaller } from "./helpers/api";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

// The automatic time ranges of the replies on stream: the state of the topic card and of the stream decides them.

const origin = "https://ranges.example.test";
const secret = "test-only-secret-7a9c1e3b5d7f9a1c3e5b7d9f1a3c5e7b";
const page = "40000000-0000-4000-8000-000000000001";
const otherPage = "40000000-0000-4000-8000-000000000002";
const topic = "40000000-0000-4000-8000-000000000003";
const secondTopic = "40000000-0000-4000-8000-000000000004";
const otherTopic = "40000000-0000-4000-8000-000000000005";
const first = "40000000-0000-4000-8000-000000000011";
const second = "40000000-0000-4000-8000-000000000012";
const reply = "40000000-0000-4000-8000-000000000013";
const elsewhere = "40000000-0000-4000-8000-000000000014";
const users = ["owner", "author", "rival"];
const minute = 60_000;
const cell = { c: 0, r: 0, w: 8, h: 4 };

interface RangeRow {
  id: string;
  entry_id: string;
  comment_id: string | null;
  source: string;
  started_at: number;
  ended_at: number | null;
  ended_by: string | null;
  session_id: string | null;
  event_id: string | null;
  title: string | null;
  links: string;
}

interface LinkRow {
  platform: string;
  offset: number;
  end: number | null;
}

let database: TestDatabase;
let env: AppEnv;
let roomCalls: string[];
const { call } = apiCaller(() => env, origin, secret);

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
});
afterAll(async (): Promise<void> => database.dispose());
beforeEach(async (): Promise<void> => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  roomCalls = [];
  env = {
    DB: database.db,
    IMAGES: database.bucket,
    POLL_ROOMS: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (url: string): Promise<Response> => {
          roomCalls.push(new URL(url).pathname);
          return Promise.resolve(new Response(null, { status: 204 }));
        },
      }),
    } as unknown as DurableObjectNamespace,
    APP_ORIGIN: origin,
    BETTER_AUTH_SECRET: secret,
  } as AppEnv;
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare("DELETE FROM app_rate_limits"),
    env.DB.prepare(
      `INSERT INTO user (id,name,email,email_verified,created_at,updated_at)
        SELECT value, value, value||'@example.test', 1, ?1, ?1 FROM json_each(?2)`,
    ).bind(now, JSON.stringify(users)),
    env.DB.prepare(
      `INSERT INTO session (id,token,user_id,expires_at,created_at,updated_at)
        SELECT 's-'||value, value||'-session-token', value, ?1, ?2, ?2 FROM json_each(?3)`,
    ).bind(now + 86_400_000, now, JSON.stringify(users)),
    env.DB.prepare(
      "INSERT INTO streamers (id,owner_id,handle,name) VALUES (?,'owner','owner_page','Owner'),(?,'rival','rival_page','Rival')",
    ).bind(page, otherPage),
    env.DB.prepare(
      `INSERT INTO entries (id,streamer_id,author_id,kind,title,created_at) VALUES (?1,?4,'owner','topic','Topic',1),
        (?2,?4,'owner','topic','Second topic',2),(?3,?5,'rival','topic','Rival topic',1)`,
    ).bind(topic, secondTopic, otherTopic, page, otherPage),
    env.DB.prepare(
      `INSERT INTO entry_comments (id,entry_id,author_id,text,created_at,parent_id) VALUES
        (?1,?5,'author','Привет, когда следующий стрим?',1000,NULL),(?2,?5,'author','Second question',2000,NULL),
        (?3,?5,'author','A reply',3000,?1),(?4,?6,'author','Of the second topic',1000,NULL)`,
    ).bind(first, second, reply, elsewhere, topic, secondTopic),
  ]);
});

/** A clock that moves one second with each read, so each range has its own start and end. */
function ticking(): void {
  let at: number = Date.now();
  vi.spyOn(Date, "now").mockImplementation((): number => {
    at += 1000;
    return at;
  });
}

/** A stream of the schedule that is live now, on YouTube. */
async function seedLiveEvent(startedAgo: number = 30 * minute): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO stream_events (id,streamer_id,title,notes,starts_at,duration_min,platform,url,tz,created_at,updated_at)
      VALUES (?,?,'Friday stream','',?,120,'youtube','https://www.youtube.com/watch?v=abc123','UTC',1,1)`,
  )
    .bind(id, page, Date.now() - startedAgo)
    .run();
  return id;
}

/** A live stream session of the page. Each platform of `since` is live from that many milliseconds ago. */
async function seedSession(since: Partial<Record<"twitch" | "youtube" | "kick", number>> = {}): Promise<string> {
  const id = crypto.randomUUID();
  const now = Date.now();
  const intervals = Object.entries(since).map(([platform, ago]) => ({
    platform,
    from: now - ago,
    to: now,
    endedBy: "provider",
  }));
  const start = now - 60 * minute;
  const timeline = { v: 1, bucketMs: 300_000, start, chat: {}, support: {}, votes: [], intervals, gaps: [], markers: [] };
  await env.DB.prepare(
    `INSERT INTO stream_sessions (id,streamer_id,status,started_at,started_by,title,summary,timeline,created_at,updated_at)
      VALUES (?,?,'live',?,'twitch','Session title','{}',?,?,?)`,
  )
    .bind(id, page, start, JSON.stringify(timeline), start, now)
    .run();
  return id;
}

async function endSession(id: string, at: number): Promise<void> {
  await env.DB.prepare("UPDATE stream_sessions SET status='ended',ended_at=?2,ended_by='provider' WHERE id=?1")
    .bind(id, at)
    .run();
}

/** A change of the topic layer from Streamer tools. */
async function card(item: Partial<TopicItem>, cells: boolean = false): Promise<Response> {
  const body = { action: "layers", items: { topic: item }, ...(cells ? { cells: { horizontal: { topic: cell } } } : {}) };
  return call("POST", "overlay", { user: "owner", body });
}

async function show(item: Partial<TopicItem>, cells: boolean = false): Promise<TopicItem> {
  const response = await card(item, cells);
  expect(response.status, JSON.stringify(item)).toBe(200);
  return (await response.json<{ overlay: OverlayState }>()).overlay.layers.items.topic;
}

/** The topic layer on the grid with the topic. */
async function feature(ref: string = topic): Promise<TopicItem> {
  return show({ ref, enabled: true }, true);
}

async function ranges(): Promise<(Omit<RangeRow, "links"> & { links: LinkRow[] })[]> {
  const { results } = await env.DB.prepare(
    `SELECT r.id,r.entry_id,r.comment_id,r.source,r.started_at,r.ended_at,r.ended_by,r.session_id,r.event_id,r.title,
        (SELECT json_group_array(json_object('platform',l.platform,'offset',l.offset_s,'end',l.end_offset_s))
          FROM answer_range_links l WHERE l.range_id=r.id) AS links
      FROM answer_ranges r WHERE r.streamer_id=? ORDER BY r.started_at, r.comment_id IS NOT NULL, r.id`,
  )
    .bind(page)
    .all<RangeRow>();
  return results.map((row: RangeRow) => ({ ...row, links: JSON.parse(row.links) as LinkRow[] }));
}

/** Each range as "topic|comment name: open|reason". */
async function summary(): Promise<string[]> {
  const names: Record<string, string> = { [first]: "first", [second]: "second" };
  return (await ranges()).map((row): string => {
    const what: string = row.comment_id === null ? (row.entry_id === topic ? "topic" : "second topic") : names[row.comment_id];
    return `${what}: ${row.ended_by ?? "open"}`;
  });
}

describe("the ranges that the topic card asks for", (): void => {
  const layers = (item: Partial<TopicItem>, placed: boolean = true): OverlayLayers =>
    mergeLayers(DEFAULT_LAYERS, {
      items: { topic: item },
      cells: placed ? { vertical: { topic: { c: 0, r: 0, w: 8, h: 4 } } } : {},
    });

  it("asks for nothing without a topic on stream", (): void => {
    expect(wantedRanges(DEFAULT_LAYERS)).toEqual([]);
    expect(wantedRanges(layers({ ref: null }))).toEqual([]);
    expect(wantedRanges(layers({ ref: topic }, false))).toEqual([]);
    expect(wantedRanges(layers({ ref: topic, enabled: false }))).toEqual([]);
  });

  it("asks for the range of the topic, and of the comment on the card", (): void => {
    expect(wantedRanges(layers({ ref: topic }))).toEqual([{ entryId: topic, commentId: null }]);
    expect(wantedRanges(layers({ ref: topic, comment: first }))).toEqual([
      { entryId: topic, commentId: null },
      { entryId: topic, commentId: first },
    ]);
  });

  it("keeps the range of the topic after 'Stop replying' on a comment, and none after it on the topic", (): void => {
    expect(wantedRanges(layers({ ref: topic, comment: first, replying: false }))).toEqual([
      { entryId: topic, commentId: null },
    ]);
    expect(wantedRanges(layers({ ref: topic, replying: false }))).toEqual([]);
  });
});

describe("automatic ranges on a live stream", (): void => {
  it("records nothing while the stream is not live", async (): Promise<void> => {
    await feature();
    await show({ comment: first });
    expect(await ranges()).toEqual([]);
    expect(await syncAnswerRanges(env, page, Date.now(), "stream")).toBe(false);
    expect(await ranges()).toEqual([]);
  });

  it("starts the range of the topic when its card shows on a live stream, with a link for the live platform", async (): Promise<void> => {
    const event = await seedLiveEvent(30 * minute);
    await feature();
    const [range] = await ranges();
    expect(await ranges()).toHaveLength(1);
    expect(range).toMatchObject({
      entry_id: topic,
      comment_id: null,
      source: "auto",
      ended_at: null,
      ended_by: null,
      session_id: null,
      event_id: event,
      title: "Friday stream",
    });
    expect(range.links).toHaveLength(1);
    expect(range.links[0].platform).toBe("youtube");
    expect(range.links[0].offset).toBeGreaterThanOrEqual(1800);
    expect(range.links[0].offset).toBeLessThan(1810);
    expect(range.links[0].end).toBeNull();
  });

  it("records nothing for a topic layer that is off stream, and starts when it shows", async (): Promise<void> => {
    await seedLiveEvent();
    await show({ ref: topic, enabled: true });
    expect(await ranges()).toEqual([]);
    await show({ enabled: false }, true);
    expect(await ranges()).toEqual([]);
    await show({ enabled: true });
    expect(await summary()).toEqual(["topic: open"]);
  });

  it("gives each comment its own range inside the range of the topic", async (): Promise<void> => {
    ticking();
    await seedLiveEvent();
    await feature();
    await show({ comment: first });
    expect(await summary()).toEqual(["topic: open", "first: open"]);
    await show({ comment: second });
    expect(await summary()).toEqual(["topic: open", "first: next", "second: open"]);
    // Back to the topic: the comment ends, the topic goes on.
    await show({ comment: null });
    expect(await summary()).toEqual(["topic: open", "first: next", "second: next"]);
    const [whole, one, two] = await ranges();
    expect(one.started_at).toBeGreaterThan(whole.started_at);
    expect(one.ended_at).toBe(two.started_at);
    expect(one.links[0].end).toBeGreaterThanOrEqual(one.links[0].offset);
    expect(two.ended_at).toBeGreaterThan(two.started_at);
  });

  it("keeps several ranges of one comment: 'Stop replying' ends one, 'Start replying again' adds one", async (): Promise<void> => {
    ticking();
    await seedLiveEvent();
    await feature();
    await show({ comment: first });
    expect((await show({ replying: false })).replying).toBe(false);
    expect(await summary()).toEqual(["topic: open", "first: manual"]);
    await show({ replying: true });
    expect(await summary()).toEqual(["topic: open", "first: manual", "first: open"]);
    await show({ replying: false });
    expect(await summary()).toEqual(["topic: open", "first: manual", "first: manual"]);
    // The same comment again changes nothing: only a new comment, or the switch, starts a reply.
    await show({ comment: first });
    expect(await summary()).toEqual(["topic: open", "first: manual", "first: manual"]);
  });

  it("ends the range of the topic at 'Stop replying' while the card shows the topic itself", async (): Promise<void> => {
    ticking();
    await seedLiveEvent();
    await feature();
    await show({ replying: false });
    expect(await summary()).toEqual(["topic: manual"]);
    await show({ replying: true });
    expect(await summary()).toEqual(["topic: manual", "topic: open"]);
  });

  it("ends the ranges at another topic, and starts the range of that topic", async (): Promise<void> => {
    ticking();
    await seedLiveEvent();
    await feature();
    await show({ comment: first });
    const next = await show({ ref: secondTopic });
    expect(next).toMatchObject({ ref: secondTopic, comment: null, replying: true });
    expect(await summary()).toEqual(["topic: topic", "first: topic", "second topic: open"]);
  });

  it("ends the ranges at 'Take off air', and starts new ranges when the card shows again", async (): Promise<void> => {
    ticking();
    await seedLiveEvent();
    await feature();
    await show({ comment: first });
    await show({ replying: false });
    await show({ enabled: false });
    expect(await summary()).toEqual(["topic: off", "first: manual"]);
    // The card shows again with its comment: a new reply starts.
    expect(await show({ enabled: true })).toMatchObject({ comment: first, replying: true });
    expect(await summary()).toEqual(["topic: off", "first: manual", "topic: open", "first: open"]);
    // A layout without the topic layer also takes the card off stream.
    await call("POST", "overlay", { user: "owner", body: { action: "layers", cells: { horizontal: { topic: null } } } });
    expect(await summary()).toEqual(["topic: off", "first: manual", "topic: off", "first: off"]);
  });

  it("changes nothing in a second run, and in two runs at the same time", async (): Promise<void> => {
    await seedLiveEvent();
    await feature();
    await show({ comment: first });
    const before = await ranges();
    expect(await syncAnswerRanges(env, page, Date.now(), "change")).toBe(false);
    expect(await syncAnswerRanges(env, page, Date.now(), "stream")).toBe(false);
    expect(await ranges()).toEqual(before);
    // Two runs that both find no range in progress: the guards of the statements keep one range of each kind.
    await env.DB.prepare("DELETE FROM answer_ranges").run();
    const runs = await Promise.all([
      syncAnswerRanges(env, page, Date.now(), "stream"),
      syncAnswerRanges(env, page, Date.now(), "stream"),
    ]);
    expect(runs).toEqual([true, true]);
    expect(await summary()).toEqual(["topic: open", "first: open"]);
  });

  it("does not read the live state for a change that keeps the ranges", async (): Promise<void> => {
    await seedLiveEvent();
    await feature();
    // The stream of the schedule goes away. A change of another layer does not end the range.
    await env.DB.prepare("DELETE FROM stream_events").run();
    await call("POST", "overlay", { user: "owner", body: { action: "layers", chat: { hideCommands: false } } });
    await show({ qr: true });
    expect(await summary()).toEqual(["topic: open"]);
    // A change of the card finds that the stream ended.
    await show({ comment: first });
    expect(await summary()).toEqual(["topic: stream"]);
  });
});

describe("the start and the end of a stream", (): void => {
  it("starts the ranges of a card that is on stream when the stream session starts", async (): Promise<void> => {
    await feature();
    await show({ comment: first });
    expect(await ranges()).toEqual([]);
    const session = await seedSession({ twitch: 20 * minute, kick: 10 * minute });
    expect(await syncAnswerRanges(env, page, Date.now(), "stream")).toBe(true);
    const all = await ranges();
    expect(await summary()).toEqual(["topic: open", "first: open"]);
    // The session has no address of a platform, so the ranges have no link: they are still recorded.
    for (const range of all) expect(range).toMatchObject({ session_id: session, title: "Session title", links: [] });
  });

  it("starts the range of a stream that is only on the schedule when Live asks at its start", async (): Promise<void> => {
    // The stream starts in ten minutes. No connected channel: no stream session starts its ranges.
    const event = await seedLiveEvent(-10 * minute);
    await feature();
    expect((await call("POST", "overlay/ranges", { user: "owner", body: {} })).status).toBe(200);
    expect(await ranges()).toEqual([]);
    roomCalls = [];
    const start: number = Date.now() + 10 * minute;
    // The clock is at the start of the stream, and it moves.
    const real: number = Date.now();
    const clock = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation((): number => start + 1000 + (clock() - real));
    const response = await call("POST", "overlay/ranges", { user: "owner", body: {} });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    const [range, ...more] = await ranges();
    expect(more).toEqual([]);
    expect(range).toMatchObject({ entry_id: topic, comment_id: null, ended_at: null, session_id: null, event_id: event });
    expect(range.links).toHaveLength(1);
    expect(range.links[0]).toMatchObject({ platform: "youtube", end: null });
    // The time code is the time from the scheduled start.
    expect(range.links[0].offset).toBeLessThan(10);
    // The pages of the owner load the new state of the reply.
    expect(roomCalls).toEqual(["/overlay"]);
    // A second request changes nothing.
    await call("POST", "overlay/ranges", { user: "owner", body: {} });
    expect(await ranges()).toHaveLength(1);
  });

  it("starts a new range when another stream of the schedule starts with the card on stream", async (): Promise<void> => {
    const earlier = await seedLiveEvent(30 * minute);
    await feature();
    await show({ comment: first });
    // The earlier stream ended 10 minutes ago by the schedule, and the next one is live. Nothing ended the ranges.
    const ends = (await ranges())[0].started_at + 10 * minute;
    await env.DB.prepare("UPDATE stream_events SET starts_at=?2-duration_min*60000 WHERE id=?1").bind(earlier, ends).run();
    const now = ends + 10 * minute;
    const next = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO stream_events (id,streamer_id,title,notes,starts_at,duration_min,platform,url,tz,created_at,updated_at)
        VALUES (?,?,'Next stream','',?,120,'youtube','https://www.youtube.com/watch?v=next456','UTC',1,1)`,
    )
      .bind(next, page, now - minute)
      .run();
    await syncAnswerRanges(env, page, now, "stream");
    const all = await ranges();
    const old = all.filter((range) => range.event_id === earlier);
    const fresh = all.filter((range) => range.event_id === next);
    expect(old).toHaveLength(2);
    for (const range of old) expect(range).toMatchObject({ ended_at: ends, ended_by: "stream" });
    expect(fresh).toHaveLength(2);
    for (const range of fresh) {
      expect(range).toMatchObject({ started_at: now, ended_at: null });
      expect(range.links[0]).toMatchObject({ platform: "youtube", offset: 60 });
    }
    // A second run changes nothing.
    expect(await syncAnswerRanges(env, page, now, "stream")).toBe(false);
  });

  it("takes the request of Live only from the owner of a page, with an empty body", async (): Promise<void> => {
    await seedLiveEvent();
    await show({ ref: topic, enabled: true }, true);
    await env.DB.prepare("DELETE FROM answer_ranges").run();
    expect((await call("POST", "overlay/ranges", { body: {} })).status).toBe(401);
    expect((await call("POST", "overlay/ranges", { user: "author", body: {} })).status).toBe(404);
    expect((await call("POST", "overlay/ranges", { user: "owner", body: { page: otherPage } })).status).toBe(400);
    // The owner of another page changes only the ranges of that page.
    expect((await call("POST", "overlay/ranges", { user: "rival", body: {} })).status).toBe(200);
    expect(await ranges()).toEqual([]);
    // Keep the quota exhausted even if SQLite rolls into the next minute before the request.
    await env.DB.prepare(
      "UPDATE app_rate_limits SET count=60, window_start=(CAST(strftime('%s','now') AS INTEGER)/60+1)*60000 WHERE key='write:owner'",
    ).run();
    expect((await call("POST", "overlay/ranges", { user: "owner", body: {} })).status).toBe(429);
    expect(await ranges()).toEqual([]);
  });

  it("ends each range at the end of its stream session, also when the server learns of it later", async (): Promise<void> => {
    const session = await seedSession();
    await feature();
    await show({ comment: first });
    const started = (await ranges())[0].started_at;
    const ended = started + 5 * minute;
    await endSession(session, ended);
    expect(await syncAnswerRanges(env, page, ended + 20 * minute, "stream")).toBe(true);
    for (const range of await ranges()) expect(range).toMatchObject({ ended_at: ended, ended_by: "stream" });
    // The card still shows the comment. Nothing starts while no stream is live.
    expect(await syncAnswerRanges(env, page, ended + 30 * minute, "change")).toBe(false);
    expect(await ranges()).toHaveLength(2);
  });

  it("ends the ranges when the session of a scheduled stream ends before the scheduled end", async (): Promise<void> => {
    const event = await seedLiveEvent();
    const session = await seedSession({ youtube: 20 * minute });
    await env.DB.prepare("UPDATE stream_sessions SET event_id=?2 WHERE id=?1").bind(session, event).run();
    await feature();
    const started = (await ranges())[0].started_at;
    const ended = started + 5 * minute;
    await endSession(session, ended);
    // The schedule still has an hour of this stream, and the broadcast is over.
    expect(await syncAnswerRanges(env, page, ended + minute, "stream")).toBe(true);
    expect(await ranges()).toMatchObject([{ ended_at: ended, ended_by: "stream" }]);
    expect(await syncAnswerRanges(env, page, ended + 2 * minute, "stream")).toBe(false);
  });

  it("never ends a range before its start", async (): Promise<void> => {
    const session = await seedSession();
    await feature();
    const [range] = await ranges();
    await endSession(session, range.started_at - minute);
    await syncAnswerRanges(env, page, Date.now(), "stream");
    expect((await ranges())[0]).toMatchObject({ ended_at: range.started_at, ended_by: "stream" });
  });

  it("sets the end time code of each link at the end of the range", async (): Promise<void> => {
    await seedLiveEvent(30 * minute);
    await feature();
    const [range] = await ranges();
    await env.DB.prepare("DELETE FROM stream_events").run();
    await syncAnswerRanges(env, page, range.started_at + 3 * minute, "stream");
    const [done] = await ranges();
    expect(done.ended_at).toBe(range.started_at + 3 * minute);
    expect(done.links[0].end).toBe(done.links[0].offset + 180);
  });

  it("ends the ranges that no session ended in the hourly job", async (): Promise<void> => {
    const event = await seedLiveEvent(30 * minute);
    await feature();
    await show({ comment: first });
    // A live stream: the job changes nothing.
    await closeLostRanges(env, Date.now());
    expect(await summary()).toEqual(["topic: open", "first: open"]);
    // The stream of the schedule ended 10 minutes ago. The ranges take its scheduled end.
    const started = (await ranges())[0].started_at;
    const ends = started + 10 * minute;
    await env.DB.prepare("UPDATE stream_events SET starts_at=?2-duration_min*60000 WHERE id=?1").bind(event, ends).run();
    roomCalls = [];
    await closeLostRanges(env, ends + 10 * minute);
    for (const range of await ranges()) expect(range).toMatchObject({ ended_at: ends, ended_by: "stream" });
    // The pages of the owner load the new state.
    expect(roomCalls).toEqual(["/overlay"]);
    // A session without an end is a session that the server lost.
    await env.DB.prepare("DELETE FROM answer_ranges").run();
    await env.DB.prepare("DELETE FROM stream_events").run();
    await seedSession();
    await syncAnswerRanges(env, page, Date.now(), "stream");
    expect(await summary()).toEqual(["topic: open", "first: open"]);
    await env.DB.prepare("UPDATE stream_sessions SET updated_at=updated_at-?").bind(60 * minute).run();
    await closeLostRanges(env, Date.now());
    expect(await summary()).toEqual(["topic: lost", "first: lost"]);
  });

  it("keeps the pages apart", async (): Promise<void> => {
    await seedLiveEvent();
    await feature();
    await env.DB.prepare(
      "INSERT INTO answer_ranges (id,streamer_id,entry_id,source,started_at) VALUES ('theirs',?,?,'auto',1)",
    )
      .bind(otherPage, otherTopic)
      .run();
    await show({ enabled: false });
    expect(await summary()).toEqual(["topic: off"]);
    const theirs = await env.DB.prepare("SELECT ended_at FROM answer_ranges WHERE id='theirs'").first();
    expect(theirs).toEqual({ ended_at: null });
    // The page of the rival shows no topic and has no live stream: the job ends its range.
    await closeLostRanges(env, Date.now());
    expect(await env.DB.prepare("SELECT ended_by FROM answer_ranges WHERE id='theirs'").first()).toEqual({
      ended_by: "stream",
    });
  });
});

describe("the links of a live YouTube broadcast", (): void => {
  /** The ingest object of the page, which reads the chat of the YouTube broadcast `videoId`, or of none. */
  function ingest(videoId: () => string | null): string[] {
    const paths: string[] = [];
    env.CHANNEL_INGEST = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (url: string): Promise<Response> => {
          paths.push(new URL(url).pathname);
          return Promise.resolve(Response.json({ videoId: videoId() }));
        },
      }),
    } as unknown as DurableObjectNamespace;
    return paths;
  }

  /** A stream of the schedule on Twitch only, live for 30 minutes: the schedule has no YouTube address. */
  async function seedTwitchEvent(): Promise<string> {
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO stream_events (id,streamer_id,title,notes,starts_at,duration_min,platform,url,tz,created_at,updated_at)
        VALUES (?,?,'Friday talk','',?,120,'twitch','https://www.twitch.tv/owner','UTC',1,1)`,
    )
      .bind(id, page, Date.now() - 30 * minute)
      .run();
    return id;
  }

  async function urls(): Promise<string[]> {
    const { results } = await env.DB.prepare("SELECT url FROM answer_range_links ORDER BY platform").all<{
      url: string;
    }>();
    return results.map((row: { url: string }): string => row.url);
  }

  it("links to the broadcast whose chat the server reads, also when the schedule has no YouTube address", async (): Promise<void> => {
    const paths = ingest((): string => "dQw4w9WgXcQ");
    const event = await seedTwitchEvent();
    const session = await seedSession({ twitch: 20 * minute, youtube: 20 * minute });
    await env.DB.prepare("UPDATE stream_sessions SET event_id=? WHERE id=?").bind(event, session).run();
    await feature();
    const [range] = await ranges();
    expect(range.links.map((link: LinkRow): string => link.platform).sort()).toEqual(["twitch", "youtube"]);
    expect(await urls()).toEqual(["https://www.twitch.tv/owner", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"]);
    // The YouTube time code counts from the scheduled start, as for an address of the schedule.
    const youtube = range.links.find((link: LinkRow): boolean => link.platform === "youtube");
    expect(youtube?.offset).toBeGreaterThanOrEqual(1800);
    expect(paths).toContain("/live-video");
  });

  it("gives a range in progress the link of a platform that the server learns of later", async (): Promise<void> => {
    let video: string | null = null;
    ingest((): string | null => video);
    const event = await seedTwitchEvent();
    const session = await seedSession({ twitch: 20 * minute, youtube: 20 * minute });
    await env.DB.prepare("UPDATE stream_sessions SET event_id=? WHERE id=?").bind(event, session).run();
    await feature();
    expect((await ranges())[0].links.map((link: LinkRow): string => link.platform)).toEqual(["twitch"]);
    video = "dQw4w9WgXcQ";
    expect(await syncAnswerRanges(env, page, Date.now(), "stream")).toBe(true);
    const [range, ...more] = await ranges();
    expect(more).toEqual([]);
    expect(range.ended_at).toBeNull();
    expect(await urls()).toEqual(["https://www.twitch.tv/owner", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"]);
    // The new link starts where the range started on YouTube.
    const youtube = range.links.find((link: LinkRow): boolean => link.platform === "youtube");
    expect(youtube?.offset).toBeGreaterThanOrEqual(1800);
    expect(youtube?.offset).toBeLessThan(1810);
    expect(youtube?.end).toBeNull();
    // A second run changes nothing.
    expect(await syncAnswerRanges(env, page, Date.now(), "stream")).toBe(false);
  });

  it("keeps the schedule address when the ingest object cannot answer", async (): Promise<void> => {
    env.CHANNEL_INGEST = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: (): Promise<Response> => Promise.resolve(new Response(null, { status: 500 })) }),
    } as unknown as DurableObjectNamespace;
    const warn = vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    await seedLiveEvent(30 * minute);
    await feature();
    expect(await urls()).toEqual(["https://www.youtube.com/watch?v=abc123"]);
    expect(warn).toHaveBeenCalledWith("answer_live_read_failed", { platform: "youtube", cause: "Error" });
  });
});

describe("the comment on the topic card", (): void => {
  it("takes only a top-level comment of the topic of the card that is not removed", async (): Promise<void> => {
    await feature();
    for (const comment of [reply, elsewhere, crypto.randomUUID()])
      expect((await card({ comment })).status, comment).toBe(404);
    expect((await card({ comment: "c1" })).status).toBe(400);
    // The comment must be of the topic that the same change selects.
    expect((await card({ ref: secondTopic, comment: first })).status).toBe(404);
    expect((await card({ ref: secondTopic, comment: elsewhere })).status).toBe(200);
    // A card without a topic takes no comment.
    await show({ ref: null });
    expect((await card({ comment: first })).status).toBe(404);
    expect((await getOverlayState(env, page)).layers.items.topic.comment).toBeNull();
    // Only the owner changes the card.
    expect((await call("POST", "overlay", { user: "rival", body: { action: "layers", items: { topic: {} } } })).status).toBe(200);
    expect((await getOverlayState(env, otherPage)).layers.items.topic.ref).toBeNull();
  });

  it("leaves the card and loses its ranges when it is removed, and the topic keeps its range", async (): Promise<void> => {
    await seedLiveEvent();
    await feature();
    await show({ comment: second });
    await show({ replying: false });
    const before: number = (await getOverlayState(env, page)).revision;
    roomCalls = [];
    const removed = await call("POST", "comments", { user: "owner", body: { action: "delete", id: second } });
    expect(removed.status).toBe(200);
    const state = await getOverlayState(env, page);
    expect(state.revision).toBe(before + 1);
    expect(state.layers.items.topic).toMatchObject({ ref: topic, comment: null, replying: true });
    expect(roomCalls).toContain("/overlay");
    expect(await summary()).toEqual(["topic: open"]);
    // A comment that is not on the card changes nothing of the overlay.
    await call("POST", "comments", { user: "owner", body: { action: "delete", id: reply } });
    expect((await getOverlayState(env, page)).revision).toBe(before + 1);
  });

  it("keeps a removed comment with replies off the card", async (): Promise<void> => {
    await seedLiveEvent();
    await feature();
    await show({ comment: first });
    // The comment has a reply, so its row stays as a placeholder.
    expect((await call("POST", "comments", { user: "owner", body: { action: "delete", id: first } })).status).toBe(200);
    expect((await getOverlayState(env, page)).layers.items.topic.comment).toBeNull();
    expect(await summary()).toEqual(["topic: open"]);
    expect((await card({ comment: first })).status).toBe(404);
  });

  it("loads the new text on the overlay after an edit", async (): Promise<void> => {
    await feature();
    await show({ comment: first });
    const before: number = (await getOverlayState(env, page)).revision;
    const edit = { action: "edit", id: first, text: "A new text", mentions: [] };
    expect((await call("POST", "comments", { user: "author", body: edit })).status).toBe(200);
    const state = await getOverlayState(env, page);
    expect(state.revision).toBe(before + 1);
    expect(state.layers.items.topic.comment).toBe(first);
    const data = await getOverlayData(env, page, [topic], { item: state.layers.items.topic });
    expect(data.topicComment?.text).toBe("A new text");
  });

  it("ends the ranges of a topic that is deleted, and records nothing for it", async (): Promise<void> => {
    await seedLiveEvent();
    await feature();
    await show({ comment: first });
    await env.DB.prepare("DELETE FROM entries WHERE id=?").bind(topic).run();
    expect(await ranges()).toEqual([]);
    expect(await syncAnswerRanges(env, page, Date.now(), "change")).toBe(true);
    expect(await ranges()).toEqual([]);
    // The owner features another topic: its range starts.
    await show({ ref: secondTopic });
    expect(await summary()).toEqual(["second topic: open"]);
  });
});

describe("the mark on the page beside the automatic ranges", (): void => {
  async function answer(action: Record<string, unknown>): Promise<CommentAnswer | null> {
    const response = await call("POST", `comments/${first}/answer`, { user: "owner", body: action });
    expect(response.status, JSON.stringify(action)).toBe(200);
    return (await response.json<{ answer: CommentAnswer | null }>()).answer;
  }

  it("shows the automatic range of a comment to each reader", async (): Promise<void> => {
    await seedLiveEvent();
    await feature();
    await show({ comment: first });
    const listed = await (await call("GET", `entries/${topic}/comments?view=flat`)).json<DiscussionSnapshot>();
    const mark = listed.comments.find((comment) => comment.id === first)?.answer;
    expect(mark?.replying).toBe(true);
    expect(mark?.ranges).toHaveLength(1);
    expect(mark?.ranges[0]).toMatchObject({ source: "auto", endedAt: null, stream: { title: "Friday stream" } });
    expect(mark?.ranges[0].links.map((link) => link.platform)).toEqual(["youtube"]);
  });

  it("adds a manual range beside the automatic range, and 'End replying' ends the two", async (): Promise<void> => {
    ticking();
    await seedLiveEvent();
    await feature();
    await show({ comment: first });
    const started = await answer({ action: "start" });
    expect(started?.ranges.map((range) => [range.source, range.endedAt === null])).toEqual([
      ["auto", true],
      ["manual", true],
    ]);
    const ended = await answer({ action: "end" });
    expect(ended?.replying).toBe(false);
    expect(ended?.ranges.every((range) => range.endedAt !== null)).toBe(true);
    // The card has the state of "Stop replying": the next run starts no new range for the comment.
    expect((await getOverlayState(env, page)).layers.items.topic).toMatchObject({ comment: first, replying: false });
    expect(await syncAnswerRanges(env, page, Date.now(), "stream")).toBe(false);
    expect(await summary()).toEqual(["topic: open", "first: manual", "first: manual"]);
  });

  it("keeps a removed automatic range away while the card shows its comment", async (): Promise<void> => {
    await seedLiveEvent();
    await feature();
    await show({ comment: first });
    expect(await answer({ action: "unmark" })).toBeNull();
    expect((await getOverlayState(env, page)).layers.items.topic.replying).toBe(false);
    await syncAnswerRanges(env, page, Date.now(), "stream");
    expect(await summary()).toEqual(["topic: open"]);
    // The mark of another comment does not change the card.
    await show({ comment: second });
    await answer({ action: "start" });
    await answer({ action: "end" });
    expect((await getOverlayState(env, page)).layers.items.topic).toMatchObject({ comment: second, replying: true });
  });
  it("keeps the reply in progress when the owner removes the range of an earlier reply", async (): Promise<void> => {
    ticking();
    await seedLiveEvent();
    await feature();
    await show({ comment: first });
    await show({ replying: false });
    await show({ replying: true });
    const earlier = (await ranges()).find((row) => row.comment_id === first && row.ended_at !== null);
    const left = await answer({ action: "unmark", rangeId: earlier?.id });
    expect(left).toMatchObject({ replying: true });
    expect(left?.ranges).toHaveLength(1);
    expect((await getOverlayState(env, page)).layers.items.topic).toMatchObject({ comment: first, replying: true });
    expect(await summary()).toEqual(["topic: open", "first: open"]);
  });
});

describe("the time of a topic on stream, for each reader", (): void => {
  async function entry(id: string = topic): Promise<Entry> {
    const response = await call("GET", `entries/${id}`);
    expect(response.status).toBe(200);
    return (await response.json<{ entry: Entry }>()).entry;
  }

  it("has nothing for a topic that was never on a live stream", async (): Promise<void> => {
    await feature();
    await show({ comment: first });
    expect((await entry()).onStream).toBeUndefined();
  });

  it("tells that the topic is on stream now, then when it was, with the answered comments", async (): Promise<void> => {
    ticking();
    await seedLiveEvent();
    await feature();
    const live = (await entry()).onStream;
    expect(live).toMatchObject({ live: true, answered: 0, total: 2 });
    expect(live?.ranges).toHaveLength(1);
    expect(live?.ranges[0]).toMatchObject({ source: "auto", endedAt: null, stream: { title: "Friday stream" } });
    expect(live?.ranges[0].links.map((link) => link.platform)).toEqual(["youtube"]);
    // The range of a comment is not a range of the topic: it counts the comment as answered.
    await show({ comment: first });
    expect((await entry()).onStream).toMatchObject({ live: true, answered: 1, total: 2 });
    expect((await entry()).onStream?.ranges).toHaveLength(1);
    await show({ comment: second });
    await show({ enabled: false });
    const done = (await entry()).onStream;
    expect(done).toMatchObject({ live: false, answered: 2, total: 2 });
    expect(done?.ranges[0].endedAt).not.toBeNull();
    expect(done?.ranges[0].links[0].endOffsetSeconds).toBeGreaterThanOrEqual(done?.ranges[0].links[0].offsetSeconds ?? 0);
    // The other topic of the page has no time on stream. The list of the page has the same values.
    expect((await entry(secondTopic)).onStream).toBeUndefined();
    const board = await (await call("GET", "streamers/owner_page?kind=topics")).json<{ entries: Entry[] }>();
    expect(board.entries.find((item) => item.id === topic)?.onStream).toEqual(done);
    expect(board.entries.find((item) => item.id === secondTopic)?.onStream).toBeUndefined();
  });

  it("counts a comment one time, and only a top-level comment that is not removed", async (): Promise<void> => {
    ticking();
    await seedLiveEvent();
    await feature();
    await show({ comment: first });
    await show({ replying: false });
    await show({ replying: true });
    // A manual mark of a reply, and of the second comment.
    for (const id of [reply, second])
      expect((await call("POST", `comments/${id}/answer`, { user: "owner", body: { action: "start" } })).status).toBe(200);
    expect((await entry()).onStream).toMatchObject({ answered: 2, total: 2 });
    await call("POST", "comments", { user: "owner", body: { action: "delete", id: second } });
    expect((await entry()).onStream).toMatchObject({ answered: 1, total: 1 });
  });

  it("keeps the topic without a range of its own when only a comment has a manual mark", async (): Promise<void> => {
    await call("POST", `comments/${first}/answer`, { user: "owner", body: { action: "start" } });
    expect((await entry()).onStream).toEqual({ live: false, ranges: [], answered: 1, total: 2 });
  });
});

describe("the data of the topic card", (): void => {
  async function data(list?: { locale: "en" | "de" | null; keep: readonly ("ru" | "uk")[] }): Promise<OverlayData> {
    const item: TopicItem = (await getOverlayState(env, page)).layers.items.topic;
    return getOverlayData(env, page, [topic], list ? { item, list } : { item });
  }

  async function storeTranslation(id: string, locale: string, source: string, text: string): Promise<void> {
    await env.DB.prepare(
      "INSERT INTO comment_translations (comment_id,locale,source_hash,text,created_at) VALUES (?,?,?,?,1)",
    )
      .bind(id, locale, await sha256(source), text)
      .run();
  }

  it("gives the comment on the card to the overlay, and no list", async (): Promise<void> => {
    await feature();
    expect(await data()).toMatchObject({ topicComment: null });
    await env.DB.prepare("INSERT INTO comment_likes (comment_id,user_id) VALUES (?,'owner'),(?,'rival')")
      .bind(first, first)
      .run();
    await show({ comment: first });
    const loaded = await data();
    expect(loaded.topicComment).toEqual({
      id: first,
      createdAt: 1000,
      text: "Привет, когда следующий стрим?",
      mentions: [],
      author: "author",
      avatar: null,
      avatarPreset: null,
      likes: 2,
    });
    expect(loaded.topicComments).toBeUndefined();
    // Without the card data, a page gets no comment.
    expect((await getOverlayData(env, page, [topic])).topicComment).toBeNull();
  });

  it("gives the translation only when the card shows it, and the original when no translation is stored", async (): Promise<void> => {
    await feature();
    await show({ comment: first });
    await storeTranslation(first, "en", "Привет, когда следующий стрим?", "Hello, when is the next stream?");
    expect((await data()).topicComment?.translation).toBeUndefined();
    await show({ commentText: "translated", commentLocale: "en" });
    expect((await data()).topicComment?.translation).toMatchObject({ text: "Hello, when is the next stream?" });
    // The card asks for a language that has no stored translation: the overlay shows the original.
    await show({ commentLocale: "de" });
    const german = (await data()).topicComment;
    expect(german?.translation).toBeUndefined();
    expect(german?.text).toBe("Привет, когда следующий стрим?");
  });

  it("loads the comment again when the translation that the card shows is ready", async (): Promise<void> => {
    await feature();
    await show({ comment: first, commentText: "translated", commentLocale: "en" });
    const revision = async (): Promise<number> => (await getOverlayState(env, page)).revision;
    const before: number = await revision();
    roomCalls = [];
    // A translation to another language, and of another comment, changes nothing.
    await refreshCardTranslation(env, first, "de");
    await refreshCardTranslation(env, second, "en");
    expect(await revision()).toBe(before);
    expect(roomCalls).toEqual([]);
    await refreshCardTranslation(env, first, "en");
    expect(await revision()).toBe(before + 1);
    expect(roomCalls).toEqual(["/overlay"]);
    // The card shows the original: it does not wait for a translation.
    await show({ commentText: "original" });
    const original: number = await revision();
    await refreshCardTranslation(env, first, "en");
    expect(await revision()).toBe(original);
  });

  it("gives the owner the comments of the topic, the oldest first, in the language of the owner", async (): Promise<void> => {
    await feature();
    await storeTranslation(first, "en", "Привет, когда следующий стрим?", "Hello, when is the next stream?");
    const owner = await data({ locale: "en", keep: [] });
    expect(owner.topicComments?.items.map((comment) => comment.id)).toEqual([first, second]);
    expect(owner.topicComments?.total).toBe(2);
    expect(owner.topicComments?.items[0].translation).toMatchObject({ text: "Hello, when is the next stream?" });
    // An owner who reads the languages of the text sees the original. The dock has no language of the owner.
    expect((await data({ locale: "en", keep: ["ru", "uk"] })).topicComments?.items[0].translation).toBeNull();
    expect((await data({ locale: null, keep: [] })).topicComments?.items[0].translation).toBeUndefined();
    // A removed comment, a reply and a comment of another topic are not in the list.
    await env.DB.prepare("UPDATE entry_comments SET removed_at=1 WHERE id=?").bind(second).run();
    const left = await data({ locale: "en", keep: [] });
    expect(left.topicComments?.items.map((comment) => comment.id)).toEqual([first]);
    expect(left.topicComments?.total).toBe(1);
  });

  it("gives the owner the time of each topic on stream, and not to the overlay", async (): Promise<void> => {
    await seedLiveEvent();
    await feature();
    await show({ comment: first });
    const owner = await data({ locale: "en", keep: [] });
    const byId = (list: OverlayData): Record<string, OverlayData["topics"][number]> =>
      Object.fromEntries(list.topics.map((item) => [item.id, item]));
    expect(byId(owner)[topic].onStream).toMatchObject({ live: true, answered: 1, total: 2 });
    expect(byId(owner)[topic].onStream?.ranges).toHaveLength(1);
    // A topic that was never on a live stream has no such field.
    expect(byId(owner)[secondTopic]).not.toHaveProperty("onStream");
    await show({ enabled: false });
    expect(byId(await data({ locale: null, keep: [] }))[topic].onStream).toMatchObject({ live: false, answered: 1 });
    for (const item of (await data()).topics) expect(item).not.toHaveProperty("onStream");
  });

  it("lists a maximum of 50 comments and counts all of them", async (): Promise<void> => {
    await feature();
    const more: number[] = Array.from({ length: 60 }, (_: unknown, index: number): number => index + 1);
    await env.DB.prepare(
      `INSERT INTO entry_comments (id,entry_id,author_id,text,created_at)
        SELECT 'more-'||value, ?1, 'author', 'Comment '||value, 5000+value FROM json_each(?2)`,
    )
      .bind(topic, JSON.stringify(more))
      .run();
    const owner = await data({ locale: null, keep: [] });
    expect(owner.topicComments?.items).toHaveLength(50);
    expect(owner.topicComments?.items[0].id).toBe(first);
    expect(owner.topicComments?.total).toBe(62);
  });

  it("marks the comments of the owner that have an answer, and counts them", async (): Promise<void> => {
    await feature();
    await call("POST", `comments/${second}/answer`, { user: "owner", body: { action: "start" } });
    const owner = await data({ locale: null, keep: [] });
    expect(owner.topicComments?.items.map((comment) => [comment.id, comment.answered])).toEqual([
      [first, false],
      [second, true],
    ]);
    expect(owner.topicComments).toMatchObject({ total: 2, answered: 1 });
    // The overlay gets no marks.
    for (const comment of (await data()).topicCards ?? []) expect(comment).not.toHaveProperty("answered");
  });

  it("lists the comments without an answer past 50, the oldest first", async (): Promise<void> => {
    await feature();
    const more: number[] = Array.from({ length: 60 }, (_: unknown, index: number): number => index + 1);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO entry_comments (id,entry_id,author_id,text,created_at)
          SELECT 'more-'||value, ?1, 'author', 'Comment '||value, 5000+value FROM json_each(?2)`,
      ).bind(topic, JSON.stringify(more)),
      // The two comments of the seed and the oldest 50 more have an answer.
      env.DB.prepare(
        `INSERT INTO answer_ranges (id,streamer_id,entry_id,comment_id,source,started_at,ended_at,ended_by)
          SELECT 'r-'||c.id,?2,?1,c.id,'manual',1,2,'manual' FROM entry_comments c
          WHERE c.entry_id=?1 AND c.parent_id IS NULL ORDER BY c.created_at LIMIT 52`,
      ).bind(topic, page),
    ]);
    const owner = await data({ locale: null, keep: [] });
    const items: OverlayComment[] = owner.topicComments?.items ?? [];
    expect(items).toHaveLength(50);
    expect(items.filter((comment) => !comment.answered).map((comment) => comment.id)).toEqual(
      more.slice(50).map((value: number): string => `more-${value}`),
    );
    const times: number[] = items.map((comment) => comment.createdAt);
    expect(times).toEqual([...times].sort((a: number, b: number): number => a - b));
    expect(owner.topicComments).toMatchObject({ total: 62, answered: 52 });
  });

  it("gives the owner the newest automatic range of what the card shows", async (): Promise<void> => {
    ticking();
    const reply = async (): Promise<AnswerRange | null | undefined> =>
      (await data({ locale: null, keep: [] })).topicComments?.reply;
    await feature();
    expect(await reply()).toBeNull();
    await seedLiveEvent();
    await syncAnswerRanges(env, page, Date.now(), "stream");
    const [whole] = await ranges();
    expect(await reply()).toMatchObject({ id: whole.id, startedAt: whole.started_at, endedAt: null, source: "auto" });
    await show({ comment: first });
    const own = (await ranges())[1];
    expect(await reply()).toMatchObject({ id: own.id, endedAt: null, stream: { title: "Friday stream" } });
    // After "Stop replying", the range has its end and the time codes of its link.
    await show({ replying: false });
    const ended = await reply();
    expect(ended?.id).toBe(own.id);
    expect(ended?.endedAt).toBeGreaterThan(own.started_at);
    expect(ended?.links[0].platform).toBe("youtube");
    expect(ended?.links[0].endOffsetSeconds).toBeGreaterThanOrEqual(ended?.links[0].offsetSeconds ?? 0);
    // A manual mark of the page is not a range of the card.
    await show({ comment: second });
    await show({ replying: false });
    await call("POST", `comments/${second}/answer`, { user: "owner", body: { action: "start" } });
    expect((await reply())?.source).toBe("auto");
    expect((await reply())?.endedAt).not.toBeNull();
  });
});
