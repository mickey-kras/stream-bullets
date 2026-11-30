import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../app/env";
import type { TipServiceView } from "../app/lib/tips";
import { action } from "../app/routes/api";
import { hashOverlayKey } from "../app/server/overlay-key.server";
import { openTipSecret, tipConnectionForKey } from "../app/server/tip-connections.server";
import { tipWebhookResponse } from "../app/server/tip-webhooks.server";
import { apiCaller } from "./helpers/api";
import { createTestDatabase, type TestDatabase } from "./helpers/database";
import { startOfQuotaWindow } from "./helpers/quota";

/**
 * The owner API of the tip services (docs/api.md, "Tip services"): the state, a new URL, a new key, the secret, and
 * the disconnect. Each change needs the owner's own writable page, a recent sign-in, a request from this site, and
 * the content quota. No answer and no log has the key, its hash, or the secret.
 */

const origin = "https://tips-api.example.test";
const secret = "test-only-secret-0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const day = 86_400_000;
const page = "71000000-0000-4000-8000-000000000001";
const rivalPage = "71000000-0000-4000-8000-000000000002";
const frozenPage = "71000000-0000-4000-8000-000000000003";
const suspendedPage = "71000000-0000-4000-8000-000000000004";
const tokenKeys = `k1:${btoa(String.fromCodePoint(...new Uint8Array(32).fill(9)))}`;
const KOFI_TOKEN = "test-kofi-token";
const BMC_SECRET = "test-bmc-secret";
const URL_PATTERN = new RegExp(`^${origin}/hooks/tips/(kofi|bmc)/([\\w-]{43})$`);

let database: TestDatabase;
let env: AppEnv;

const { call, cookie, context } = apiCaller(() => env, origin, secret);

async function seed(): Promise<void> {
  const now = Date.now();
  const users = JSON.stringify(["owner", "rival", "frozen", "suspended", "viewer"]);
  await env.DB.batch([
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
        (?1,'owner','tip_host','Host','',0,'active'),
        (?2,'rival','tip_rival','Rival','',0,'active'),
        (?3,'frozen','tip_frozen','Frozen','',0,'frozen'),
        (?4,'suspended','tip_suspended','Suspended','',0,'suspended')`,
    ).bind(page, rivalPage, frozenPage, suspendedPage),
  ]);
}

/** Makes a session older than the recent sign-in window. */
async function staleSession(user: string): Promise<void> {
  await env.DB.prepare("UPDATE session SET created_at=? WHERE user_id=?")
    .bind(Date.now() - 11 * 60_000, user)
    .run();
}

async function connect(service: string, user = "owner"): Promise<{ url: string; key: string; tip: TipServiceView }> {
  const response = await call("POST", `tips/${service}/connect`, { user, body: {} });
  expect(response.status).toBe(200);
  const body = await response.json<{ url: string; tip: TipServiceView }>();
  const match = URL_PATTERN.exec(body.url);
  expect(match?.[1]).toBe(service);
  return { ...body, key: match?.[2] ?? "" };
}

async function tips(user = "owner"): Promise<TipServiceView[]> {
  const response = await call("GET", "tips", { user });
  expect(response.status).toBe(200);
  return (await response.json<{ tips: TipServiceView[] }>()).tips;
}

/** A write from another site: the browser sends the cookie with a foreign Origin, or with no Origin. */
async function foreignWrite(method: string, path: string, headers: Record<string, string>): Promise<number> {
  const url = `${origin}/api/${path}`;
  const response = await action({
    request: new Request(url, {
      method,
      headers: { cookie: await cookie("owner"), "Content-Type": "application/json", ...headers },
      body: method === "PUT" ? JSON.stringify({ secret: KOFI_TOKEN }) : "{}",
    }),
    params: { "*": path },
    context: context(),
    url: new URL(url),
    pattern: "/api/*",
  });
  return response.status;
}

/** A Ko-fi notification of a type that makes no entry: 200 shows that the URL and the token pass the check. */
async function kofiHook(key: string, token: string = KOFI_TOKEN): Promise<number> {
  const data = JSON.stringify({ verification_token: token, type: "Subscription", message_id: "m-1" });
  const request = new Request(`${origin}/hooks/tips/kofi/${key}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `data=${encodeURIComponent(data)}`,
  });
  try {
    return (await tipWebhookResponse(request, env, new URL(request.url).pathname, "client")).status;
  } catch (error: unknown) {
    return (error as { status: number }).status;
  }
}

