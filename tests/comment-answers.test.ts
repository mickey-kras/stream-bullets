import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../app/env";
import type { AnswerRange, Comment, CommentAnswer, DiscussionSnapshot } from "../app/types";
import { answerLink } from "../app/server/answer-sql";
import { answerOffset } from "../app/server/comment-answers.server";
import { deleteComment, mutateComment } from "../app/server/comments.server";
import { sha256 } from "../app/server/translation.server";
import { apiCaller } from "./helpers/api";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

const origin = "https://stream.example.test";
const secret = "test-only-secret-1f0c3f1e9a2b4c5d8e7f6a5b4c3d2e1f";
const page = "30000000-0000-4000-8000-000000000001";
const otherPage = "30000000-0000-4000-8000-000000000002";
const topic = "30000000-0000-4000-8000-000000000003";
const otherTopic = "30000000-0000-4000-8000-000000000004";
const users = ["owner", "author", "viewer", "rival", "admin"];
const minute = 60_000;

let database: TestDatabase;
let env: AppEnv;
const { call } = apiCaller(() => env, origin, secret);

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
});
afterAll(async (): Promise<void> => database.dispose());
beforeEach(async (): Promise<void> => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  env = {
    DB: database.db,
    IMAGES: database.bucket,
    APP_ORIGIN: origin,
    BETTER_AUTH_SECRET: secret,
    ADMIN_EMAILS: "admin@example.test",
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
      "INSERT INTO entries (id,streamer_id,author_id,kind,title,created_at) VALUES (?,?,'owner','topic','Topic',1),(?,?,'rival','topic','Rival topic',1)",
    ).bind(topic, page, otherTopic, otherPage),
  ]);
});

async function seedComment(entryId = topic): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES (?,?,'author','When is the next stream?',1000)",
  )
    .bind(id, entryId)
    .run();
  return id;
}

async function seedLiveEvent(
  options: { title?: string; notes?: string; url?: string; startedAgo?: number; streamerId?: string } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO stream_events (id,streamer_id,title,notes,starts_at,duration_min,platform,url,tz,created_at,updated_at)
      VALUES (?,?,?,?,?,120,'youtube',?,'UTC',1,1)`,
  )
    .bind(
      id,
      options.streamerId ?? page,
      options.title ?? "Friday stream",
      options.notes ?? "",
      Date.now() - (options.startedAgo ?? 30 * minute),
      options.url ?? "https://www.youtube.com/watch?v=abc123",
    )
    .run();
  return id;
}

async function answer(id: string, body: unknown, user = "owner"): Promise<Response> {
  return call("POST", `comments/${id}/answer`, { user, body });
}

async function act(id: string, action: "start" | "end"): Promise<CommentAnswer> {
  const response = await answer(id, { action });
  expect(response.status).toBe(200);
  return (await response.json<{ answer: CommentAnswer }>()).answer;
}

/** Starts and ends a reply: a complete range. Returns the newest range of the comment. */
async function mark(id: string): Promise<AnswerRange> {
  await act(id, "start");
  return newest(await act(id, "end"));
}

function newest(mark_: CommentAnswer | undefined): AnswerRange {
  const range: AnswerRange | undefined = mark_?.ranges.at(-1);
  if (!range) throw new Error("The comment has no range.");
  return range;
}

/** A clock that moves one second with each read, so each range of a test has its own start. */
function ticking(): void {
  let at: number = Date.now();
  vi.spyOn(Date, "now").mockImplementation((): number => {
    at += 1000;
    return at;
  });
}

async function changed(id: string, body: Record<string, unknown>): Promise<CommentAnswer> {
  const response = await answer(id, { action: "offset", ...body });
  expect(response.status).toBe(200);
  return (await response.json<{ answer: CommentAnswer }>()).answer;
}

async function listed(id: string, headers: { user?: string } = {}): Promise<Comment | undefined> {
  const response = await call("GET", `entries/${topic}/comments?view=flat`, headers);
  const page_ = await response.json<DiscussionSnapshot>();
  return page_.comments.find((comment: Comment) => comment.id === id);
}

/**
 * A live stream session of the page: each platform of `since` is live from that many milliseconds ago. `closed`
 * platforms went offline 20 minutes ago.
 */
async function seedSession(
  since: Partial<Record<"twitch" | "youtube" | "kick", number>>,
  options: { eventId?: string; title?: string; closed?: ("twitch" | "youtube" | "kick")[]; writtenAgo?: number } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  const written = Date.now() - (options.writtenAgo ?? 0);
  const start = written - 2 * 60 * minute;
  const intervals = [
    ...Object.entries(since).map(([platform, ago]) => ({
      platform,
      from: Date.now() - ago,
      to: written,
      endedBy: "provider",
    })),
    ...(options.closed ?? []).map((platform) => ({
      platform,
      from: start,
      to: written - 20 * minute,
      endedBy: "provider",
    })),
  ];
  const timeline = {
    v: 1,
    bucketMs: 300_000,
    start,
    chat: {},
    support: {},
    votes: [],
    intervals,
    gaps: [],
    markers: [],
  };
  await env.DB.prepare(
    `INSERT INTO stream_sessions (id,streamer_id,status,started_at,started_by,event_id,title,summary,timeline,created_at,updated_at)
      VALUES (?,?,'live',?,'twitch',?,?,'{}',?,?,?)`,
  )
    .bind(id, page, start, options.eventId ?? null, options.title ?? null, JSON.stringify(timeline), start, written)
    .run();
  return id;
}

async function seedSource(eventId: string, platform: string, url: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO stream_event_sources (streamer_id,platform,external_id,event_id,url,read_at) VALUES (?,?,?,?,?,1)",
  )
    .bind(page, platform, `${platform}-1`, eventId, url)
    .run();
}

function twitchEnv(): void {
  env = {
    ...env,
    CHANNEL_INGEST: {} as AppEnv["CHANNEL_INGEST"],
    TWITCH_CLIENT_ID: "twitch-client",
    TWITCH_CLIENT_SECRET: "twitch-secret",
    TWITCH_EVENTSUB_SECRET: "x".repeat(32),
  };
}

async function connectTwitch(status = "active"): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO channel_connections (id,streamer_id,platform,external_id,display_name,scopes,status,created_at,updated_at)
      VALUES ('conn-twitch',?,'twitch','4242','Owner','',?,1,1)`,
  )
    .bind(page, status)
    .run();
}

