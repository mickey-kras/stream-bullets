import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../app/env";
import { syncAnswerRanges } from "../app/server/answer-ranges.server";
import type { LiveStream } from "../app/server/channel-providers.server";
import { apiCaller } from "./helpers/api";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

// The links of the automatic time ranges: the address of a live YouTube broadcast, and a link that a range in
// progress gets later. tests/answer-ranges.test.ts has the start and the end of the ranges.

// The live Twitch stream that the Twitch API reports, or none.
const twitch = vi.hoisted((): { live: LiveStream | null } => ({ live: null }));
vi.mock("../app/server/channel-providers.server", async (original) => ({
  ...(await original<typeof import("../app/server/channel-providers.server")>()),
  twitchLiveStream: (): Promise<LiveStream | null> => Promise.resolve(twitch.live),
}));

const origin = "https://ranges.example.test";
const secret = "test-only-secret-7a9c1e3b5d7f9a1c3e5b7d9f1a3c5e7b";
const page = "41000000-0000-4000-8000-000000000001";
const topic = "41000000-0000-4000-8000-000000000003";
const minute = 60_000;
const cell = { c: 0, r: 0, w: 8, h: 4 };

interface LinkRow {
  platform: string;
  offset: number;
  end: number | null;
}

interface RangeRow {
  started_at: number;
  ended_at: number | null;
  links: string;
}

let database: TestDatabase;
let env: AppEnv;
const { call } = apiCaller(() => env, origin, secret);

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
});
afterAll(async (): Promise<void> => database.dispose());
beforeEach(async (): Promise<void> => {
  vi.restoreAllMocks();
  twitch.live = null;
  env = {
    DB: database.db,
    IMAGES: database.bucket,
    POLL_ROOMS: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: (): Promise<Response> => Promise.resolve(new Response(null, { status: 204 })) }),
    } as unknown as DurableObjectNamespace,
    APP_ORIGIN: origin,
    BETTER_AUTH_SECRET: secret,
  } as AppEnv;
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare("DELETE FROM app_rate_limits"),
    env.DB.prepare(
      "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('owner','owner','owner@example.test',1,?1,?1)",
    ).bind(now),
    env.DB.prepare(
      "INSERT INTO session (id,token,user_id,expires_at,created_at,updated_at) VALUES ('s-owner','owner-session-token','owner',?1,?2,?2)",
    ).bind(now + 86_400_000, now),
    env.DB.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES (?,'owner','owner_page','Owner')").bind(page),
    env.DB.prepare(
      "INSERT INTO entries (id,streamer_id,author_id,kind,title,created_at) VALUES (?,?,'owner','topic','Topic',1)",
    ).bind(topic, page),
  ]);
});

/** A stream of the schedule that is live now, on YouTube. */
async function seedLiveEvent(startedAgo: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO stream_events (id,streamer_id,title,notes,starts_at,duration_min,platform,url,tz,created_at,updated_at)
      VALUES (?,?,'Friday stream','',?,120,'youtube','https://www.youtube.com/watch?v=abc123','UTC',1,1)`,
  )
    .bind(crypto.randomUUID(), page, Date.now() - startedAgo)
    .run();
}

/** A live stream session of the page. Each platform of `since` is live from that many milliseconds ago. */
async function seedSession(since: Partial<Record<"twitch" | "youtube", number>>): Promise<string> {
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

/** The topic layer on the grid with the topic. */
async function feature(): Promise<void> {
  const body = { action: "layers", items: { topic: { ref: topic, enabled: true } }, cells: { horizontal: { topic: cell } } };
  expect((await call("POST", "overlay", { user: "owner", body })).status).toBe(200);
}

async function ranges(): Promise<(Omit<RangeRow, "links"> & { links: LinkRow[] })[]> {
  const { results } = await env.DB.prepare(
    `SELECT r.started_at,r.ended_at,
        (SELECT json_group_array(json_object('platform',l.platform,'offset',l.offset_s,'end',l.end_offset_s))
          FROM answer_range_links l WHERE l.range_id=r.id) AS links
      FROM answer_ranges r WHERE r.streamer_id=? ORDER BY r.started_at`,
  )
    .bind(page)
    .all<RangeRow>();
  return results.map((row: RangeRow) => ({ ...row, links: JSON.parse(row.links) as LinkRow[] }));
}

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

it("gives a range that ends with a change the link of a platform that the server learns of then", async (): Promise<void> => {
  let video: string | null = null;
  ingest((): string | null => video);
  const event = await seedTwitchEvent();
  const session = await seedSession({ twitch: 20 * minute, youtube: 20 * minute });
  await env.DB.prepare("UPDATE stream_sessions SET event_id=? WHERE id=?").bind(event, session).run();
  await feature();
  video = "dQw4w9WgXcQ";
  const body = { action: "layers", items: { topic: { enabled: false } } };
  expect((await call("POST", "overlay", { user: "owner", body })).status).toBe(200);
  const [range, ...more] = await ranges();
  expect(more).toEqual([]);
  expect(range.ended_at).not.toBeNull();
  expect(await urls()).toEqual(["https://www.twitch.tv/owner", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"]);
  // The link ends with the range, as the links it had.
  const youtube = range.links.find((link: LinkRow): boolean => link.platform === "youtube");
  expect(youtube?.end).toBeGreaterThanOrEqual(youtube?.offset ?? Number.POSITIVE_INFINITY);
});

it("moves a Twitch link to the channel to the VOD once Twitch has one", async (): Promise<void> => {
  ingest((): null => null);
  await env.DB.prepare(
    `INSERT INTO channel_connections (id,streamer_id,platform,external_id,display_name,scopes,status,created_at,updated_at)
      VALUES ('conn-twitch',?,'twitch','4242','Owner','',?,1,1)`,
  )
    .bind(page, "active")
    .run();
  await seedTwitchEvent();
  await feature();
  expect(await urls()).toEqual(["https://www.twitch.tv/owner"]);
  // Twitch went live 78 s after the scheduled start: the time code counts from that start.
  const startedAt = Date.now() - 30 * minute + 78_000;
  twitch.live = { platform: "twitch", title: "Friday talk", url: "https://www.twitch.tv/videos/2956112262", startedAt };
  expect(await syncAnswerRanges(env, page, Date.now(), "stream")).toBe(true);
  expect(await urls()).toEqual(["https://www.twitch.tv/videos/2956112262"]);
  const [range] = await ranges();
  expect(range.ended_at).toBeNull();
  expect(range.links[0].offset).toBeGreaterThanOrEqual(1720);
  expect(range.links[0].offset).toBeLessThanOrEqual(1722);
  // A VOD stays, and a second run changes nothing.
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
