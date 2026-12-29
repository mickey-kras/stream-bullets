import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeSignature } from "better-auth/crypto";
import type { AppEnv } from "../app/env";
import type { NotificationItem } from "../app/types";
import { getViewer } from "../app/server/auth.server";
import { canCreateStreamer, isAdmin, assertStreamerWritable, canViewStreamer } from "../app/server/access.server";
import { getStreamer, mutateEntry } from "../app/server/data.server";
import { listNotifications, markNotification, validateMentions } from "../app/server/discussion-notifications.server";
import { getOverlayState } from "../app/server/overlay.server";
import { DEFAULT_OVERLAY } from "../app/server/overlay-state";
import {
  seedTestEnvironment,
  testEnvironmentResponse,
  testAccountId,
  requireTestAccess,
  TEST_ACCOUNTS,
  type TestAccount,
  TEST_ORIGIN,
  validateTestEnvironment,
} from "../app/server/test-environment.server";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

const secret = "test-access-secret-with-at-least-32-bytes";
const identity = "e475eb5b-db31-43bd-8692-5926711e8faa";
let database: TestDatabase;
let env: AppEnv;
const fetchRoom = vi.fn((): Promise<Response> => Promise.resolve(new Response(null, { status: 204 })));

function request(fields: Record<string, string> = {}, init: RequestInit = {}): Request {
  return new Request(`${TEST_ORIGIN}/__test`, {
    method: "POST",
    headers: { Origin: TEST_ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ secret, action: "login", account: "viewer", ...fields }),
    ...init,
  });
}

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
  env = {
    DB: database.db,
    IMAGES: database.bucket,
    APP_ENV: "test",
    APP_ORIGIN: TEST_ORIGIN,
    TEST_DATABASE_ID: identity,
    TEST_ACCESS_SECRET: secret,
    ADMIN_EMAILS: "admin@example.test",
    BETTER_AUTH_SECRET: "separate-authentication-secret-at-least-32-bytes",
    POLL_ROOMS: { idFromName: (id: string): string => id, get: (): object => ({ fetch: fetchRoom }) },
  } as unknown as AppEnv;
  await env.DB.prepare("CREATE TABLE test_environment_identity(id TEXT PRIMARY KEY)").run();
  await env.DB.prepare("INSERT INTO test_environment_identity VALUES(?)").bind(identity).run();
});
afterAll(async (): Promise<void> => database.dispose());
beforeEach(async (): Promise<void> => {
  fetchRoom.mockClear();
  fetchRoom.mockResolvedValue(new Response(null, { status: 204 }));
  await seedTestEnvironment(env, true);
});