/** Twitch answers for Get Streams and Get Videos. `streams` null: every Twitch call fails with 500. */
function stubTwitch(streams: unknown[] | null, videos: unknown[] = []): string[] {
  const calls: string[] = [];
  vi.stubGlobal("fetch", (input: string | URL | Request): Response => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push(`${url.host}${url.pathname}`);
    if (url.pathname === "/oauth2/token") return Response.json({ access_token: "app-token", expires_in: 3600 });
    if (streams === null) return Response.json({ message: "down" }, { status: 500 });
    if (url.pathname === "/helix/streams") return Response.json({ data: streams });
    if (url.pathname === "/helix/videos") return Response.json({ data: videos });
    return Response.json({}, { status: 404 });
  });
  return calls;
}

function liveTwitch(startedAgo: number, title = "Twitch title"): unknown {
  return {
    id: "9001",
    user_login: "OwnerTV",
    title,
    type: "live",
    started_at: new Date(Date.now() - startedAgo).toISOString(),
  };
}

describe("marking a comment as answered", (): void => {
  it("shows only 'Answered' when the page is not live, to every reader", async (): Promise<void> => {
    const id = await seedComment();
    const result = await mark(id);
    expect(result).toMatchObject({ source: "manual", stream: null, links: [] });
    for (const user of [undefined, "viewer"]) {
      const seen = (await listed(id, user ? { user } : {}))?.answer;
      expect(seen?.replying).toBe(false);
      expect(seen?.ranges).toEqual([result]);
    }
  });

  it("lets only the owner of the page set, change or remove the mark", async (): Promise<void> => {
    const id = await seedComment();
    for (const user of ["author", "viewer", "rival", "admin"]) {
      expect((await answer(id, { action: "start" }, user)).status).toBe(404);
      expect((await answer(id, { action: "unmark" }, user)).status).toBe(404);
    }
    const signedOut = await call("POST", `comments/${id}/answer`, { body: { action: "start" } });
    expect(signedOut.status).toBe(401);
    expect((await listed(id))?.answer).toBeUndefined();
  });

  it("keeps pages apart: an owner cannot mark a comment of another page", async (): Promise<void> => {
    const theirs = await seedComment(otherTopic);
    expect((await answer(theirs, { action: "start" })).status).toBe(404);
    expect((await answer(theirs, { action: "start" }, "rival")).status).toBe(200);
    const mine = await seedComment();
    expect((await listed(mine))?.answer).toBeUndefined();
  });

  it("keeps the exact time codes of the start and the end of a reply on a live stream", async (): Promise<void> => {
    await seedLiveEvent();
    const id = await seedComment();
    const start = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(start);
    const started = await act(id, "start");
    expect(started.replying).toBe(true);
    expect(started.ranges).toHaveLength(1);
    expect(started.ranges[0]).toMatchObject({ startedAt: start, endedAt: null });
    expect(started.ranges[0].stream?.title).toBe("Friday stream");
    // 30 minutes after the start of the stream, without a lead.
    expect(started.ranges[0].links).toEqual([
      {
        platform: "youtube",
        url: "https://www.youtube.com/watch?v=abc123&t=1800s",
        offsetSeconds: 1800,
        endOffsetSeconds: null,
      },
    ]);
    expect((await listed(id, { user: "viewer" }))?.answer).toMatchObject({ replying: true });

    vi.spyOn(Date, "now").mockReturnValue(start + 4 * minute + 30_000);
    const ended = await act(id, "end");
    expect(ended.replying).toBe(false);
    expect(ended.ranges[0]).toMatchObject({ startedAt: start, endedAt: start + 4 * minute + 30_000 });
    expect(ended.ranges[0].links[0]).toMatchObject({
      url: "https://www.youtube.com/watch?v=abc123&t=1800s",
      offsetSeconds: 1800,
      endOffsetSeconds: 2070,
    });
    expect(newest((await listed(id, { user: "viewer" }))?.answer).links[0].endOffsetSeconds).toBe(2070);
  });

  it("does not show a stream that the owner took off the schedule", async (): Promise<void> => {
    const eventId = await seedLiveEvent();
    await env.DB.prepare("UPDATE stream_events SET hidden=1 WHERE id=?").bind(eventId).run();
    const started = await act(await seedComment(), "start");
    expect(started.ranges[0]).toMatchObject({ stream: null, links: [] });
  });

  it("ends only a reply in progress", async (): Promise<void> => {
    const id = await seedComment();
    expect((await answer(id, { action: "end" })).status).toBe(409);
    const started = newest(await act(id, "start"));
    const ended = newest(await act(id, "end"));
    expect(ended.endedAt).toBeGreaterThanOrEqual(started.startedAt);
    expect(ended.stream).toBeNull();
    expect((await answer(id, { action: "end" })).status).toBe(409);
    expect((await answer(id, { action: "end" }, "rival")).status).toBe(404);
  });

  it("never sets a time code before the start of the stream or past the limit", (): void => {
    expect(answerOffset(1000, 5000)).toBe(0);
    expect(answerOffset(10 ** 12, 0)).toBe(172_800);
  });

  it("lets the owner change the time code of one mark, within bounds", async (): Promise<void> => {
    await seedLiveEvent();
    const id = await seedComment();
    await mark(id);
    expect(newest(await changed(id, { offsetSeconds: 42 })).links[0].url).toBe(
      "https://www.youtube.com/watch?v=abc123&t=42s",
    );
    for (const offsetSeconds of [-1, 1.5, 172_801, "42"])
      expect((await answer(id, { action: "offset", offsetSeconds })).status).toBe(400);
    expect((await answer(id, { action: "offset", offsetSeconds: 1 }, "rival")).status).toBe(404);
    expect(newest((await listed(id))?.answer).links[0].offsetSeconds).toBe(42);
  });

  it("lets the owner change the end time code, never before the start", async (): Promise<void> => {
    await seedLiveEvent();
    const id = await seedComment();
    await mark(id);
    expect(newest(await changed(id, { offsetSeconds: 60, endOffsetSeconds: 200 })).links[0]).toMatchObject({
      offsetSeconds: 60,
      endOffsetSeconds: 200,
    });
    expect((await answer(id, { action: "offset", offsetSeconds: 60, endOffsetSeconds: 59 })).status).toBe(400);
    // A start past the end moves the end along.
    expect(newest(await changed(id, { offsetSeconds: 300 })).links[0]).toMatchObject({
      offsetSeconds: 300,
      endOffsetSeconds: 300,
    });
    // While replying, only the start moves.
    const other = await seedComment();
    await act(other, "start");
    expect((await answer(other, { action: "offset", offsetSeconds: 1, endOffsetSeconds: 2 })).status).toBe(409);
    expect((await answer(other, { action: "offset", offsetSeconds: 1 })).status).toBe(200);
  });

  it("removes a reply in progress", async (): Promise<void> => {
    const id = await seedComment();
    await act(id, "start");
    expect(await (await answer(id, { action: "unmark" })).json()).toEqual({ answer: null });
    expect((await listed(id))?.answer).toBeUndefined();
  });

  it("refuses a time code for a mark without a stream", async (): Promise<void> => {
    const id = await seedComment();
    expect((await answer(id, { action: "offset", offsetSeconds: 10 })).status).toBe(409);
    await mark(id);
    expect((await answer(id, { action: "offset", offsetSeconds: 10 })).status).toBe(409);
    expect((await answer(crypto.randomUUID(), { action: "offset", offsetSeconds: 10 })).status).toBe(404);
  });

  it("removes the mark on request", async (): Promise<void> => {
    const id = await seedComment();
    await mark(id);
    const removed = await answer(id, { action: "unmark" });
    expect(await removed.json()).toEqual({ answer: null });
    expect((await listed(id))?.answer).toBeUndefined();
  });

  it("keeps the mark of an edited comment and drops the mark of a removed one", async (): Promise<void> => {
    await seedLiveEvent();
    const id = await seedComment();
    await mark(id);
    await mutateComment(env, "author", { action: "edit", id, text: "Edited question" });
    expect((await listed(id))?.answer).toBeDefined();
    // A removed comment with a reply stays as a placeholder without its mark.
    const reply = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO entry_comments (id,entry_id,author_id,text,created_at,parent_id) VALUES (?,?,'viewer','Reply',2000,?)",
    )
      .bind(reply, topic, id)
      .run();
    await deleteComment(env, "author", id);
    const count = await env.DB.prepare(
      "SELECT (SELECT count(*) FROM answer_ranges) + (SELECT count(*) FROM answer_range_links) AS n",
    ).first<{ n: number }>();
    expect(count?.n).toBe(0);
    expect((await answer(id, { action: "start" })).status).toBe(404);
  });

  it("shows the stored translation of the title of the scheduled stream", async (): Promise<void> => {
    await seedLiveEvent({ title: "Friday stream", notes: "Q&A" });
    const hash = await sha256(JSON.stringify(["event", "Friday stream", "Q&A", []]));
    await env.DB.prepare(
      "INSERT INTO page_translations (streamer_id,source_hash,locale,value,created_at) VALUES (?,?,'de',?,1)",
    )
      .bind(page, hash, JSON.stringify({ title: "Freitags-Stream", body: "Fragen", options: [] }))
      .run();
    const id = await seedComment();
    await mark(id);
    await mark(id);
    const response = await call("GET", `entries/${topic}/comments?view=thread`, { user: "viewer" });
    expect(response.status).toBe(200);
    await env.DB.prepare("UPDATE user SET locale='de' WHERE id='viewer'").run();
    const german = await (
      await call("GET", `entries/${topic}/comments?view=flat`, { user: "viewer" })
    ).json<DiscussionSnapshot>();
    // Each range of the stream has the translation.
    expect(german.comments[0].answer?.ranges.map((range: AnswerRange) => range.stream)).toEqual([
      expect.objectContaining({ title: "Friday stream", titleTranslation: "Freitags-Stream" }),
      expect.objectContaining({ title: "Friday stream", titleTranslation: "Freitags-Stream" }),
    ]);
    const single = await (await call("GET", `comments/${id}`, { user: "viewer" })).json<{ comment: Comment }>();
    expect(newest(single.comment.answer).stream?.titleTranslation).toBe("Freitags-Stream");
  });

  it("returns the title translation of the owner with a new mark and a new time code", async (): Promise<void> => {
    await seedLiveEvent({ title: "Friday stream", notes: "Q&A" });
    const hash = await sha256(JSON.stringify(["event", "Friday stream", "Q&A", []]));
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO page_translations (streamer_id,source_hash,locale,value,created_at) VALUES (?,?,'de',?,1)",
      ).bind(page, hash, JSON.stringify({ title: "Freitags-Stream", body: "Fragen", options: [] })),
      env.DB.prepare("UPDATE user SET locale='de' WHERE id='owner'"),
    ]);
    const id = await seedComment();
    expect(newest(await act(id, "start")).stream?.titleTranslation).toBe("Freitags-Stream");
    const moved = newest(await changed(id, { offsetSeconds: 60 }));
    expect(moved.links[0].offsetSeconds).toBe(60);
    expect(moved.stream?.titleTranslation).toBe("Freitags-Stream");
  });
});