async function audits(): Promise<{ action: string; actor_id: string | null; streamer_id: string; metadata: string }[]> {
  const rows = await env.DB.prepare(
    "SELECT action, actor_id, streamer_id, metadata FROM moderation_actions ORDER BY created_at, rowid",
  ).all<{ action: string; actor_id: string | null; streamer_id: string; metadata: string }>();
  return rows.results;
}

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
});

afterAll(async (): Promise<void> => database.dispose());

beforeEach(async (): Promise<void> => {
  env = {
    DB: database.db,
    IMAGES: database.bucket,
    POLL_ROOMS: {} as DurableObjectNamespace,
    // No test sends a tip: the webhook checks of these tests make no entry and call no object.
    CHANNEL_INGEST: {} as DurableObjectNamespace,
    REQUEST_LIMITER: { limit: (): Promise<{ success: boolean }> => Promise.resolve({ success: true }) },
    APP_ORIGIN: origin,
    BETTER_AUTH_SECRET: secret,
    CHANNEL_TOKEN_KEYS: tokenKeys,
  };
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare("DELETE FROM moderation_actions"),
    env.DB.prepare("DELETE FROM app_rate_limits"),
  ]);
  await seed();
});

afterEach((): void => {
  vi.restoreAllMocks();
});

describe("GET /api/tips", (): void => {
  it("gives the state of each service of the owner's page only, and needs a sign-in and a page", async (): Promise<void> => {
    expect((await call("GET", "tips")).status).toBe(401);
    expect((await call("GET", "tips", { user: "viewer" })).status).toBe(404);
    expect((await call("GET", "tips?x=1", { user: "owner" })).status).toBe(400);
    expect(await tips()).toEqual([
      { service: "kofi", available: true, connection: null },
      { service: "bmc", available: true, connection: null },
    ]);
    await connect("kofi", "rival");
    // The connection of another page does not show.
    expect((await tips()).every((tip: TipServiceView): boolean => tip.connection === null)).toBe(true);
    expect((await tips("rival"))[0].connection).toMatchObject({ secretSaved: false });
  });

  it("tells whether a secret is saved, with the times, and never has the key, its hash, or the secret", async (): Promise<void> => {
    const { key } = await connect("kofi");
    expect((await call("PUT", "tips/kofi/secret", { user: "owner", body: { secret: KOFI_TOKEN } })).status).toBe(200);
    const list = await tips();
    expect(list[0]).toMatchObject({ service: "kofi", available: true, connection: { secretSaved: true } });
    expect(Object.keys(list[0].connection ?? {}).sort()).toEqual(["connectedAt", "secretSaved", "updatedAt"]);
    expect(list[0].connection?.updatedAt).toBeGreaterThanOrEqual(list[0].connection?.connectedAt ?? Infinity);
    expect(list[1].connection).toBeNull();
    // The whole answer, not only its list.
    const text: string = await (await call("GET", "tips", { user: "owner" })).text();
    const row = await env.DB.prepare("SELECT key_hash, secret_sealed FROM tip_connections").first<{
      key_hash: string;
      secret_sealed: string;
    }>();
    for (const value of [key, await hashOverlayKey(key), KOFI_TOKEN, row?.secret_sealed ?? "x", row?.key_hash ?? "x"])
      expect(text).not.toContain(value);
  });

  it("shows each service as unavailable while the server has no encryption keys", async (): Promise<void> => {
    await connect("bmc");
    env.CHANNEL_TOKEN_KEYS = undefined;
    expect((await tips()).map((tip: TipServiceView) => tip.available)).toEqual([false, false]);
    const response = await call("PUT", "tips/bmc/secret", { user: "owner", body: { secret: BMC_SECRET } });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "tip_unavailable" });
  });
});