describe("test environment isolation", (): void => {
  it.each([undefined, "production", "development", "TEST"])(
    "rejects access with APP_ENV=%s before using a database",
    async (APP_ENV): Promise<void> => {
      const unsafe: AppEnv = { ...env, APP_ENV, DB: undefined as unknown as D1Database };
      expect(() => validateTestEnvironment(unsafe)).toThrow("forbidden");
      await expect(seedTestEnvironment(unsafe, true)).rejects.toMatchObject({ status: 503 });
      await expect(testEnvironmentResponse(request(), unsafe)).rejects.toMatchObject({ status: 503 });
    },
  );
  it("keeps production operational without test configuration and hides the test route", async (): Promise<void> => {
    const production: AppEnv = {
      ...env,
      APP_ENV: "production",
      TEST_ACCESS_SECRET: undefined,
      TEST_DATABASE_ID: undefined,
    };
    expect(() => validateTestEnvironment(production)).not.toThrow();
    await expect(seedTestEnvironment(production, false)).rejects.toMatchObject({ status: 404 });
    await expect(testEnvironmentResponse(request(), production)).rejects.toMatchObject({ status: 404 });
    expect(() => validateTestEnvironment({ ...production, TEST_DATABASE_ID: identity })).toThrow("forbidden");
  });
  it("cannot create revision metadata without the test environment and database guards", async (): Promise<void> => {
    const isolated = await createTestDatabase({ migrate: false });
    try {
      const production: AppEnv = {
        ...env,
        DB: isolated.db,
        APP_ENV: "production",
        TEST_ACCESS_SECRET: undefined,
        TEST_DATABASE_ID: undefined,
      };
      await expect(seedTestEnvironment(production, true)).rejects.toMatchObject({ status: 404 });
      await expect(seedTestEnvironment({ ...env, DB: isolated.db, APP_ENV: undefined }, true)).rejects.toMatchObject({
        status: 503,
      });
      await expect(seedTestEnvironment({ ...env, DB: isolated.db }, true)).rejects.toMatchObject({ status: 503 });
      expect(
        await isolated.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'test_fixture_%'").first(),
      ).toBeNull();
    } finally {
      await isolated.dispose();
    }
  });
  it.each([
    { APP_ORIGIN: "https://streambullets.com" },
    { TEST_ACCESS_SECRET: undefined },
    { TEST_ACCESS_SECRET: "short" },
    { BETTER_AUTH_SECRET: undefined as unknown as string },
    { BETTER_AUTH_SECRET: "short" },
    { BETTER_AUTH_SECRET: secret },
    { TEST_DATABASE_ID: undefined },
    { TEST_DATABASE_ID: "wrong" },
    { ADMIN_EMAILS: "someone@example.com" },
    { GOOGLE_CLIENT_ID: "x" },
    { GOOGLE_CLIENT_SECRET: "x" },
    { TWITCH_CLIENT_ID: "x" },
    { TWITCH_CLIENT_SECRET: "x" },
    { TIKTOK_CLIENT_KEY: "x" },
    { TIKTOK_CLIENT_SECRET: "x" },
    { INSTAGRAM_CLIENT_ID: "x" },
    { INSTAGRAM_CLIENT_SECRET: "x" },
    { KICK_CLIENT_ID: "x" },
    { KICK_CLIENT_SECRET: "x" },
    { TWITCH_EVENTSUB_SECRET: "x" },
    { CHANNEL_TOKEN_KEYS: "x" },
    { NOTIFY_FROM: "x" },
    { VAPID_PUBLIC_KEY: "x" },
    { VAPID_PRIVATE_KEY: "x" },
    { NOTIFY_EMAIL: {} as SendEmail },
    { CRON_HEARTBEAT_URL: "https://example.com" },
  ])("fails closed for unsafe settings %j", (settings): void => {
    expect(() => validateTestEnvironment({ ...env, ...settings })).toThrow("not isolated");
  });
  it("requires a provisioned matching database marker", async (): Promise<void> => {
    await expect(
      seedTestEnvironment({ ...env, TEST_DATABASE_ID: "00000000-0000-4000-8000-000000000000" }, true),
    ).rejects.toMatchObject({ status: 503 });
    await env.DB.prepare("DELETE FROM test_environment_identity").run();
    await expect(seedTestEnvironment(env, false)).rejects.toMatchObject({ status: 503 });
    await env.DB.prepare("DROP TABLE test_environment_identity").run();
    await expect(seedTestEnvironment(env, false)).rejects.toMatchObject({ status: 503 });
    await env.DB.prepare("CREATE TABLE test_environment_identity(id TEXT PRIMARY KEY)").run();
    await env.DB.prepare("INSERT INTO test_environment_identity VALUES(?)").bind(identity).run();
  });
});