describe("several replies to one comment", (): void => {
  it("adds a range with each new start, and keeps the earlier ranges", async (): Promise<void> => {
    await seedLiveEvent();
    const id = await seedComment();
    const start = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(start);
    await act(id, "start");
    vi.spyOn(Date, "now").mockReturnValue(start + minute);
    await act(id, "end");
    vi.spyOn(Date, "now").mockReturnValue(start + 10 * minute);
    const again = await act(id, "start");
    expect(again.replying).toBe(true);
    expect(again.ranges.map((range: AnswerRange) => [range.startedAt, range.endedAt])).toEqual([
      [start, start + minute],
      [start + 10 * minute, null],
    ]);
    expect(again.ranges.map((range: AnswerRange) => range.links[0])).toEqual([
      expect.objectContaining({ offsetSeconds: 1800, endOffsetSeconds: 1860 }),
      expect.objectContaining({ offsetSeconds: 2400, endOffsetSeconds: null }),
    ]);
    vi.spyOn(Date, "now").mockReturnValue(start + 12 * minute);
    const ended = await act(id, "end");
    expect(ended.replying).toBe(false);
    expect(ended.ranges[0].links[0].endOffsetSeconds).toBe(1860);
    expect(ended.ranges[1].links[0].endOffsetSeconds).toBe(2520);
    // Every reader gets the ranges, oldest first.
    expect((await listed(id, { user: "viewer" }))?.answer).toEqual(ended);
  });

  it("refuses a second start while a reply is in progress", async (): Promise<void> => {
    const id = await seedComment();
    await act(id, "start");
    expect((await answer(id, { action: "start" })).status).toBe(409);
    expect((await listed(id))?.answer?.ranges).toHaveLength(1);
    // A reply to another comment can be in progress at the same time.
    expect((await answer(await seedComment(), { action: "start" })).status).toBe(200);
  });

  it("removes one range by its ID, and each range without an ID", async (): Promise<void> => {
    const id = await seedComment();
    ticking();
    const first = await mark(id);
    const second = await mark(id);
    const third = newest(await act(id, "start"));
    for (const rangeId of ["nope", 7]) expect((await answer(id, { action: "unmark", rangeId })).status).toBe(400);
    expect((await answer(id, { action: "unmark", rangeId: crypto.randomUUID() })).status).toBe(404);
    // A range of another comment is not found.
    const other = await seedComment();
    expect((await answer(other, { action: "unmark", rangeId: first.id })).status).toBe(404);
    expect((await answer(id, { action: "unmark", rangeId: first.id }, "rival")).status).toBe(404);
    const left = await (await answer(id, { action: "unmark", rangeId: second.id })).json<{ answer: CommentAnswer }>();
    expect(left.answer.ranges.map((range: AnswerRange) => range.id)).toEqual([first.id, third.id]);
    expect(left.answer.replying).toBe(true);
    await answer(id, { action: "unmark", rangeId: third.id });
    expect((await listed(id))?.answer).toMatchObject({ replying: false, ranges: [{ id: first.id }] });
    expect(await (await answer(id, { action: "unmark", rangeId: first.id })).json()).toEqual({ answer: null });
    await mark(id);
    await mark(id);
    expect(await (await answer(id, { action: "unmark" })).json()).toEqual({ answer: null });
    expect((await listed(id))?.answer).toBeUndefined();
  });

  it("changes the time codes of the newest range, or of the range of an ID", async (): Promise<void> => {
    await seedLiveEvent();
    const id = await seedComment();
    ticking();
    const first = await mark(id);
    const second = await mark(id);
    const offsets = (mark_: CommentAnswer): (number | null)[][] =>
      mark_.ranges.map((range: AnswerRange) => [range.links[0].offsetSeconds, range.links[0].endOffsetSeconds]);
    expect(offsets(await changed(id, { offsetSeconds: 10, endOffsetSeconds: 20 }))).toEqual([
      [first.links[0].offsetSeconds, first.links[0].endOffsetSeconds],
      [10, 20],
    ]);
    expect(offsets(await changed(id, { rangeId: first.id, offsetSeconds: 1, endOffsetSeconds: 2 }))).toEqual([
      [1, 2],
      [10, 20],
    ]);
    expect((await answer(id, { action: "offset", rangeId: crypto.randomUUID(), offsetSeconds: 1 })).status).toBe(404);
    expect((await answer(id, { action: "offset", rangeId: "nope", offsetSeconds: 1 })).status).toBe(400);
    expect((await answer(await seedComment(), { action: "offset", rangeId: second.id, offsetSeconds: 1 })).status).toBe(
      404,
    );
  });
});