describe("POST /api/tips/:service/connect", (): void => {
  it("gives the full webhook URL one time, keeps only the hash of its key, and writes an audit row", async (): Promise<void> => {
    const { url, key, tip } = await connect("kofi");
    expect(url).toBe(`${origin}/hooks/tips/kofi/${key}`);
    expect(tip).toMatchObject({ service: "kofi", connection: { secretSaved: false } });
    expect(await tipConnectionForKey(env, "kofi", key)).toMatchObject({ streamerId: page, secret: null });
    const stored: string = JSON.stringify((await env.DB.prepare("SELECT * FROM tip_connections").all()).results);
    expect(stored).not.toContain(key);
    // A second connect is refused: only a new URL gives a new key.
    const again = await call("POST", "tips/kofi/connect", { user: "owner", body: {} });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: "tip_connected" });
    expect(await audits()).toEqual([
      { action: "tip_connected", actor_id: "owner", streamer_id: page, metadata: '{"service":"kofi"}' },
    ]);
    await connect("bmc");
    expect((await tips()).map((item: TipServiceView) => item.connection !== null)).toEqual([true, true]);
  });

  it("refuses an unknown service, a body with fields, and a query", async (): Promise<void> => {
    expect((await call("POST", "tips/throne/connect", { user: "owner", body: {} })).status).toBe(404);
    expect((await call("POST", "tips/kofi/connect", { user: "owner", body: { key: "x" } })).status).toBe(400);
    expect((await call("POST", "tips/kofi/connect?x=1", { user: "owner", body: {} })).status).toBe(400);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM tip_connections").first("n")).toBe(0);
  });
});

describe("POST /api/tips/:service/rotate", (): void => {
  it("gives a new URL one time: the old URL stops at once, and the secret stays", async (): Promise<void> => {
    const first = await connect("kofi");
    expect((await call("PUT", "tips/kofi/secret", { user: "owner", body: { secret: KOFI_TOKEN } })).status).toBe(200);
    expect(await kofiHook(first.key)).toBe(200);
    const response = await call("POST", "tips/kofi/rotate", { user: "owner", body: {} });
    expect(response.status).toBe(200);
    const body = await response.json<{ url: string; tip: TipServiceView }>();
    const key: string = URL_PATTERN.exec(body.url)?.[2] ?? "";
    expect(key).not.toBe(first.key);
    expect(body.tip.connection).toMatchObject({ secretSaved: true });
    expect(await kofiHook(first.key)).toBe(404);
    expect(await kofiHook(key)).toBe(200);
    expect(await kofiHook(key, "wrong-token-1")).toBe(401);
    expect((await audits()).map((row) => row.action)).toEqual(["tip_connected", "tip_secret_saved", "tip_url_rotated"]);
  });

  it("answers 404 for a service that the page did not connect", async (): Promise<void> => {
    await connect("kofi", "rival");
    const response = await call("POST", "tips/kofi/rotate", { user: "owner", body: {} });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "tip_not_connected" });
  });
});