describe("test access", (): void => {
  it("shows account names without secrets, cookies, or indexing", async (): Promise<void> => {
    const response = await testEnvironmentResponse(new Request(`${TEST_ORIGIN}/__test`), env);
    const html = await response.text();
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.has("Set-Cookie")).toBe(false);
    expect(html).not.toContain(secret);
    for (const account of TEST_ACCOUNTS) expect(html).toContain(`<option>${account}</option>`);
    // The gate has its own styles: the application stylesheet needs test access.
    expect(html).toContain("<style>");
    expect(html).not.toMatch(/<link|<script|url\(/u);
  });
  it.each(TEST_ACCOUNTS)("creates a real isolated session for %s", async (account): Promise<void> => {
    const response = await testEnvironmentResponse(request({ account }), env);
    expect(response.status).toBe(303);
    const cookie: string = response.headers.get("Set-Cookie")!;
    expect(cookie).toContain("HttpOnly; Secure; SameSite=Lax");
    const viewer = await getViewer(new Request(TEST_ORIGIN, { headers: { Cookie: cookie.split(";")[0] } }), {
      env,
      nonce: "nonce",
      responseHeaders: new Headers(),
    });
    expect(viewer?.id).toBe(testAccountId(account));
    expect(await isAdmin(env, viewer!.id)).toBe(account === "admin");
    const session = await env.DB.prepare("SELECT admin_verified_at FROM session WHERE user_id=?")
      .bind(viewer!.id)
      .first<{ admin_verified_at: number | null }>();
    expect(session?.admin_verified_at).toBeNull();
  });
  it("rejects wrong credentials, foreign origins, role injection, malformed forms and methods", async (): Promise<void> => {
    await expect(testEnvironmentResponse(request({ secret: "wrong" }), env)).rejects.toMatchObject({ status: 403 });
    await expect(
      testEnvironmentResponse(request({}, { headers: { Origin: "https://foreign.test" } }), env),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      testEnvironmentResponse(
        request({}, { headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" } }),
        env,
      ),
    ).rejects.toMatchObject({ status: 415 });
    await expect(testEnvironmentResponse(request({ account: "real-admin" }), env)).rejects.toMatchObject({
      status: 400,
    });
    await expect(testEnvironmentResponse(request({ action: "arbitrary" }), env)).rejects.toMatchObject({ status: 400 });
    await expect(testEnvironmentResponse(request({ role: "admin" }), env)).rejects.toMatchObject({ status: 400 });
    await expect(
      testEnvironmentResponse(request({}, { body: `secret=${secret}&secret=wrong` }), env),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      testEnvironmentResponse(request({}, { body: "account=viewer&action=login" }), env),
    ).rejects.toMatchObject({ status: 403 });
    await expect(testEnvironmentResponse(request({}, { method: "PUT" }), env)).rejects.toMatchObject({ status: 405 });
    await expect(
      testEnvironmentResponse(new Request(`${TEST_ORIGIN}/__test?secret=${secret}`), env),
    ).rejects.toMatchObject({ status: 400 });
    await expect(testEnvironmentResponse(request({}, { body: "x".repeat(5000) }), env)).rejects.toMatchObject({
      status: 413,
    });
  });
  it("sends sample chat to the feed of test_host only when the deployment has the feed", async (): Promise<void> => {
    await expect(testEnvironmentResponse(request({ action: "chat" }), env)).rejects.toMatchObject({ status: 503 });
    const fetchIngest = vi.fn(
      (_url: string, _init: RequestInit): Promise<Response> => Promise.resolve(new Response(null, { status: 204 })),
    );
    const feed = { idFromName: (id: string): string => id, get: (): object => ({ fetch: fetchIngest }) };
    const withFeed = { ...env, CHANNEL_INGEST: feed } as unknown as AppEnv;
    const sent = await testEnvironmentResponse(request({ action: "chat" }), withFeed);
    expect([sent.status, sent.headers.get("Location")]).toEqual([303, "/__test"]);
    expect(fetchIngest.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
      ["https://channel-ingest.internal/test-chat?streamerId=67500000-0000-4000-8001-000000000001", "POST"],
    ]);
    await expect(testEnvironmentResponse(request({ action: "chat", secret: "wrong" }), withFeed)).rejects.toMatchObject(
      {
        status: 403,
      },
    );
    fetchIngest.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(testEnvironmentResponse(request({ action: "chat" }), withFeed)).rejects.toMatchObject({ status: 503 });
    await expect(
      testEnvironmentResponse(request({ action: "chat" }), { ...withFeed, CHANNELS_OFF: "1" }),
    ).rejects.toMatchObject({ status: 503 });
  });

  it("sends one sample support event to the feed of test_host, behind the same checks", async (): Promise<void> => {
    await expect(testEnvironmentResponse(request({ action: "support" }), env)).rejects.toMatchObject({ status: 503 });
    const fetchIngest = vi.fn(
      (_url: string, _init: RequestInit): Promise<Response> => Promise.resolve(new Response(null, { status: 204 })),
    );
    const feed = { idFromName: (id: string): string => id, get: (): object => ({ fetch: fetchIngest }) };
    const withFeed = { ...env, CHANNEL_INGEST: feed } as unknown as AppEnv;
    const sent = await testEnvironmentResponse(request({ action: "support" }), withFeed);
    expect([sent.status, sent.headers.get("Location")]).toEqual([303, "/__test"]);
    expect(fetchIngest.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
      [
        "https://channel-ingest.internal/test-chat?streamerId=67500000-0000-4000-8001-000000000001&sample=support",
        "POST",
      ],
    ]);
    await expect(
      testEnvironmentResponse(request({ action: "support", secret: "wrong" }), withFeed),
    ).rejects.toMatchObject({ status: 403 });
    fetchIngest.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(testEnvironmentResponse(request({ action: "support" }), withFeed)).rejects.toMatchObject({
      status: 503,
      message: "The sample support event was not sent.",
    });
    const page = await testEnvironmentResponse(new Request(`${TEST_ORIGIN}/__test`), env);
    expect(await page.text()).toContain(
      '<button name="action" value="support">Send a sample support event to test_host</button>',
    );
  });

  it("protects signed-out requests with separate access cookies and rejects tampering", async (): Promise<void> => {
    const response = await testEnvironmentResponse(request({ account: "signedout" }), env);
    const cookies: string[] = response.headers.getSetCookie();
    expect(
      cookies.find((cookie: string): boolean => cookie.startsWith("__Host-stream-bullets.session_token=")),
    ).toContain("Max-Age=0");
    const cookie: string = cookies
      .find((value: string): boolean => value.startsWith("__Host-sb-test-access="))!
      .split(";")[0];
    await expect(
      requireTestAccess(new Request(TEST_ORIGIN, { headers: { Cookie: cookie } }), env),
    ).resolves.toBeUndefined();
    await expect(
      requireTestAccess(new Request(TEST_ORIGIN, { headers: { Cookie: `unrelated=x; ${cookie}` } }), env),
    ).resolves.toBeUndefined();
    for (const value of [undefined, "unrelated=x", "__Host-sb-test-access=%wrong", "__Host-sb-test-access=bad"]) {
      await expect(
        requireTestAccess(new Request(TEST_ORIGIN, { headers: value ? { Cookie: value } : {} }), env),
      ).rejects.toMatchObject({ status: 403 });
    }
    for (const expires of [Date.now() - 1000, Date.now() + 7_200_000]) {
      const token: string = `${expires}.${await makeSignature(String(expires), secret)}`;
      await expect(
        requireTestAccess(
          new Request(TEST_ORIGIN, { headers: { Cookie: `__Host-sb-test-access=${encodeURIComponent(token)}` } }),
          env,
        ),
      ).rejects.toMatchObject({ status: 403 });
    }
    const fake: string = encodeURIComponent(`${Date.now() + 1000}.wrong`);
    await expect(
      requireTestAccess(new Request(TEST_ORIGIN, { headers: { Cookie: `__Host-sb-test-access=${fake}` } }), env),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      requireTestAccess(new Request(TEST_ORIGIN), {
        ...env,
        APP_ENV: "production",
        TEST_ACCESS_SECRET: undefined,
        TEST_DATABASE_ID: undefined,
      }),
    ).resolves.toBeUndefined();
  });
  it("requires valid seeded account identity and authentication secret", async (): Promise<void> => {
    await env.DB.prepare("DELETE FROM user WHERE id=?").bind(testAccountId("viewer")).run();
    await expect(testEnvironmentResponse(request(), env)).rejects.toMatchObject({ status: 409 });
    await seedTestEnvironment(env, false);
    await env.DB.prepare("UPDATE user SET email_verified=0 WHERE id=?").bind(testAccountId("viewer")).run();
    await expect(testEnvironmentResponse(request(), env)).rejects.toMatchObject({ status: 409 });
    await expect(testEnvironmentResponse(request(), { ...env, BETTER_AUTH_SECRET: "short" })).rejects.toMatchObject({
      status: 503,
    });
  });
});