describe("the links of a range to each live platform", (): void => {
  it("links each platform of the live session with its own time code, in the order YouTube, Twitch, Kick", async (): Promise<void> => {
    const eventId = await seedLiveEvent({ url: "https://kick.com/owner" });
    await env.DB.prepare("UPDATE stream_events SET platform='kick' WHERE id=?").bind(eventId).run();
    await seedSource(eventId, "twitch", "https://www.twitch.tv/owner");
    await seedSource(eventId, "youtube", "https://www.youtube.com/watch?v=live1");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const sessionId = await seedSession({ kick: 50 * minute, twitch: 40 * minute, youtube: 30 * minute }, { eventId });
    const id = await seedComment();
    const started = newest(await act(id, "start"));
    expect(started.stream).toEqual({ title: "Friday stream", startedAt: now - 50 * minute });
    expect(started.links).toEqual([
      {
        platform: "youtube",
        url: "https://www.youtube.com/watch?v=live1&t=1800s",
        offsetSeconds: 1800,
        endOffsetSeconds: null,
      },
      { platform: "twitch", url: "https://www.twitch.tv/owner", offsetSeconds: 2400, endOffsetSeconds: null },
      { platform: "kick", url: "https://kick.com/owner", offsetSeconds: 3000, endOffsetSeconds: null },
    ]);
    expect(
      await env.DB.prepare("SELECT session_id,event_id,title,started_by FROM answer_ranges WHERE id=?")
        .bind(started.id)
        .first(),
    ).toEqual({ session_id: sessionId, event_id: eventId, title: "Friday stream", started_by: "owner" });
    vi.spyOn(Date, "now").mockReturnValue(now + 90_000);
    expect(newest(await act(id, "end")).links.map((link) => [link.offsetSeconds, link.endOffsetSeconds])).toEqual([
      [1800, 1890],
      [2400, 2490],
      [3000, 3090],
    ]);
  });

  it("takes the scheduled start for a platform that gives no start of its broadcast", async (): Promise<void> => {
    // The server first saw the YouTube stream 10 minutes ago, 50 minutes after its scheduled start. Kick gave the
    // start of its broadcast.
    const eventId = await seedLiveEvent({ startedAgo: 60 * minute });
    await seedSource(eventId, "kick", "https://kick.com/owner");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    await seedSession({ youtube: 10 * minute, kick: 20 * minute }, { eventId });
    const id = await seedComment();
    const offsets = async (): Promise<[string, number][]> =>
      newest(await act(id, "start")).links.map((link): [string, number] => [link.platform, link.offsetSeconds]);
    expect(await offsets()).toEqual([
      ["youtube", 3600],
      ["kick", 1200],
    ]);
    // A stream that started before its scheduled time: the time when the server first saw it is the best start.
    await answer(id, { action: "unmark" });
    await env.DB.prepare("UPDATE stream_events SET status='live', starts_at=? WHERE id=?")
      .bind(now + 5 * minute, eventId)
      .run();
    expect(await offsets()).toEqual([
      ["youtube", 600],
      ["kick", 1200],
    ]);
  });

  it("moves each link by the same time, or only the link of one platform", async (): Promise<void> => {
    const eventId = await seedLiveEvent();
    await seedSource(eventId, "twitch", "https://www.twitch.tv/owner");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    await seedSession({ twitch: 40 * minute, youtube: 30 * minute }, { eventId });
    const id = await seedComment();
    await act(id, "start");
    vi.spyOn(Date, "now").mockReturnValue(now + minute);
    await act(id, "end");
    const codes = (mark_: CommentAnswer): (string | number | null)[][] =>
      newest(mark_).links.map((link) => [link.platform, link.offsetSeconds, link.endOffsetSeconds]);
    // The first link, YouTube, gets the new time codes. Twitch started 10 minutes earlier.
    expect(codes(await changed(id, { offsetSeconds: 1700, endOffsetSeconds: 1900 }))).toEqual([
      ["youtube", 1700, 1900],
      ["twitch", 2300, 2500],
    ]);
    expect(codes(await changed(id, { platform: "twitch", offsetSeconds: 2000 }))).toEqual([
      ["youtube", 1700, 1900],
      ["twitch", 2000, 2500],
    ]);
    // A start past the end moves the end of each link along; no time code leaves the bounds.
    expect(codes(await changed(id, { offsetSeconds: 2100 }))).toEqual([
      ["youtube", 2100, 2100],
      ["twitch", 2400, 2500],
    ]);
    expect(codes(await changed(id, { offsetSeconds: 0, endOffsetSeconds: 172_800 }))).toEqual([
      ["youtube", 0, 172_800],
      ["twitch", 300, 172_800],
    ]);
    expect(codes(await changed(id, { platform: "youtube", offsetSeconds: 172_800 }))).toEqual([
      ["youtube", 172_800, 172_800],
      ["twitch", 300, 172_800],
    ]);
    // A platform without a link, and a platform that is not known.
    expect((await answer(id, { action: "offset", platform: "kick", offsetSeconds: 1 })).status).toBe(409);
    expect((await answer(id, { action: "offset", platform: "vimeo", offsetSeconds: 1 })).status).toBe(400);
  });

  it("links only the platforms that are live at the last write of the session, and only with a known address", async (): Promise<void> => {
    const eventId = await seedLiveEvent();
    // Kick is live without a known address. Twitch went offline.
    await seedSource(eventId, "twitch", "https://www.twitch.tv/owner");
    await seedSession({ youtube: 30 * minute, kick: 30 * minute }, { eventId, closed: ["twitch"], writtenAgo: minute });
    const result = await mark(await seedComment());
    expect(result.links.map((link) => link.platform)).toEqual(["youtube"]);
  });

  it("keeps the title of a live session that has no address, without a link", async (): Promise<void> => {
    await seedSession({ kick: 5 * minute }, { title: "Late stream" });
    const id = await seedComment();
    const result = await mark(id);
    expect(result.links).toEqual([]);
    expect(result.stream).toEqual({ title: "Late stream", startedAt: result.startedAt });
    expect((await answer(id, { action: "offset", offsetSeconds: 1 })).status).toBe(409);
  });

  it("takes the scheduled stream of the session after its scheduled end, and its platform from the schedule", async (): Promise<void> => {
    // The stream runs past its scheduled end, and no channel is live in the session.
    const eventId = await seedLiveEvent({ startedAgo: 150 * minute });
    await seedSession({}, { eventId });
    const result = await mark(await seedComment());
    expect(result.stream?.title).toBe("Friday stream");
    expect(result.links).toMatchObject([{ platform: "youtube", offsetSeconds: 9000 }]);
  });

  it("does not count a session without a write for two checkpoints, or a timeline that is not valid", async (): Promise<void> => {
    await seedSession({ kick: 5 * minute }, { title: "Lost stream", writtenAgo: 11 * minute });
    expect((await mark(await seedComment())).stream).toBeNull();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const eventId = await seedLiveEvent();
    const sessionId = await seedSession({ twitch: 5 * minute }, { eventId });
    await env.DB.prepare("UPDATE stream_sessions SET timeline='{}' WHERE id=?").bind(sessionId).run();
    // The schedule still gives its platform.
    expect((await mark(await seedComment())).links.map((link) => link.platform)).toEqual(["youtube"]);
    expect(warn).toHaveBeenCalledWith("answer_live_timeline_invalid");
  });
});