describe("PUT /api/tips/:service/secret", (): void => {
  it("saves the secret encrypted, write-only, and a new secret replaces the old one", async (): Promise<void> => {
    const { key } = await connect("bmc");
    const response = await call("PUT", "tips/bmc/secret", { user: "owner", body: { secret: "first-bmc-secret" } });
    expect(response.status).toBe(200);
    const text: string = await response.text();
    expect(JSON.parse(text)).toMatchObject({ tip: { service: "bmc", connection: { secretSaved: true } } });
    expect(text).not.toContain("first-bmc-secret");
    expect((await call("PUT", "tips/bmc/secret", { user: "owner", body: { secret: BMC_SECRET } })).status).toBe(200);
    const connection = await tipConnectionForKey(env, "bmc", key);
    if (!connection?.secret) throw new Error("The secret must be saved.");
    expect(await openTipSecret(env, connection, connection.secret)).toBe(BMC_SECRET);
    const audit: string = JSON.stringify(await audits());
    expect(audit).not.toContain(BMC_SECRET);
    expect(audit).not.toContain("first-bmc-secret");
    expect((await audits()).filter((row) => row.action === "tip_secret_saved")).toHaveLength(2);
  });

  it("refuses a secret that is not printable ASCII of 8 to 256 characters before the quota", async (): Promise<void> => {
    await startOfQuotaWindow(env.DB);
    await connect("kofi");
    for (const value of ["short", "has space inside", "x".repeat(257), "naïve-secret", " test-kofi-token", ""]) {
      const response = await call("PUT", "tips/kofi/secret", { user: "owner", body: { secret: value } });
      expect(response.status, value).toBe(400);
      expect(await response.json(), value).toMatchObject({ code: "tip_secret_invalid" });
    }
    for (const body of [{}, { secret: 12_345_678 }, { secret: KOFI_TOKEN, extra: true }, { secret: "x".repeat(1001) }])
      expect((await call("PUT", "tips/kofi/secret", { user: "owner", body })).status).toBe(400);
    expect(await env.DB.prepare("SELECT secret_sealed FROM tip_connections").first("secret_sealed")).toBeNull();
    // The refusals used no change of the quota: five changes are still free.
    for (let index = 0; index < 5; index++)
      expect((await call("PUT", "tips/kofi/secret", { user: "owner", body: { secret: KOFI_TOKEN } })).status).toBe(200);
  });

  it("answers 404 for a service that the page did not connect", async (): Promise<void> => {
    const response = await call("PUT", "tips/kofi/secret", { user: "owner", body: { secret: KOFI_TOKEN } });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "tip_not_connected" });
  });
});

describe("DELETE /api/tips/:service", (): void => {
  it("removes the connection: the URL stops, the secret goes, and the ledger entries stay", async (): Promise<void> => {
    const { key } = await connect("kofi");
    expect((await call("PUT", "tips/kofi/secret", { user: "owner", body: { secret: KOFI_TOKEN } })).status).toBe(200);
    await env.DB.prepare(
      `INSERT INTO tip_ledger (streamer_id,service,external_id,kind,amount,currency,occurred_at,created_at)
        VALUES (?,'kofi','m-1','tip',1000000,'EUR',1,1)`,
    )
      .bind(page)
      .run();
    await connect("kofi", "rival");
    const response = await call("DELETE", "tips/kofi", { user: "owner" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ tip: { service: "kofi", available: true, connection: null } });
    expect(await kofiHook(key)).toBe(404);
    expect(await env.DB.prepare("SELECT streamer_id FROM tip_connections").all()).toMatchObject({
      results: [{ streamer_id: rivalPage }],
    });
    expect(await env.DB.prepare("SELECT count(*) AS n FROM tip_ledger").first("n")).toBe(1);
    expect((await audits()).at(-1)).toEqual({
      action: "tip_disconnected",
      actor_id: "owner",
      streamer_id: page,
      metadata: '{"service":"kofi"}',
    });
    const again = await call("DELETE", "tips/kofi", { user: "owner", body: {} });
    expect(again.status).toBe(404);
    expect(await again.json()).toMatchObject({ code: "tip_not_connected" });
    // A new connection gives a new URL.
    expect((await connect("kofi")).key).not.toBe(key);
  });

  it("works on a frozen page: it only removes access", async (): Promise<void> => {
    await env.DB.prepare("UPDATE streamers SET status='active' WHERE id=?").bind(frozenPage).run();
    await connect("bmc", "frozen");
    await env.DB.prepare("UPDATE streamers SET status='frozen' WHERE id=?").bind(frozenPage).run();
    expect((await call("DELETE", "tips/bmc", { user: "frozen" })).status).toBe(200);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM tip_connections").first("n")).toBe(0);
  });
});