describe("synthetic fixtures", (): void => {
  it("uses actual permissions across communities and application states", async (): Promise<void> => {
    expect(await canCreateStreamer(env, testAccountId("approved"))).toBe(true);
    for (const account of ["pending", "rejected", "viewer"] as const)
      expect(await canCreateStreamer(env, testAccountId(account))).toBe(false);
    const own = (await getStreamer(env, "test_host"))!;
    const other = (await getStreamer(env, "other_host"))!;
    expect(own.ownerId).not.toBe(other.ownerId);
    // A viewer creates a poll on another page, but only the page owner reveals its results.
    const viewerPoll = await mutateEntry(env, own.ownerId, other.id, {
      action: "create",
      kind: "choice",
      title: "Viewer poll",
      options: ["One", "Two"],
    });
    await expect(
      mutateEntry(env, own.ownerId, other.id, { action: "reveal", id: viewerPoll.id }),
    ).rejects.toMatchObject({ status: 403 });
    const frozen = (await getStreamer(env, "frozen_host"))!;
    const suspended = (await getStreamer(env, "suspended_host"))!;
    await expect(assertStreamerWritable(env, frozen.id, frozen.ownerId)).rejects.toMatchObject({ status: 423 });
    expect(await canViewStreamer(env, suspended, testAccountId("viewer"))).toBe(false);
    expect(await canViewStreamer(env, suspended, suspended.ownerId)).toBe(true);
    const nested = await env.DB.prepare(
      "SELECT count(*) AS count FROM entry_comments WHERE parent_id IS NOT NULL",
    ).first<{ count: number }>();
    expect(nested?.count).toBe(14);
  });
  it("seeds topics, an open and a closed poll, and formatted comments in each community", async (): Promise<void> => {
    const { results } = await env.DB.prepare(
      `SELECT s.handle,
        sum(e.kind='topic') AS topics,
        sum(e.kind<>'topic' AND e.ends_at IS NULL) AS open_polls,
        sum(e.kind<>'topic' AND e.ends_at < ? AND e.revealed=1) AS closed_polls
        FROM entries e JOIN streamers s ON s.id=e.streamer_id
        WHERE s.handle LIKE '%\\_host' ESCAPE '\\' AND e.title<>'Viewer poll' GROUP BY s.handle ORDER BY s.handle`,
    )
      .bind(Date.now())
      .all<{ handle: string; topics: number; open_polls: number; closed_polls: number }>();
    expect(results).toEqual(
      ["frozen_host", "other_host", "suspended_host", "test_host"].map((handle: string) => ({
        handle,
        // `test_host` also has the feature scenarios: a topic and two Mash Battles.
        topics: handle === "test_host" ? 4 : 3,
        open_polls: handle === "test_host" ? 3 : 1,
        closed_polls: 1,
      })),
    );
    const votes = await env.DB.prepare(
      "SELECT count(*) AS count FROM entry_votes v JOIN entries e ON e.id=v.entry_id WHERE e.revealed=1",
    ).first<{ count: number }>();
    expect(votes?.count).toBe(8);
    const formatted = await env.DB.prepare(
      "SELECT count(*) AS count FROM entry_comments WHERE text LIKE '%```%' AND text LIKE '%**Settings**%'",
    ).first<{ count: number }>();
    expect(formatted?.count).toBe(4);
  });
  it("seeds mention and reply notifications in each state across both communities", async (): Promise<void> => {
    const inbox = async (account: TestAccount): Promise<string[]> =>
      (await listNotifications(env, testAccountId(account))).notifications.map(
        (item: NotificationItem): string =>
          `${item.handle} ${item.kind} ${item.actor} ${item.read ? "read" : "unread"}`,
      );
    expect(await inbox("viewer")).toEqual([
      "other_host reply other owner unread",
      "test_host reply owner read",
      "test_host mention other viewer unread",
    ]);
    expect(await inbox("other_viewer")).toEqual(["other_host reply owner unread", "other_host mention viewer read"]);
    expect(await inbox("owner")).toEqual(["test_host reply other viewer unread", "test_host held null unread"]);
    expect(await inbox("other_owner")).toEqual([
      "other_host mention owner unread",
      "other_host reply other viewer read",
    ]);
    expect(await inbox("admin")).toEqual(["streambullets held null unread"]);
    for (const account of ["pending", "frozen_owner", "suspended_owner"] as const)
      expect(await inbox(account)).toEqual([]);
    expect((await listNotifications(env, testAccountId("viewer"))).unreadCount).toBe(2);
    const { notifications } = await listNotifications(env, testAccountId("other_owner"));
    expect(notifications[0].id).toMatch(/^[a-f0-9]{32}$/u);
    expect(notifications[0].href).toBe(
      "/@other_host?view=topics&entry=67500000-0000-4000-8001-000000000020&comment=67500000-0000-4000-8001-000000000027",
    );
    // Each mention range selects the label that the application accepts for the mentioned account.
    const { results: mentions } = await env.DB.prepare(
      `SELECT substr(c.text,m.start+1,m.end-m.start) AS label,u.name,c.entry_id,c.text FROM comment_mentions m
        JOIN entry_comments c ON c.id=m.comment_id JOIN user u ON u.id=m.user_id ORDER BY c.id`,
    ).all<{ label: string; name: string; entry_id: string; text: string }>();
    expect(mentions.map((row): string => row.label)).toEqual(["@viewer", "@other viewer", "@other owner"]);
    for (const row of mentions) expect(row.label).toBe(`@${row.name}`);
    const other = (await getStreamer(env, "other_host"))!;
    await expect(
      validateMentions(env, other.id, mentions[2].text, [
        { userId: testAccountId("other_owner"), start: 0, end: "@other owner".length },
      ]),
    ).resolves.toBeUndefined();
  });
  it("seeds again without duplicates and keeps changed notification state", async (): Promise<void> => {
    const tables = ["entry_comments", "comment_mentions", "notifications"] as const;
    const counts = async (): Promise<number[]> =>
      Promise.all(
        tables.map(
          async (table: (typeof tables)[number]): Promise<number> =>
            (await env.DB.prepare(`SELECT count(*) AS count FROM ${table}`).first<{ count: number }>())!.count,
        ),
      );
    expect(await counts()).toEqual([29, 3, 8]);
    const [first] = (await listNotifications(env, testAccountId("owner"))).notifications;
    await markNotification(env, testAccountId("owner"), first.id, true);
    await seedTestEnvironment(env, false);
    expect(await counts()).toEqual([29, 3, 8]);
    expect((await listNotifications(env, testAccountId("owner"))).notifications[0].read).toBe(true);
  });
  it("does not restore notifications for edited or removed fixture comments", async (): Promise<void> => {
    const mention = "67500000-0000-4000-8001-000000000016";
    const reply = "67500000-0000-4000-8001-000000000024";
    await env.DB.prepare("DELETE FROM comment_mentions WHERE comment_id=?").bind(mention).run();
    await env.DB.prepare("DELETE FROM notifications WHERE comment_id IN (?,?)").bind(mention, reply).run();
    await env.DB.prepare("UPDATE entry_comments SET text='Edited.' WHERE id=?").bind(mention).run();
    await env.DB.prepare("UPDATE entry_comments SET removed_at=1 WHERE id=?").bind(reply).run();
    await seedTestEnvironment(env, false);
    expect(await env.DB.prepare("SELECT 1 FROM comment_mentions WHERE comment_id=?").bind(mention).first()).toBeNull();
    expect(
      await env.DB.prepare("SELECT 1 FROM notifications WHERE comment_id IN (?,?)").bind(mention, reply).first(),
    ).toBeNull();
    expect(
      (await env.DB.prepare("SELECT count(*) AS count FROM notifications").first<{ count: number }>())?.count,
    ).toBe(6);
  });
  it("reset removes tester notifications and limits and restores the seeded state", async (): Promise<void> => {
    const own = (await getStreamer(env, "test_host"))!;
    const viewer: string = testAccountId("viewer");
    const created = await mutateEntry(env, viewer, own.id, {
      action: "comment",
      id: "67500000-0000-4000-8001-000000000010",
      text: "@owner a tester comment.",
      mentions: [{ userId: own.ownerId, start: 0, end: 6 }],
      parentId: "67500000-0000-4000-8001-000000000014",
    });
    for (const item of (await listNotifications(env, viewer)).notifications)
      await markNotification(env, viewer, item.id, true);
    expect((await listNotifications(env, own.ownerId)).notifications).toHaveLength(3);
    expect((await listNotifications(env, testAccountId("other_viewer"))).notifications).toHaveLength(3);
    const limits = async (): Promise<number> =>
      (await env.DB.prepare("SELECT count(*) AS count FROM app_rate_limits WHERE key LIKE 'notify-%'").first<{
        count: number;
      }>())!.count;
    expect(await limits()).toBe(3);
    await env.DB.prepare(
      "INSERT INTO app_rate_limits(key,count,window_start) VALUES('notify-actor:unrelated',1,1)",
    ).run();
    await seedTestEnvironment(env, true);
    expect(await limits()).toBe(1);
    await env.DB.prepare("DELETE FROM app_rate_limits WHERE key='notify-actor:unrelated'").run();
    expect(await env.DB.prepare("SELECT 1 FROM entry_comments WHERE id=?").bind(created.id).first()).toBeNull();
    expect(
      (await env.DB.prepare("SELECT count(*) AS count FROM notifications").first<{ count: number }>())?.count,
    ).toBe(8);
    expect((await listNotifications(env, viewer)).unreadCount).toBe(2);
    expect((await listNotifications(env, own.ownerId)).notifications).toHaveLength(2);
  });
  it("resets sessions, content, images and rooms while preserving configuration and unrelated identities", async (): Promise<void> => {
    await testEnvironmentResponse(request(), env);
    await env.IMAGES.put(`avatar/${testAccountId("viewer")}/v1`, "image");
    await env.DB.prepare(
      "INSERT INTO user(id,name,email,created_at,updated_at) VALUES('unrelated','Unrelated','unrelated@example.test',1,1)",
    ).run();
    await env.DB.prepare("UPDATE entries SET title='Changed' WHERE author_id=?").bind(testAccountId("viewer")).run();
    await testEnvironmentResponse(request({ action: "seed" }), env);
    expect(
      (await env.DB.prepare("SELECT count(*) AS count FROM entries WHERE title='Changed'").first<{ count: number }>())!
        .count,
    ).toBeGreaterThan(0);
    const response = await testEnvironmentResponse(request({ action: "reset" }), env);
    expect(response.status).toBe(303);
    expect(fetchRoom).toHaveBeenCalledWith(expect.stringContaining("streamerId=00000000-0000-4000-8000-000000000002"), {
      method: "POST",
    });
    expect(await env.IMAGES.get(`avatar/${testAccountId("viewer")}/v1`)).toBeNull();
    expect(await env.DB.prepare("SELECT id FROM session").first()).toBeNull();
    expect(await env.DB.prepare("SELECT id FROM entries WHERE title='Changed'").first()).toBeNull();
    expect(await env.DB.prepare("SELECT id FROM user WHERE id='unrelated'").first()).not.toBeNull();
    expect((await env.DB.prepare("SELECT id FROM test_environment_identity").first<{ id: string }>())?.id).toBe(
      identity,
    );
    await env.DB.prepare("DELETE FROM user WHERE id='unrelated'").run();
  });
  it("invalidates reconnected rooms after the database replacement", async (): Promise<void> => {
    await env.DB.prepare("UPDATE entries SET title='Before reset' WHERE author_id=?")
      .bind(testAccountId("viewer"))
      .run();
    const observedTitles: string[] = [];
    fetchRoom.mockImplementation(async (): Promise<Response> => {
      const row = await env.DB.prepare("SELECT title FROM entries WHERE id=?")
        .bind("67500000-0000-4000-8001-000000000090")
        .first<{ title: string }>();
      observedTitles.push(row!.title);
      return new Response(null, { status: 204 });
    });
    await seedTestEnvironment(env, true);
    expect(observedTitles.slice(0, 5)).toEqual(Array<string>(5).fill("Before reset"));
    expect(observedTitles.slice(5)).toEqual(Array<string>(5).fill("Improve overlay text sizing"));
  });

  it("keeps fixture and official-board revisions increasing across repeated resets", async (): Promise<void> => {
    await env.DB.prepare("UPDATE streamers SET revision=revision+50").run();
    const before = await env.DB.prepare("SELECT id,revision FROM streamers").all<{ id: string; revision: number }>();
    for (const round of [1, 2]) {
      await seedTestEnvironment(env, true);
      for (const row of before.results) {
        const current = await env.DB.prepare("SELECT revision FROM streamers WHERE id=?")
          .bind(row.id)
          .first<{ revision: number }>();
        expect(current?.revision).toBe(row.revision + round);
      }
    }
  });

  it("captures writes made during asynchronous image cleanup in the reset batch", async (): Promise<void> => {
    const streamer = (await getStreamer(env, "test_host"))!;
    const before = (await env.DB.prepare("SELECT revision FROM streamers WHERE id=?")
      .bind(streamer.id)
      .first<{ revision: number }>())!.revision;
    const lateRevision: number = before + 100;
    let wrote = false;
    const bucket = new Proxy(env.IMAGES, {
      get(target: R2Bucket, key: string | symbol): unknown {
        if (key === "delete")
          return async (keys: string | string[]): Promise<void> => {
            if (!wrote) {
              wrote = true;
              await env.DB.prepare("UPDATE streamers SET revision=? WHERE id=?").bind(lateRevision, streamer.id).run();
            }
            await target.delete(keys);
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    await seedTestEnvironment({ ...env, IMAGES: bucket }, true);
    expect(wrote).toBe(true);
    expect(
      (
        await env.DB.prepare("SELECT revision FROM streamers WHERE id=?")
          .bind(streamer.id)
          .first<{ revision: number }>()
      )?.revision,
    ).toBe(lateRevision + 1);
  });

  it("resets overlay contents above the previous revision across repeated resets", async (): Promise<void> => {
    const streamer = (await getStreamer(env, "test_host"))!;
    await env.DB.prepare(
      "INSERT INTO overlay_state(streamer_id,revision,updated_at,message,air) VALUES(?,100,1,'Old overlay',?) ON CONFLICT(streamer_id) DO UPDATE SET revision=revision+100,message=excluded.message,air=excluded.air",
    )
      .bind(streamer.id, JSON.stringify({ type: "message", ref: null }))
      .run();
    const previous = await getOverlayState(env, streamer.id);
    for (const round of [1, 2]) {
      await seedTestEnvironment(env, true);
      expect(await getOverlayState(env, streamer.id)).toEqual({
        ...DEFAULT_OVERLAY,
        revision: previous.revision + round,
      });
    }
  });

  it("retains the last revision when a fixture page was deleted before reset", async (): Promise<void> => {
    const streamer = (await getStreamer(env, "test_host"))!;
    await env.DB.prepare("UPDATE streamers SET revision=revision+100 WHERE id=?").bind(streamer.id).run();
    await env.DB.prepare(
      "INSERT INTO overlay_state(streamer_id,revision,updated_at) VALUES(?,100,1) ON CONFLICT(streamer_id) DO UPDATE SET revision=revision+100",
    )
      .bind(streamer.id)
      .run();
    const previousOverlay = await getOverlayState(env, streamer.id);
    const previous = (await env.DB.prepare("SELECT revision FROM streamers WHERE id=?")
      .bind(streamer.id)
      .first<{ revision: number }>())!.revision;
    await env.DB.prepare("DELETE FROM streamers WHERE id=?").bind(streamer.id).run();
    await seedTestEnvironment(env, true);
    expect(
      (
        await env.DB.prepare("SELECT revision FROM streamers WHERE id=?")
          .bind(streamer.id)
          .first<{ revision: number }>()
      )?.revision,
    ).toBe(previous + 1);
    expect(await getOverlayState(env, streamer.id)).toEqual({
      ...DEFAULT_OVERLAY,
      revision: previousOverlay.revision + 1,
    });
  });

  it("stops reset if live state cannot be cleared", async (): Promise<void> => {
    fetchRoom.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(seedTestEnvironment(env, true)).rejects.toMatchObject({ status: 503 });
    expect(await env.DB.prepare("SELECT id FROM user WHERE id=?").bind(testAccountId("viewer")).first()).not.toBeNull();
  });
});