describe("a live Twitch channel", (): void => {
  it("links the VOD of the live stream with a Twitch time code", async (): Promise<void> => {
    twitchEnv();
    await connectTwitch();
    stubTwitch([liveTwitch(30 * minute)], [{ id: "777", stream_id: "9001" }]);
    const result = await mark(await seedComment());
    expect(result.stream?.title).toBe("Twitch title");
    expect(result.links).toHaveLength(1);
    expect(result.links[0].platform).toBe("twitch");
    expect(result.links[0].url).toMatch(/^https:\/\/www\.twitch\.tv\/videos\/777\?t=0h(29m59|30m[01])s$/);
  });

  it("links the channel without a time code when the stream has no VOD yet", async (): Promise<void> => {
    twitchEnv();
    await connectTwitch();
    stubTwitch([liveTwitch(30 * minute)], [{ id: "776", stream_id: "8000" }]);
    const result = await mark(await seedComment());
    expect(result.links[0].url).toBe("https://www.twitch.tv/ownertv");
  });

  it("takes the title of the live scheduled stream", async (): Promise<void> => {
    twitchEnv();
    await connectTwitch();
    await seedLiveEvent({ title: "Friday stream" });
    stubTwitch([liveTwitch(20 * minute)]);
    const result = await mark(await seedComment());
    expect(result.stream?.title).toBe("Friday stream");
    expect(result.links.map((link) => link.platform)).toEqual(["twitch"]);
  });

  it("takes the exact start and the VOD of Twitch for the Twitch link of a live session", async (): Promise<void> => {
    twitchEnv();
    await connectTwitch();
    const eventId = await seedLiveEvent();
    await seedSource(eventId, "twitch", "https://www.twitch.tv/owner");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    // The session saw Twitch 5 minutes ago; Twitch started 45 minutes ago.
    await seedSession({ twitch: 5 * minute, youtube: 30 * minute }, { eventId });
    stubTwitch([liveTwitch(45 * minute)], [{ id: "777", stream_id: "9001" }]);
    const result = newest(await act(await seedComment(), "start"));
    expect(result.links).toMatchObject([
      { platform: "youtube", offsetSeconds: 1800 },
      { platform: "twitch", url: "https://www.twitch.tv/videos/777?t=0h45m0s", offsetSeconds: 2700 },
    ]);
  });

  it("falls back to the schedule when the Twitch read fails, or the channel is offline", async (): Promise<void> => {
    twitchEnv();
    await connectTwitch();
    await seedLiveEvent();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    stubTwitch(null);
    expect((await mark(await seedComment())).links[0].platform).toBe("youtube");
    expect(warn).toHaveBeenCalledWith("answer_live_read_failed", { platform: "twitch", cause: "Error" });
    stubTwitch([]);
    expect((await mark(await seedComment())).links[0].platform).toBe("youtube");
  });

  it("reads no platform in the test deployment or for a connection that needs a new sign-in", async (): Promise<void> => {
    twitchEnv();
    await connectTwitch("needs_reauth");
    const calls = stubTwitch([liveTwitch(minute)]);
    expect((await mark(await seedComment())).stream).toBeNull();
    env.APP_ENV = "test";
    await env.DB.prepare("UPDATE channel_connections SET status='active'").run();
    expect((await mark(await seedComment())).stream).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("the link of a mark", (): void => {
  it("adds a time code only to addresses that accept one", (): void => {
    expect(answerLink("https://youtu.be/abc", 5)).toBe("https://youtu.be/abc?t=5s");
    expect(answerLink("https://www.youtube.com/live/abc", 5)).toBe("https://www.youtube.com/live/abc?t=5s");
    expect(answerLink("https://m.youtube.com/watch?v=abc&t=1", 5)).toBe("https://m.youtube.com/watch?v=abc&t=5s");
    expect(answerLink("https://twitch.tv/videos/12", 3723)).toBe("https://twitch.tv/videos/12?t=1h2m3s");
    expect(answerLink("https://www.twitch.tv/ownertv", 5)).toBe("https://www.twitch.tv/ownertv");
    expect(answerLink("https://kick.com/owner", 5)).toBe("https://kick.com/owner");
    expect(answerLink("https://youtube.com.evil.test/watch?v=abc", 5)).toBe(
      "https://youtube.com.evil.test/watch?v=abc",
    );
    expect(answerLink("http://www.youtube.com/watch?v=abc", 5)).toBe("http://www.youtube.com/watch?v=abc");
    expect(answerLink("not a url", 5)).toBe("not a url");
  });
});