describe("the guards of each change", (): void => {
  const writes: { method: string; path: string; body?: unknown }[] = [
    { method: "POST", path: "tips/kofi/connect", body: {} },
    { method: "POST", path: "tips/kofi/rotate", body: {} },
    { method: "PUT", path: "tips/kofi/secret", body: { secret: KOFI_TOKEN } },
    { method: "DELETE", path: "tips/kofi" },
  ];

  it("need a sign-in and the owner's own page", async (): Promise<void> => {
    for (const write of writes) {
      expect((await call(write.method, write.path, { body: write.body })).status, write.path).toBe(401);
      expect((await call(write.method, write.path, { user: "viewer", body: write.body })).status, write.path).toBe(404);
    }
    // The rival's connection is not the owner's: each change of the owner answers 404 and leaves it as it is.
    const rival = await connect("kofi", "rival");
    for (const write of writes.slice(1)) {
      const response = await call(write.method, write.path, { user: "owner", body: write.body });
      expect(response.status, write.path).toBe(404);
    }
    expect(await tipConnectionForKey(env, "kofi", rival.key)).toMatchObject({ streamerId: rivalPage, secret: null });
  });

  it("need a request from this site", async (): Promise<void> => {
    await connect("kofi");
    for (const write of writes) {
      const variants: Record<string, string>[] = [
        { Origin: "https://evil.example" },
        { Origin: origin, "Sec-Fetch-Site": "cross-site" },
        // A browser form of another site can send the cookie without an Origin.
        {},
      ];
      for (const headers of variants)
        expect(await foreignWrite(write.method, write.path, headers), `${write.path} ${JSON.stringify(headers)}`).toBe(
          403,
        );
    }
    expect((await tips())[0].connection).toMatchObject({ secretSaved: false });
  });

  it("need a recent sign-in", async (): Promise<void> => {
    await connect("kofi");
    await staleSession("owner");
    for (const write of writes) {
      const response = await call(write.method, write.path, { user: "owner", body: write.body });
      expect(response.status, write.path).toBe(403);
      expect(await response.json()).toEqual({
        error: "Sign in again to change tip services.",
        code: "reauth_required",
      });
    }
    // Reading the state needs no recent sign-in.
    expect((await tips())[0].connection).not.toBeNull();
  });

  it("refuse a frozen or a suspended page, except the disconnect of a frozen page", async (): Promise<void> => {
    for (const [user, code] of [
      ["frozen", "page_frozen"],
      ["suspended", "page_suspended"],
    ] as const)
      for (const write of writes.slice(0, 3)) {
        const response = await call(write.method, write.path, { user, body: write.body });
        expect(response.status, `${user} ${write.path}`).toBe(423);
        expect(await response.json()).toMatchObject({ code });
      }
    expect(await env.DB.prepare("SELECT count(*) AS n FROM tip_connections").first("n")).toBe(0);
  });

  it("count against the content quota of 6 changes each minute", async (): Promise<void> => {
    await startOfQuotaWindow(env.DB);
    await connect("kofi");
    await connect("bmc");
    for (let index = 0; index < 4; index++)
      expect((await call("POST", "tips/kofi/rotate", { user: "owner", body: {} })).status).toBe(200);
    expect((await call("POST", "tips/kofi/rotate", { user: "owner", body: {} })).status).toBe(429);
    expect((await call("DELETE", "tips/bmc", { user: "owner" })).status).toBe(429);
    expect((await tips())[1].connection).not.toBeNull();
  });

  it("never log the key, its hash, or the secret", async (): Promise<void> => {
    const calls: unknown[][] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]): void => {
        calls.push(args);
      });
    const { key } = await connect("kofi");
    await call("PUT", "tips/kofi/secret", { user: "owner", body: { secret: KOFI_TOKEN } });
    await call("PUT", "tips/kofi/secret", { user: "owner", body: { secret: "bad secret value" } });
    const rotated = await (await call("POST", "tips/kofi/rotate", { user: "owner", body: {} })).json<{ url: string }>();
    await call("POST", "tips/kofi/connect", { user: "owner", body: {} });
    await kofiHook(key);
    await kofiHook(URL_PATTERN.exec(rotated.url)?.[2] ?? "", "wrong-token-1");
    await call("DELETE", "tips/kofi", { user: "owner" });
    const text: string = JSON.stringify(calls);
    const newKey: string = URL_PATTERN.exec(rotated.url)?.[2] ?? "";
    for (const value of [key, newKey, await hashOverlayKey(key), await hashOverlayKey(newKey), KOFI_TOKEN])
      expect(text).not.toContain(value);
    expect(text).not.toContain("bad secret value");
  });
});
