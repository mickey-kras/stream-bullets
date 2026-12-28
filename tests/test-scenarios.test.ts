import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AppEnv } from "../app/env";
import { listCards } from "../app/server/community.server";
import { readNaughtyList } from "../app/server/chat-ai-check.server";
import { listHeldQueue, resolveHeld } from "../app/server/held-posts.server";
import { assertCanParticipate, listPageBlocks } from "../app/server/page-blocks.server";
import { listReports, resolveReport } from "../app/server/reports.server";
import { defaultRange, listEvents } from "../app/server/schedule.server";
import { listStreamReports, readStreamReport } from "../app/server/stream-reports.server";
import { fixtureId, testAccountId } from "../app/server/test-accounts";
import { seedTestEnvironment, TEST_ORIGIN } from "../app/server/test-environment.server";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

/** The feature scenarios of the test environment, read by the functions that the application uses. */

const identity = "e475eb5b-db31-43bd-8692-5926711e8faa";
const page: string = fixtureId(1);
const owner: string = testAccountId("owner");
const admin: string = testAccountId("admin");
let database: TestDatabase;
let env: AppEnv;

async function count(sql: string): Promise<number> {
  return (await env.DB.prepare(`SELECT count(*) AS n FROM ${sql}`).first<{ n: number }>())!.n;
}

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
  env = {
    DB: database.db,
    IMAGES: database.bucket,
    APP_ENV: "test",
    APP_ORIGIN: TEST_ORIGIN,
    TEST_DATABASE_ID: identity,
    TEST_ACCESS_SECRET: "test-access-secret-with-at-least-32-bytes",
    ADMIN_EMAILS: "admin@example.test",
    BETTER_AUTH_SECRET: "separate-authentication-secret-at-least-32-bytes",
    POLL_ROOMS: {
      idFromName: (id: string): string => id,
      get: (): object => ({ fetch: (): Promise<Response> => Promise.resolve(new Response(null, { status: 204 })) }),
    },
  } as unknown as AppEnv;
  await env.DB.prepare("CREATE TABLE test_environment_identity(id TEXT PRIMARY KEY)").run();
  await env.DB.prepare("INSERT INTO test_environment_identity VALUES(?)").bind(identity).run();
});
afterAll(async (): Promise<void> => database.dispose());
beforeEach(async (): Promise<void> => seedTestEnvironment(env, true));

describe("feature scenarios of the test environment", (): void => {
  it("gives test_host a schedule in each state, and leaves other_host empty", async (): Promise<void> => {
    const now: number = Date.now();
    const { from, to } = defaultRange(now);
    const events = await listEvents(env, page, from, to, now);
    expect(new Set(events.map((event) => event.status))).toEqual(new Set(["live", "scheduled", "cancelled", "ended"]));
    expect(events.filter((event) => event.seriesId !== null).length).toBeGreaterThan(10);
    expect(events.find((event) => event.title === "Co-op night with viewers")?.topics).toHaveLength(1);
    expect(await listEvents(env, fixtureId(2), from, to, now)).toEqual([]);
    expect(await listCards(env, page)).toHaveLength(3);
  });

  it("gives valid stream reports with and without channels", async (): Promise<void> => {
    const { reports } = await listStreamReports(env, page, null);
    expect(reports.map((report) => report.title)).toEqual(["Short stream without a recording", "Weekly stream"]);
    const [short, full] = await Promise.all(
      reports.map((report) => readStreamReport(env, page, report.id, Date.now())),
    );
    expect(short).toMatchObject({ polls: [{ votes: 3 }], topics: [] });
    expect(full).toMatchObject({ polls: [], topics: [{ times: 1 }] });
    // The stored JSON obeys the report schemas: a report that does not has no summary.
    const summaries = await count("stream_sessions WHERE json_extract(summary,'$.v')=1");
    expect(summaries).toBe(2);
    expect(await readNaughtyList(env, page, Date.now())).toMatchObject([
      { name: "SpamFalcon", total: 3, timeouts: 2, recommendBan: true },
      { name: "LoudOtter", total: 1, recommendBan: false },
    ]);
  });

  it("fills the report queue, and an administrator can resolve a report", async (): Promise<void> => {
    const open = (await listReports(env, admin, {})).reports;
    expect(open).toHaveLength(3);
    expect((await listReports(env, admin, { status: "dismissed" })).reports).toHaveLength(1);
    expect((await listReports(env, admin, { status: "actioned" })).reports).toHaveLength(1);
    const spam = open.find((report) => report.targetId === fixtureId(1006))!;
    expect(await resolveReport(env, admin, { id: spam.id, action: "remove" })).toMatchObject({ resolved: 2 });
    expect(await count(`entry_comments WHERE id='${fixtureId(1006)}'`)).toBe(0);
  });

  it("holds a post of each kind, and the owner can publish each one", async (): Promise<void> => {
    const { items } = await listHeldQueue(env, owner, "en", []);
    expect(items.map((item) => item.kind)).toEqual(["topic", "poll", "mash", "comment", "comment", "edit"]);
    expect(items.filter((item) => item.care)).toHaveLength(1);
    for (const item of items) {
      const { published } = await resolveHeld(env, owner, { action: "approve", id: item.id });
      expect(published?.kind).toBe(item.kind);
    }
    expect((await listHeldQueue(env, owner, "en", [])).items).toEqual([]);
    const official = await listHeldQueue(env, admin, "en", [], null, true);
    expect(official.items.map((item) => item.title)).toEqual(["Synthetic held idea"]);
  });

  it("blocks one account on test_host only", async (): Promise<void> => {
    const rejected: string = testAccountId("rejected");
    expect((await listPageBlocks(env, owner)).blocks).toHaveLength(1);
    await expect(assertCanParticipate(env, page, rejected)).rejects.toMatchObject({ status: 403 });
    await expect(assertCanParticipate(env, fixtureId(2), rejected)).resolves.toBeUndefined();
  });

  it("seeds each state of an idea, and adds no duplicates on a second seed", async (): Promise<void> => {
    const { results } = await env.DB.prepare(
      "SELECT DISTINCT e.status FROM entries e JOIN streamers s ON s.id=e.streamer_id WHERE s.is_official=1 ORDER BY e.status",
    ).all<{ status: string }>();
    expect(results.map((row) => row.status)).toEqual(["declined", "planned", "progress", "review", "shipped"]);
    const tables = [
      "entries",
      "entry_comments",
      "comment_revisions",
      "answer_ranges",
      "stream_events",
      "stream_sessions",
      "content_reports",
      "held_posts",
      "chat_violations",
      "mash_taps",
    ];
    const totals = (): Promise<number[]> => Promise.all(tables.map(count));
    const before: number[] = await totals();
    await seedTestEnvironment(env, false);
    expect(await totals()).toEqual(before);
    await seedTestEnvironment(env, true);
    expect(await totals()).toEqual(before);
  });
});
