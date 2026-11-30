import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AppEnv } from "../app/env";
import { parseMicros, tipDeliveryId, tipEventSchema, tipSupport } from "../app/lib/tips";
import { cleanExpiredData } from "../app/server/cleanup.server";
import {
  createTipConnection,
  rotateTipKey,
  saveTipSecret,
  tipConnectionForKey,
  openTipSecret,
} from "../app/server/tip-connections.server";
import { TIP_MESSAGE_RETENTION_MS } from "../app/server/tip-ledger.server";
import { HttpError } from "../app/server/http.server";
import { hashOverlayKey } from "../app/server/overlay-key.server";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

/** The amounts and the event of a tip, the connection of a page to a tip service, and the retention of the ledger. */

const page = "71000000-0000-4000-8000-000000000001";
const other = "71000000-0000-4000-8000-000000000002";
const tokenKeys = `k1:${btoa(String.fromCodePoint(...new Uint8Array(32).fill(3)))}`;

let database: TestDatabase;
let env: AppEnv;

async function refusal(work: Promise<unknown>): Promise<{ status: number; code: string | undefined }> {
  const error: unknown = await work.then(
    (): null => null,
    (caught: unknown): unknown => caught,
  );
  expect(error).toBeInstanceOf(HttpError);
  return { status: (error as HttpError).status, code: (error as HttpError).code };
}

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
});

afterAll(async (): Promise<void> => database.dispose());

beforeEach(async (): Promise<void> => {
  env = { DB: database.db, CHANNEL_TOKEN_KEYS: tokenKeys } as AppEnv;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare(
      "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('a','A','a@x.test',1,1,1), ('b','B','b@x.test',1,1,1)",
    ),
    env.DB.prepare(
      "INSERT INTO streamers (id,owner_id,handle,name) VALUES (?,'a','tip_a','A'), (?,'b','tip_b','B')",
    ).bind(page, other),
  ]);
});

describe("an amount in micros", (): void => {
  it("parses decimal text and numbers with integer arithmetic", (): void => {
    expect(parseMicros("4.99")).toBe(4_990_000);
    expect(parseMicros("0.1")).toBe(100_000);
    expect(parseMicros("0.000001")).toBe(1);
    expect(parseMicros("1000000.000001")).toBe(1_000_000_000_001);
    expect(parseMicros("007")).toBe(7_000_000);
    // A number keeps its shortest text: 0.1 + 0.2 in floating point would be 0.30000000000000004.
    expect(parseMicros(0.3)).toBe(300_000);
    expect(parseMicros(4.99)).toBe(4_990_000);
    expect(parseMicros(5)).toBe(5_000_000);
    expect(parseMicros("9007199254.740991")).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("refuses more than 6 decimals, zero, a sign, an exponent, separators, and a value over the safe range", (): void => {
    for (const value of [
      "1.1234567",
      "0",
      "0.000000",
      "-1",
      "+1",
      "1e3",
      "1,000.00",
      "1 000",
      " 1",
      "1.",
      ".5",
      "",
      "NaN",
      "9007199254.740992",
      "99999999999999999",
    ])
      expect(parseMicros(value)).toBeNull();
    for (const value of [0, -1, 1e-7, 1e21, Number.NaN, Number.POSITIVE_INFINITY])
      expect(parseMicros(value)).toBeNull();
  });

  it("allows zero only for a fee", (): void => {
    expect(parseMicros("0", true)).toBe(0);
    expect(parseMicros("0.00", true)).toBe(0);
    expect(parseMicros("-0.25", true)).toBeNull();
  });
});

describe("the tip event", (): void => {
  const facts = {
    service: "bmc" as const,
    externalId: "58",
    amount: 5_000_000,
    currency: "USD",
    supporterName: null,
    message: "Hi",
    occurredAt: 1,
    createdAt: 2,
  };

  it("has an ID from the ledger key, and no sender without a name", (): void => {
    expect(tipDeliveryId("kofi", "x")).toBe("tip:kofi:x");
    const event = tipSupport(facts);
    expect(event).toMatchObject({
      id: "direct:tip:bmc:58",
      deliveryId: "tip:bmc:58",
      sender: null,
      anonymous: true,
      text: "Hi",
    });
    expect(tipEventSchema.safeParse(event).success).toBe(true);
  });

  it("is the only body of the object path: no replay, no other kind, no other ID", (): void => {
    const event = tipSupport(facts);
    expect(tipEventSchema.safeParse({ ...event, replay: true }).success).toBe(false);
    expect(tipEventSchema.safeParse({ ...event, id: "direct:topic:x", deliveryId: "topic:x" }).success).toBe(false);
    expect(tipEventSchema.safeParse({ ...event, platform: "twitch", id: "twitch:tip:bmc:58" }).success).toBe(false);
    expect(tipEventSchema.safeParse({ kind: "chat" }).success).toBe(false);
    // A delivery ID of 64 characters fits the limits of a support event.
    const long = tipSupport({ ...facts, externalId: "a".repeat(64) });
    expect(long.id.length).toBeLessThanOrEqual(160);
    expect(tipEventSchema.safeParse(long).success).toBe(true);
  });
});

describe("the connection of a page to a tip service", (): void => {
  it("gives the key one time and keeps only its hash", async (): Promise<void> => {
    const key: string = await createTipConnection(env, page, "kofi", 10);
    expect(key).toMatch(/^[\w-]{43}$/);
    const row = await env.DB.prepare("SELECT * FROM tip_connections WHERE streamer_id=?")
      .bind(page)
      .first<Record<string, unknown>>();
    expect(row).toEqual({
      streamer_id: page,
      service: "kofi",
      key_hash: await hashOverlayKey(key),
      secret_sealed: null,
      secret_key_id: null,
      created_at: 10,
      updated_at: 10,
    });
    expect(JSON.stringify(row)).not.toContain(key);
    expect(await tipConnectionForKey(env, "kofi", key)).toEqual({ streamerId: page, service: "kofi", secret: null });
    // A second connection of the same service is refused. Another service and another page can connect.
    expect(await refusal(createTipConnection(env, page, "kofi"))).toEqual({ status: 409, code: "tip_connected" });
    const bmc: string = await createTipConnection(env, page, "bmc");
    const second: string = await createTipConnection(env, other, "kofi");
    expect(new Set([key, bmc, second]).size).toBe(3);
  });

  it("makes a new URL: the old key stops at once", async (): Promise<void> => {
    const old: string = await createTipConnection(env, page, "bmc", 10);
    const key: string = await rotateTipKey(env, page, "bmc", 20);
    expect(key).not.toBe(old);
    expect(await tipConnectionForKey(env, "bmc", old)).toBeNull();
    expect(await tipConnectionForKey(env, "bmc", key)).toMatchObject({ streamerId: page });
    // The key does not open another service.
    expect(await tipConnectionForKey(env, "kofi", key)).toBeNull();
    expect(await tipConnectionForKey(env, "bmc", "not-a-key")).toBeNull();
    expect(await refusal(rotateTipKey(env, other, "bmc"))).toEqual({ status: 404, code: "tip_not_connected" });
    expect(
      await env.DB.prepare("SELECT updated_at FROM tip_connections WHERE streamer_id=?").bind(page).first("updated_at"),
    ).toBe(20);
  });

  it("saves the secret encrypted for its page and service", async (): Promise<void> => {
    const key: string = await createTipConnection(env, page, "kofi");
    await saveTipSecret(env, page, "kofi", "first-secret-value", 30);
    await saveTipSecret(env, page, "kofi", "second-secret-value", 40);
    const row = await env.DB.prepare("SELECT secret_sealed, secret_key_id, updated_at FROM tip_connections").first<{
      secret_sealed: string;
      secret_key_id: string;
      updated_at: number;
    }>();
    expect(row).toMatchObject({ secret_key_id: "k1", updated_at: 40 });
    expect(row?.secret_sealed).not.toContain("secret-value");
    const connection = await tipConnectionForKey(env, "kofi", key);
    expect(connection?.secret).not.toBeNull();
    if (!connection?.secret) return;
    expect(await openTipSecret(env, connection, connection.secret)).toBe("second-secret-value");
    // A copy in the row of another page does not open.
    expect(await openTipSecret(env, { ...connection, streamerId: other }, connection.secret)).toBeNull();
    expect(await openTipSecret(env, { ...connection, service: "bmc" }, connection.secret)).toBeNull();
  });

  it("refuses a secret that is not valid, a page without the connection, and a deployment without keys", async (): Promise<void> => {
    await createTipConnection(env, page, "kofi");
    for (const secret of ["short", "has space inside", "x".repeat(257), "naïve-secret"])
      expect(await refusal(saveTipSecret(env, page, "kofi", secret))).toEqual({
        status: 400,
        code: "tip_secret_invalid",
      });
    expect(await refusal(saveTipSecret(env, other, "kofi", "valid-secret-1"))).toEqual({
      status: 404,
      code: "tip_not_connected",
    });
    const off = { ...env, CHANNEL_TOKEN_KEYS: undefined };
    expect(await refusal(saveTipSecret(off, page, "kofi", "valid-secret-1"))).toEqual({
      status: 503,
      code: "tip_unavailable",
    });
    expect(await env.DB.prepare("SELECT secret_sealed FROM tip_connections").first("secret_sealed")).toBeNull();
  });
});

describe("the tip data of a page", (): void => {
  async function tip(streamerId: string, id: string, createdAt: number, message: string | null): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO tip_ledger (streamer_id,service,external_id,kind,amount,currency,supporter_name,message,occurred_at,
          created_at) VALUES (?,'kofi',?,'tip',2500000,'EUR','Fan',?,?,?)`,
    )
      .bind(streamerId, id, message, createdAt, createdAt)
      .run();
  }

  it("keeps the message for 90 days, and keeps the amount and the name after that", async (): Promise<void> => {
    const now = 1_800_000_000_000;
    await tip(page, "old", now - TIP_MESSAGE_RETENTION_MS - 1, "Old note");
    await tip(page, "edge", now - TIP_MESSAGE_RETENTION_MS, "Edge note");
    await tip(page, "new", now - 1_000, "New note");
    await cleanExpiredData(env, now);
    const rows = await env.DB.prepare(
      "SELECT external_id, amount, currency, supporter_name, message FROM tip_ledger ORDER BY external_id",
    ).all();
    expect(rows.results).toEqual([
      { external_id: "edge", amount: 2_500_000, currency: "EUR", supporter_name: "Fan", message: "Edge note" },
      { external_id: "new", amount: 2_500_000, currency: "EUR", supporter_name: "Fan", message: "New note" },
      { external_id: "old", amount: 2_500_000, currency: "EUR", supporter_name: "Fan", message: null },
    ]);
  });

  it("goes with the page: a page delete removes its connections and its ledger entries", async (): Promise<void> => {
    await createTipConnection(env, page, "kofi");
    await createTipConnection(env, other, "kofi");
    await tip(page, "a", 1, null);
    await tip(other, "b", 1, null);
    await env.DB.prepare("DELETE FROM streamers WHERE id=?").bind(page).run();
    expect((await env.DB.prepare("SELECT streamer_id FROM tip_connections").all()).results).toEqual([
      { streamer_id: other },
    ]);
    expect((await env.DB.prepare("SELECT streamer_id FROM tip_ledger").all()).results).toEqual([
      { streamer_id: other },
    ]);
  });

  it("refuses an entry that breaks the rules of the table", async (): Promise<void> => {
    const insert = (amount: number, currency: string, fee: number | null): Promise<unknown> =>
      env.DB.prepare(
        `INSERT INTO tip_ledger (streamer_id,service,external_id,kind,amount,currency,fee,occurred_at,created_at)
          VALUES (?,'kofi','x','tip',?,?,?,1,1)`,
      )
        .bind(page, amount, currency, fee)
        .run();
    await expect(insert(0, "USD", null)).rejects.toThrow();
    await expect(insert(1, "usd", null)).rejects.toThrow();
    await expect(insert(1, "USD", -1)).rejects.toThrow();
    await insert(1, "USD", 0);
    await expect(insert(1, "USD", 0)).rejects.toThrow();
  });
});
