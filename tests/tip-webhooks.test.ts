import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../app/env";
import type { ActivitySupport } from "../app/lib/activity";
import { DEFAULT_RULES } from "../app/lib/alerts";
import { DEFAULT_LAYERS, emptyCells, storedLayersText, type OverlayLayers } from "../app/lib/overlay-layers";
import { tipSupport, type TipService } from "../app/lib/tips";
import { ChannelIngest } from "../app/server/channel-ingest";
import { createTipConnection, rotateTipKey, saveTipSecret } from "../app/server/tip-connections.server";
import { TIP_SEND_WINDOW_MS, recordTip, repairTips } from "../app/server/tip-ledger.server";
import { MAX_TIP_BODY_BYTES, tipWebhookResponse } from "../app/server/tip-webhooks.server";
import { createTestDatabase, type TestDatabase } from "./helpers/database";
import { installWorkersRuntime, RoomNamespace, serverSocketOf, type FakeSocket } from "./helpers/room";

vi.mock("cloudflare:workers", () => import("./helpers/room"));

/** The webhooks of Ko-fi and Buy Me a Coffee, the tip ledger, and the tip event in the ingest object of the page. */

const T0 = 1_800_000_000_000;
const origin = "https://tips.example.test";
const page = "70000000-0000-4000-8000-000000000001";
const client = "client-address-hash";
const tokenKeys = `k1:${btoa(String.fromCodePoint(...new Uint8Array(32).fill(7)))}`;
const KOFI_TOKEN = "test-kofi-token";
const BMC_SECRET = "test-bmc-secret";
/** Values that no log may have. */
const NAME = "Zoë Supporter";
const NOTE = "Private note for the stream";

let database: TestDatabase;
let env: AppEnv;
let rooms: RoomNamespace<ChannelIngest>;
/** The path of each call to the ingest object, and the body of each `/tip` call. */
let ingestPaths: string[];
let tipBodies: ActivitySupport[];
/** How the next calls to `/tip` fail: a status, `throw`, or null for no failure. */
let tipFailures: (number | "throw")[];
/** The delivery IDs whose send always fails, as for a page whose alert host cannot read its layers. */
let failingTips: Set<string>;
const limiter = { keys: [] as string[], refused: null as string | null };
let keys: Record<TipService, string>;

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte: number): string => byte.toString(16).padStart(2, "0")).join("");
}

async function hmac(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
}

function kofiData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    verification_token: KOFI_TOKEN,
    message_id: "3a1fac0c-f960-4506-a60e-824979a74e74",
    timestamp: new Date(T0 - 2_000).toISOString(),
    type: "Donation",
    is_public: true,
    from_name: NAME,
    message: NOTE,
    amount: "4.99",
    url: "https://ko-fi.com/Home/CoffeeShop?txid=0a1b2c",
    email: "someone@example.com",
    currency: "USD",
    is_subscription_payment: false,
    is_first_subscription_payment: false,
    kofi_transaction_id: "0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d",
    shop_items: null,
    tier_name: null,
    shipping: null,
    ...overrides,
  };
}

function kofiRequest(data: unknown, key: string = keys.kofi, path?: string): Request {
  const body = `data=${encodeURIComponent(typeof data === "string" ? data : JSON.stringify(data))}`;
  return new Request(`${origin}${path ?? `/hooks/tips/kofi/${key}`}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
}

function bmcPayload(
  type: string = "donation.created",
  data: Record<string, unknown> = {},
  liveMode = true,
): Record<string, unknown> {
  return {
    type,
    live_mode: liveMode,
    attempt: 1,
    created: Math.floor(T0 / 1000),
    event_id: 1,
    data: {
      id: 58,
      amount: 5,
      object: "payment",
      status: "succeeded",
      message: "Someone bought you a coffee",
      currency: "USD",
      refunded: "false",
      created_at: Math.floor(T0 / 1000) - 2,
      note_hidden: "false",
      refunded_at: null,
      support_note: NOTE,
      support_type: "Supporter",
      supporter_name: NAME,
      supporter_name_type: "default",
      transaction_id: "pi_3Mc51bJEtINljGAa0zVykgUE",
      application_fee: "0.25",
      supporter_id: 2345,
      supporter_email: "someone@example.com",
      total_amount_charged: "5.45",
      coffee_count: 1,
      coffee_price: 5,
      ...data,
    },
  };
}

async function bmcRequest(
  payload: unknown,
  options: { key?: string; secret?: string; signature?: string; body?: string } = {},
): Promise<Request> {
  const body = options.body ?? JSON.stringify(payload);
  return new Request(`${origin}/hooks/tips/bmc/${options.key ?? keys.bmc}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-signature-sha256": options.signature ?? (await hmac(options.secret ?? BMC_SECRET, body)),
    },
    body,
  });
}

/** The status of a webhook answer, also of a refusal. */
async function send(request: Request, now: number = T0): Promise<number> {
  try {
    return (await tipWebhookResponse(request, env, new URL(request.url).pathname, client, now)).status;
  } catch (error: unknown) {
    return (error as { status: number }).status;
  }
}

interface LedgerRow {
  service: string;
  external_id: string;
  kind: string;
  amount: number;
  currency: string;
  fee: number | null;
  supporter_name: string | null;
  message: string | null;
  occurred_at: number;
  created_at: number;
  delivered_at: number | null;
}

async function ledger(): Promise<LedgerRow[]> {
  const rows = await env.DB.prepare(
    `SELECT service, external_id, kind, amount, currency, fee, supporter_name, message, occurred_at, created_at,
        delivered_at FROM tip_ledger ORDER BY service, external_id, kind`,
  ).all<LedgerRow>();
  return rows.results;
}

async function listen(): Promise<FakeSocket> {
  const response = await rooms
    .get(rooms.idFromName(page))
    .fetch(`https://channel-ingest.internal/subscribe?streamerId=${page}`, {
      headers: { Upgrade: "websocket", "X-SB-Owner": "1" },
    });
  expect(response.status).toBe(101);
  return serverSocketOf(response.webSocket);
}

function post(path: string, body: unknown): Promise<Response> {
  return rooms.get(rooms.idFromName(page)).fetch(`https://channel-ingest.internal/${path}?streamerId=${page}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function tipEvents(socket: FakeSocket): ActivitySupport[] {
  return socket.ofType<{ event: ActivitySupport }>("event").map((message) => message.event);
}

function supportRows(): string[] {
  return rooms
    .entry(page)
    .state.storage.sql.exec<{ id: string }>("SELECT id FROM support ORDER BY seq")
    .toArray()
    .map((row: { id: string }): string => row.id);
}

/** `real` with a `prepare` that records each statement, and throws for a statement that matches `fail`. */
function watchedDatabase(real: D1Database, statements: string[], fail: RegExp | null = null): D1Database {
  return new Proxy(real, {
    get(target: D1Database, key: string | symbol): unknown {
      if (key === "prepare")
        return (sql: string): D1PreparedStatement => {
          statements.push(sql);
          if (fail?.test(sql)) throw new Error("D1 down");
          return target.prepare(sql);
        };
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

function alertsLayers(): OverlayLayers {
  return {
    ...DEFAULT_LAYERS,
    alerts: { enabled: true, rules: DEFAULT_RULES },
    cells: { horizontal: { ...emptyCells(), alerts: { c: 0, r: 0, w: 16, h: 3 } }, vertical: emptyCells() },
  };
}

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
});

afterAll(async (): Promise<void> => database.dispose());

beforeEach(async (): Promise<void> => {
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  installWorkersRuntime();
  ingestPaths = [];
  tipBodies = [];
  tipFailures = [];
  failingTips = new Set<string>();
  limiter.keys = [];
  limiter.refused = null;
  const namespace = new RoomNamespace((state) => new ChannelIngest(state as unknown as DurableObjectState, env));
  rooms = namespace;
  env = {
    DB: database.db,
    IMAGES: database.bucket,
    POLL_ROOMS: {} as DurableObjectNamespace,
    CHANNEL_INGEST: {
      idFromName: (name: string) => namespace.idFromName(name),
      get: (id: { name: string }) => ({
        fetch: async (input: string, init?: RequestInit): Promise<Response> => {
          const path: string = new URL(input).pathname;
          ingestPaths.push(path);
          if (path === "/tip") {
            const body = JSON.parse(init?.body as string) as ActivitySupport;
            tipBodies.push(body);
            if (failingTips.has(body.deliveryId)) return new Response(null, { status: 503 });
            const failure = tipFailures.shift();
            if (failure === "throw") throw new TypeError("object unreachable");
            if (failure !== undefined) return new Response(null, { status: failure });
          }
          return namespace.get(id).fetch(input, init);
        },
      }),
    } as unknown as DurableObjectNamespace,
    REQUEST_LIMITER: {
      limit: ({ key }: { key: string }): Promise<{ success: boolean }> => {
        limiter.keys.push(key);
        return Promise.resolve({ success: !(limiter.refused !== null && key.startsWith(limiter.refused)) });
      },
    },
    APP_ORIGIN: origin,
    BETTER_AUTH_SECRET: "x".repeat(40),
    CHANNEL_TOKEN_KEYS: tokenKeys,
  };
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare(
      "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('owner','O','o@x.test',1,1,1)",
    ),
    env.DB.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES (?,'owner','tip_page','Host')").bind(page),
    env.DB.prepare("INSERT INTO overlay_state (streamer_id,layers,revision,updated_at) VALUES (?,?,0,1)").bind(
      page,
      storedLayersText(alertsLayers()),
    ),
  ]);
  keys = { kofi: await createTipConnection(env, page, "kofi"), bmc: await createTipConnection(env, page, "bmc") };
  await saveTipSecret(env, page, "kofi", KOFI_TOKEN);
  await saveTipSecret(env, page, "bmc", BMC_SECRET);
});

afterEach((): void => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("a Ko-fi donation", (): void => {
  it("makes one ledger entry and one tip event in micros, and sets `delivered_at`", async (): Promise<void> => {
    const socket = await listen();
    expect(await send(kofiRequest(kofiData()))).toBe(200);
    expect(await ledger()).toEqual([
      {
        service: "kofi",
        external_id: "3a1fac0c-f960-4506-a60e-824979a74e74",
        kind: "tip",
        amount: 4_990_000,
        currency: "USD",
        fee: null,
        supporter_name: NAME,
        message: NOTE,
        occurred_at: T0 - 2_000,
        created_at: T0,
        delivered_at: T0,
      },
    ]);
    expect(tipEvents(socket)).toEqual([
      {
        kind: "tip",
        id: "direct:tip:kofi:3a1fac0c-f960-4506-a60e-824979a74e74",
        platform: "direct",
        deliveryId: "tip:kofi:3a1fac0c-f960-4506-a60e-824979a74e74",
        sender: { id: "tip:kofi:3a1fac0c-f960-4506-a60e-824979a74e74", displayName: NAME },
        anonymous: false,
        amount: 4_990_000,
        currency: "USD",
        text: NOTE,
        sentAt: T0 - 2_000,
        receivedAt: T0,
        replay: false,
      },
    ]);
    expect(supportRows()).toEqual(["direct:tip:kofi:3a1fac0c-f960-4506-a60e-824979a74e74"]);
  });

  it("sent two times, then replayed, makes one ledger entry and one recognition event", async (): Promise<void> => {
    const socket = await listen();
    expect(await send(kofiRequest(kofiData()))).toBe(200);
    vi.setSystemTime(T0 + 5_000);
    expect(await send(kofiRequest(kofiData()), T0 + 5_000)).toBe(200);
    // The owner replays the alert of the tip: the object uses the stored event and writes nothing to the ledger.
    await post("alerts", { op: "replay", id: "direct:tip:kofi:3a1fac0c-f960-4506-a60e-824979a74e74" });
    expect(await ledger()).toHaveLength(1);
    expect(tipEvents(socket).map((event) => event.id)).toEqual([
      "direct:tip:kofi:3a1fac0c-f960-4506-a60e-824979a74e74",
    ]);
    expect(supportRows()).toHaveLength(1);
    // The second delivery found the entry delivered: it sent nothing.
    expect(tipBodies).toHaveLength(1);
  });

  it("keeps no name and no message when the supporter is not public", async (): Promise<void> => {
    const socket = await listen();
    expect(await send(kofiRequest(kofiData({ is_public: false })))).toBe(200);
    expect(await ledger()).toMatchObject([{ supporter_name: null, message: null, amount: 4_990_000 }]);
    const [event] = tipEvents(socket);
    expect(event).toMatchObject({ sender: null, anonymous: true });
    expect(event).not.toHaveProperty("text");
    // The alert of the tip shows the word for Anonymous: it has no name and no message.
    const alert = socket.ofType<{ current: Record<string, unknown> | null }>("alerts").at(-1)?.current;
    expect(alert).toMatchObject({ kind: "tip", anonymous: true, name: null, amount: 4_990_000, currency: "USD" });
    expect(alert).not.toHaveProperty("text");
    expect(JSON.stringify(socket.sent)).not.toContain(NAME);
    expect(JSON.stringify(socket.sent)).not.toContain(NOTE);
  });

  it("plays the alert of the tip with the name, the amount and the currency, and never the message", async (): Promise<void> => {
    const socket = await listen();
    expect(await send(kofiRequest(kofiData()))).toBe(200);
    const alert = socket.ofType<{ current: Record<string, unknown> | null }>("alerts").at(-1)?.current;
    expect(alert).toMatchObject({
      id: "direct:tip:kofi:3a1fac0c-f960-4506-a60e-824979a74e74",
      origin: "live",
      kind: "tip",
      platform: "direct",
      name: NAME,
      anonymous: false,
      amount: 4_990_000,
      currency: "USD",
      banner: true,
    });
    // The message stays in the activity list of the owner. It never goes on stream with an alert.
    expect(alert).not.toHaveProperty("text");
    expect(tipEvents(socket)[0]?.text).toBe(NOTE);
  });

  it("makes no entry for a type that version 1 does not use", async (): Promise<void> => {
    for (const type of ["Subscription", "Shop Order", "Commission"])
      expect(await send(kofiRequest(kofiData({ type, message_id: `m-${type.length}` })))).toBe(200);
    expect(await ledger()).toEqual([]);
    expect(ingestPaths).toEqual([]);
  });

  it("refuses a wrong or missing verification token with 401, before it reads any other field", async (): Promise<void> => {
    const socket = await listen();
    expect(await send(kofiRequest(kofiData({ verification_token: "kofi-verification-token-9d1d" })))).toBe(401);
    expect(await send(kofiRequest(kofiData({ verification_token: undefined })))).toBe(401);
    expect(await send(kofiRequest(kofiData({ verification_token: 7 })))).toBe(401);
    // A wrong token with a body that is not a donation is still a 401, not a 400.
    expect(await send(kofiRequest({ verification_token: "wrong", amount: "-1" }))).toBe(401);
    expect(await ledger()).toEqual([]);
    expect(tipEvents(socket)).toEqual([]);
    expect(ingestPaths).not.toContain("/tip");
  });

  it("refuses a form without one valid JSON `data` field with 400", async (): Promise<void> => {
    expect(await send(kofiRequest("{not json"))).toBe(400);
    const two = new Request(`${origin}/hooks/tips/kofi/${keys.kofi}`, {
      method: "POST",
      body: "data=%7B%7D&data=%7B%7D",
    });
    expect(await send(two)).toBe(400);
    const none = new Request(`${origin}/hooks/tips/kofi/${keys.kofi}`, { method: "POST", body: "other=1" });
    expect(await send(none)).toBe(400);
    const binary = new Request(`${origin}/hooks/tips/kofi/${keys.kofi}`, {
      method: "POST",
      body: new Uint8Array([0xff, 0xfe]),
    });
    expect(await send(binary)).toBe(400);
    expect(await ledger()).toEqual([]);
  });

  it("refuses a donation with a bad amount, currency, ID or time after the check, with 400 and no entry", async (): Promise<void> => {
    for (const overrides of [
      { amount: "1.1234567" },
      { amount: "0.00" },
      { amount: "-1.00" },
      { amount: "1e3" },
      { currency: "US" },
      { message_id: "bad id with spaces" },
      { timestamp: "not a time" },
      { is_public: "yes" },
      { type: 5 },
    ])
      expect(await send(kofiRequest(kofiData(overrides)))).toBe(400);
    expect(await ledger()).toEqual([]);
    expect(ingestPaths).toEqual([]);
  });
});

describe("a Buy Me a Coffee event", (): void => {
  it("makes one entry with the fee for a donation, and keeps the name but not a hidden message", async (): Promise<void> => {
    const socket = await listen();
    expect(await send(await bmcRequest(bmcPayload("donation.created", { note_hidden: "true" })))).toBe(200);
    expect(await ledger()).toEqual([
      {
        service: "bmc",
        external_id: "58",
        kind: "tip",
        amount: 5_000_000,
        currency: "USD",
        fee: 250_000,
        supporter_name: NAME,
        message: null,
        occurred_at: T0 - 2_000,
        created_at: T0,
        delivered_at: T0,
      },
    ]);
    const [event] = tipEvents(socket);
    expect(event).toMatchObject({ id: "direct:tip:bmc:58", sender: { displayName: NAME }, anonymous: false });
    expect(event).not.toHaveProperty("text");
    // A boolean flag hides the message too.
    expect(await send(await bmcRequest(bmcPayload("donation.created", { id: 59, note_hidden: true })))).toBe(200);
    expect((await ledger()).find((row) => row.external_id === "59")?.message).toBeNull();
    // A visible note stays.
    expect(await send(await bmcRequest(bmcPayload("donation.created", { id: 60 })))).toBe(200);
    expect((await ledger()).find((row) => row.external_id === "60")?.message).toBe(NOTE);
  });

  it("refuses a bad signature with 401 before the JSON parse, with no entry and no event", async (): Promise<void> => {
    const socket = await listen();
    const parse = vi.spyOn(JSON, "parse");
    expect(await send(await bmcRequest(bmcPayload(), { secret: "another-secret-123" }))).toBe(401);
    expect(await send(await bmcRequest(bmcPayload(), { signature: "" }))).toBe(401);
    // A signature over a body that is not JSON is still a 401: the check comes first.
    expect(await send(await bmcRequest(null, { body: "{not json", signature: "00".repeat(32) }))).toBe(401);
    const bodies = parse.mock.calls.filter(
      ([text]) => typeof text === "string" && /supporter_name|not json/.test(text),
    );
    expect(bodies).toEqual([]);
    expect(await ledger()).toEqual([]);
    expect(tipEvents(socket)).toEqual([]);
    expect(ingestPaths).not.toContain("/tip");
  });

  it("accepts a signature in upper-case hex", async (): Promise<void> => {
    const body = JSON.stringify(bmcPayload());
    const signature = (await hmac(BMC_SECRET, body)).toUpperCase();
    expect(await send(await bmcRequest(null, { body, signature }))).toBe(200);
    expect(await ledger()).toHaveLength(1);
  });

  it("answers 200 with no entry for the test event of a refund and for an event that version 1 does not use", async (): Promise<void> => {
    const socket = await listen();
    expect(await send(await bmcRequest(bmcPayload("donation.refunded", {}, false)))).toBe(200);
    for (const type of ["membership.started", "extra_purchase.created", "wishlist.paid"]) {
      expect(await send(await bmcRequest({ type, live_mode: true, data: { id: 1 } }))).toBe(200);
      expect(await send(await bmcRequest({ type, live_mode: false, data: { id: 1 } }))).toBe(200);
    }
    expect(await ledger()).toEqual([]);
    expect(tipEvents(socket)).toEqual([]);
    expect(ingestPaths).toEqual([]);
  });

  it("plays the test alert of a tip for a signed test event of a donation, with no entry and no tip event", async (): Promise<void> => {
    const socket = await listen();
    expect(await send(await bmcRequest(bmcPayload("donation.created", {}, false)))).toBe(200);
    expect(await ledger()).toEqual([]);
    expect(tipEvents(socket)).toEqual([]);
    expect(ingestPaths).toEqual(["/alerts"]);
    // The fixed sample of a tip plays, as the test of the owner: never the name, the note or the amount of the event.
    const states = socket.ofType<{ current: Record<string, unknown> | null }>("alerts");
    expect(states.at(-1)?.current).toMatchObject({
      origin: "test",
      kind: "tip",
      platform: "direct",
      name: "Mira Kowalska",
      amount: 3_000_000,
      currency: "EUR",
    });
    const sent: string = JSON.stringify(socket.sent);
    for (const value of [NAME, NOTE, "5000000"]) expect(sent).not.toContain(value);
    // A test event with a wrong signature plays nothing.
    const signature = await hmac("another-secret-123", JSON.stringify(bmcPayload("donation.created", {}, false)));
    expect(await send(await bmcRequest(bmcPayload("donation.created", {}, false), { signature }))).toBe(401);
    expect(ingestPaths).toEqual(["/alerts"]);
  });

  it("plays no test alert for a frozen page, and still answers 200", async (): Promise<void> => {
    const warnings: unknown[][] = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]): void => {
      warnings.push(args);
    });
    const socket = await listen();
    await env.DB.prepare("UPDATE streamers SET status='frozen' WHERE id=?").bind(page).run();
    expect(await send(await bmcRequest(bmcPayload("donation.created", {}, false)))).toBe(200);
    expect(ingestPaths).toEqual([]);
    expect(socket.ofType<{ current: unknown }>("alerts").every((state) => state.current === null)).toBe(true);
    expect(warnings).toEqual([["tip_webhook", { service: "bmc", code: "test_refused", status: 423 }]]);
    await env.DB.prepare("UPDATE streamers SET status='active' WHERE id=?").bind(page).run();
  });

  it("makes one refund entry and no event, also for a refund that comes first or two times", async (): Promise<void> => {
    const socket = await listen();
    const refund = bmcPayload("donation.refunded", { refunded: "true", refunded_at: Math.floor(T0 / 1000) - 1 });
    expect(await send(await bmcRequest(refund))).toBe(200);
    expect(await send(await bmcRequest(refund))).toBe(200);
    expect(ingestPaths).toEqual([]);
    expect(await send(await bmcRequest(bmcPayload()))).toBe(200);
    expect(await send(await bmcRequest(refund))).toBe(200);
    const rows = await ledger();
    expect(rows.map((row) => [row.external_id, row.kind, row.amount])).toEqual([
      ["58", "refund", 5_000_000],
      ["58", "tip", 5_000_000],
    ]);
    // The refund keeps no name and no message, and gets no `delivered_at`.
    expect(rows[0]).toMatchObject({ supporter_name: null, message: null, delivered_at: null, occurred_at: T0 - 1_000 });
    expect(tipEvents(socket).map((event) => event.id)).toEqual(["direct:tip:bmc:58"]);
    // A refund without `refunded_at` uses the time of the event.
    const late = bmcPayload("donation.refunded", { id: 61 });
    expect(await send(await bmcRequest(late))).toBe(200);
    expect((await ledger()).find((row) => row.external_id === "61")?.occurred_at).toBe(Math.floor(T0 / 1000) * 1000);
  });

  it("refuses a signed event with a bad payload with 400 and no entry", async (): Promise<void> => {
    expect(await send(await bmcRequest(null, { body: "{not json" }))).toBe(400);
    expect(await send(await bmcRequest({ type: "donation.created" }))).toBe(400);
    for (const data of [
      { amount: "5.0000001" },
      { amount: 0 },
      { amount: -5 },
      { application_fee: "-0.25" },
      { application_fee: "0.1234567" },
      { currency: "dollars" },
      { id: "bad id" },
      { created_at: "never" },
      { note_hidden: "maybe" },
    ])
      expect(await send(await bmcRequest(bmcPayload("donation.created", data)))).toBe(400);
    expect(await ledger()).toEqual([]);
  });

  it("parses decimal strings and a fee of zero without floating point", async (): Promise<void> => {
    expect(
      await send(await bmcRequest(bmcPayload("donation.created", { id: 1, amount: "0.1", application_fee: "0" }))),
    ).toBe(200);
    expect(
      await send(await bmcRequest(bmcPayload("donation.created", { id: 2, amount: 0.3, application_fee: null }))),
    ).toBe(200);
    expect(
      await send(
        await bmcRequest(bmcPayload("donation.created", { id: 3, amount: "1000000.000001", currency: "jpy" })),
      ),
    ).toBe(200);
    expect(
      await send(await bmcRequest(bmcPayload("donation.created", { id: 4, created_at: new Date(T0).toISOString() }))),
    ).toBe(200);
    expect(
      (await ledger()).map((row) => [row.external_id, row.amount, row.fee, row.currency, row.occurred_at]),
    ).toEqual([
      ["1", 100_000, 0, "USD", T0 - 2_000],
      ["2", 300_000, null, "USD", T0 - 2_000],
      ["3", 1_000_000_000_001, 250_000, "JPY", T0 - 2_000],
      ["4", 5_000_000, 250_000, "USD", T0],
    ]);
  });
});

describe("the tip URL", (): void => {
  it("answers 404 for an unknown service, an unknown key, a bad key, and a key that was replaced", async (): Promise<void> => {
    const other = "A".repeat(43);
    expect(await send(kofiRequest(kofiData(), other))).toBe(404);
    expect(await send(kofiRequest(kofiData(), "short"))).toBe(404);
    expect(await send(kofiRequest(kofiData(), keys.kofi, `/hooks/tips/throne/${keys.kofi}`))).toBe(404);
    expect(await send(kofiRequest(kofiData(), keys.kofi, `/hooks/tips/kofi/${keys.kofi}/x`))).toBe(404);
    // The key of the other service does not open this service.
    expect(await send(kofiRequest(kofiData(), keys.bmc))).toBe(404);
    const old: string = keys.kofi;
    keys.kofi = await rotateTipKey(env, page, "kofi");
    expect(await send(kofiRequest(kofiData(), old))).toBe(404);
    expect(await ledger()).toEqual([]);
    expect(await send(kofiRequest(kofiData()))).toBe(200);
  });

  it("refuses a body over 64 KiB with 413 before any other work, also without a Content-Length", async (): Promise<void> => {
    const statements: string[] = [];
    env.DB = watchedDatabase(env.DB, statements);
    const large = "x".repeat(MAX_TIP_BODY_BYTES + 1);
    // An unknown key: the size answers first, so the key is not even looked up.
    const sized = new Request(`${origin}/hooks/tips/kofi/${"B".repeat(43)}`, { method: "POST", body: large });
    expect(await send(sized)).toBe(413);
    const chunks = new ReadableStream<Uint8Array>({
      start(controller): void {
        for (let part = 0; part < 5; part += 1) controller.enqueue(new TextEncoder().encode("y".repeat(16 * 1024)));
        controller.close();
      },
    });
    const streamed = new Request(`${origin}/hooks/tips/bmc/${keys.bmc}`, {
      method: "POST",
      body: chunks,
      duplex: "half",
    } as RequestInit);
    expect(streamed.headers.get("Content-Length")).toBeNull();
    expect(await send(streamed)).toBe(413);
    expect(statements).toEqual([]);
    expect(limiter.keys.filter((key: string) => key.startsWith("tip-url:"))).toEqual([]);
  });

  it("refuses a wrong method or a query", async (): Promise<void> => {
    expect(await send(new Request(`${origin}/hooks/tips/kofi/${keys.kofi}`))).toBe(405);
    expect(await send(kofiRequest(kofiData(), keys.kofi, `/hooks/tips/kofi/${keys.kofi}?x=1`))).toBe(400);
    expect(await send(new Request(`${origin}/hooks/tips/kofi/${keys.kofi}`, { method: "POST" }))).toBe(400);
  });

  it("limits each URL, and counts only a forged refusal against the address", async (): Promise<void> => {
    expect(await send(kofiRequest(kofiData()))).toBe(200);
    expect(limiter.keys).toHaveLength(1);
    expect(limiter.keys[0]).toMatch(/^tip-url:kofi:[0-9a-f]{64}$/);
    expect(limiter.keys[0]).not.toContain(keys.kofi);
    // A full URL limit: 429, and nothing is written.
    limiter.refused = "tip-url:";
    expect(await send(kofiRequest(kofiData({ message_id: "second" })))).toBe(429);
    expect(await ledger()).toHaveLength(1);
    limiter.refused = null;
    limiter.keys = [];
    // Forged refusals count against the address.
    expect(await send(kofiRequest(kofiData({ verification_token: "nope-nope" })))).toBe(401);
    expect(await send(kofiRequest(kofiData(), "C".repeat(43)))).toBe(404);
    expect(limiter.keys.filter((key: string) => key === `tip-ip:${client}`)).toHaveLength(2);
    // A full address limit turns a forged refusal into 429.
    limiter.refused = "tip-ip:";
    expect(await send(kofiRequest(kofiData(), "C".repeat(43)))).toBe(429);
    // A valid notification never counts against the address.
    limiter.keys = [];
    expect(await send(kofiRequest(kofiData({ message_id: "third" })))).toBe(200);
    expect(limiter.keys.filter((key: string) => key.startsWith("tip-ip:"))).toEqual([]);
  });

  it("refuses a connection without a saved secret with 401, and a secret that does not open with 503", async (): Promise<void> => {
    await env.DB.prepare(
      "UPDATE tip_connections SET secret_sealed=NULL, secret_key_id=NULL WHERE service='kofi'",
    ).run();
    expect(await send(kofiRequest(kofiData()))).toBe(401);
    env.CHANNEL_TOKEN_KEYS = `k2:${btoa(String.fromCodePoint(...new Uint8Array(32).fill(8)))}`;
    expect(await send(await bmcRequest(bmcPayload()))).toBe(503);
    expect(await ledger()).toEqual([]);
  });

  it("answers 500 and logs the service when the database fails", async (): Promise<void> => {
    const error = vi.spyOn(console, "error").mockImplementation((): void => undefined);
    env.DB = watchedDatabase(env.DB, [], /tip_connections/);
    await expect(
      tipWebhookResponse(kofiRequest(kofiData()), env, `/hooks/tips/kofi/${keys.kofi}`, client, T0),
    ).rejects.toThrow("D1 down");
    expect(error.mock.calls).toEqual([["tip_webhook", { service: "kofi", code: "unavailable", status: 500 }]]);
  });
});

describe("the send to the ingest object", (): void => {
  it("fails after the ledger write: a retry of the same notification sends the event one time and sets `delivered_at`", async (): Promise<void> => {
    const socket = await listen();
    vi.spyOn(console, "error").mockImplementation((): void => undefined);
    vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    tipFailures = [500];
    expect(await send(kofiRequest(kofiData()))).toBe(503);
    expect(await ledger()).toMatchObject([{ delivered_at: null, created_at: T0 }]);
    expect(tipEvents(socket)).toEqual([]);
    vi.setSystemTime(T0 + 30_000);
    expect(await send(kofiRequest(kofiData()), T0 + 30_000)).toBe(200);
    expect(await ledger()).toMatchObject([{ delivered_at: T0 + 30_000, created_at: T0 }]);
    expect(tipEvents(socket).map((event) => event.id)).toEqual([
      "direct:tip:kofi:3a1fac0c-f960-4506-a60e-824979a74e74",
    ]);
    // A third copy sends nothing.
    expect(await send(kofiRequest(kofiData()), T0 + 31_000)).toBe(200);
    expect(tipBodies).toHaveLength(2);
    // Each send was the same event: the stored entry made it.
    expect(tipBodies[1]).toEqual(tipBodies[0]);
    expect(tipEvents(socket)).toHaveLength(1);
  });

  it("does not send again for an entry that is 10 minutes old, and answers 200 when a resend fails", async (): Promise<void> => {
    vi.spyOn(console, "error").mockImplementation((): void => undefined);
    vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    tipFailures = ["throw", 503];
    expect(await send(kofiRequest(kofiData()))).toBe(503);
    // The resend also fails: the ledger has the entry, so the service gets 200, and the repair goes on.
    expect(await send(kofiRequest(kofiData()), T0 + 60_000)).toBe(200);
    expect(tipBodies).toHaveLength(2);
    expect(await send(kofiRequest(kofiData()), T0 + TIP_SEND_WINDOW_MS)).toBe(200);
    expect(tipBodies).toHaveLength(2);
    expect(await ledger()).toMatchObject([{ delivered_at: null }]);
  });

  it("writes the entry and sends nothing while the activity feed is off", async (): Promise<void> => {
    env.CHANNELS_OFF = "1";
    expect(await send(kofiRequest(kofiData()))).toBe(200);
    expect(await send(kofiRequest(kofiData()), T0 + 1_000)).toBe(200);
    expect(await ledger()).toMatchObject([{ delivered_at: null }]);
    await repairTips(env, T0 + 2 * 60_000);
    expect(ingestPaths).toEqual([]);
  });

  it("makes no event for a suspended page, and still marks the entry delivered", async (): Promise<void> => {
    const socket = await listen();
    await env.DB.prepare("UPDATE streamers SET status='suspended' WHERE id=?").bind(page).run();
    expect(await send(kofiRequest(kofiData()))).toBe(200);
    expect(await ledger()).toMatchObject([{ delivered_at: T0 }]);
    expect(tipEvents(socket)).toEqual([]);
    expect(supportRows()).toEqual([]);
  });

  it("answers 503 from the object while the alert host cannot read the layers, so the send is repaired", async (): Promise<void> => {
    vi.spyOn(console, "error").mockImplementation((): void => undefined);
    vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    const real = env.DB;
    env.DB = watchedDatabase(real, [], /FROM overlay_state/i);
    expect(await send(kofiRequest(kofiData()))).toBe(503);
    env.DB = real;
    expect(await ledger()).toMatchObject([{ delivered_at: null }]);
    await repairTips(env, T0 + 61_000);
    expect(await ledger()).toMatchObject([{ delivered_at: T0 + 61_000 }]);
    expect(supportRows()).toHaveLength(1);
  });
});

describe("the object path of a tip", (): void => {
  const event: ActivitySupport = tipSupport({
    service: "kofi",
    externalId: "abc",
    amount: 1_000_000,
    currency: "EUR",
    supporterName: "A",
    message: null,
    occurredAt: T0,
    createdAt: T0,
  });

  it("takes only a live tip event, and the paths of the controls and of the topic credit take no tip", async (): Promise<void> => {
    const socket = await listen();
    expect((await post("tip", { ...event, replay: true })).status).toBe(400);
    expect((await post("tip", { ...event, id: "direct:tip:throne:abc", deliveryId: "tip:throne:abc" })).status).toBe(
      400,
    );
    expect((await post("tip", { ...event, kind: "topic", amount: null, currency: null })).status).toBe(400);
    expect((await post("tip", { op: "credit", event })).status).toBe(400);
    expect((await post("alerts", event)).status).toBe(400);
    expect((await post("alerts", { op: "credit", event, subject: null })).status).toBe(400);
    expect((await post("alert-credit", { op: "credit", event, subject: null })).status).toBe(400);
    const delivery = { deliveryId: "d1", channelId: "111", events: [event] };
    const channel = await rooms
      .get(rooms.idFromName(page))
      .fetch(`https://channel-ingest.internal/event?streamerId=${page}&platform=twitch`, {
        method: "POST",
        body: JSON.stringify(delivery),
      });
    expect(channel.status).toBe(204);
    expect(tipEvents(socket)).toEqual([]);
    expect(supportRows()).toEqual([]);
    expect((await post("tip", event)).status).toBe(204);
    expect((await post("tip", event)).status).toBe(204);
    expect(tipEvents(socket)).toEqual([event]);
  });

  it("has one caller: the tip ledger of the Worker", async (): Promise<void> => {
    const { readFile, readdir } = await import("node:fs/promises");
    const callers: string[] = [];
    for (const directory of ["app/server", "app/server/api", "app/routes", "worker"]) {
      const files: string[] = await readdir(new URL(`../${directory}/`, import.meta.url)).catch((): string[] => []);
      for (const file of files.filter((name: string) => /\.tsx?$/.test(name))) {
        const text: string = await readFile(new URL(`../${directory}/${file}`, import.meta.url), "utf8");
        if (/callIngest\([^)]*"tip"/s.test(text) || /channel-ingest\.internal\/tip\b/.test(text))
          callers.push(`${directory}/${file}`);
      }
    }
    expect(callers).toEqual(["app/server/tip-ledger.server.ts"]);
  });
});

describe("the scheduled repair", (): void => {
  async function entry(id: string, createdAt: number, deliveredAt: number | null, kind = "tip"): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO tip_ledger (streamer_id,service,external_id,kind,amount,currency,occurred_at,created_at,delivered_at)
        VALUES (?,'kofi',?,?,1000000,'USD',?,?,?)`,
    )
      .bind(page, id, kind, createdAt, createdAt, deliveredAt)
      .run();
  }

  it("sends only the tips without `delivered_at` that are 1 to 10 minutes old", async (): Promise<void> => {
    const now = T0 + 20 * 60_000;
    vi.setSystemTime(now);
    await entry("fresh", now - 59_000, null);
    await entry("one-minute", now - 60_000, null);
    await entry("nine-minutes", now - 9 * 60_000, null);
    await entry("ten-minutes", now - 10 * 60_000, null);
    await entry("old", now - 11 * 60_000, null);
    await entry("delivered", now - 5 * 60_000, now - 5 * 60_000);
    await entry("refund", now - 5 * 60_000, null, "refund");
    await repairTips(env, now);
    expect(tipBodies.map((body) => body.deliveryId).sort()).toEqual(["tip:kofi:nine-minutes", "tip:kofi:one-minute"]);
    const delivered = await env.DB.prepare(
      "SELECT external_id FROM tip_ledger WHERE delivered_at=? ORDER BY external_id",
    )
      .bind(now)
      .all<{ external_id: string }>();
    expect(delivered.results.map((row) => row.external_id)).toEqual(["nine-minutes", "one-minute"]);
  });

  it("logs a failed send and tries again on the next run", async (): Promise<void> => {
    const error = vi.spyOn(console, "error").mockImplementation((): void => undefined);
    await entry("late", T0 - 2 * 60_000, null);
    tipFailures = [500];
    await repairTips(env, T0);
    expect(error.mock.calls).toEqual([["tip_repair_failed", { service: "kofi", code: "ingest_refused", status: 500 }]]);
    await repairTips(env, T0 + 60_000);
    expect(await ledger()).toMatchObject([{ delivered_at: T0 + 60_000 }]);
  });

  it("tries an entry that never failed before entries that keep failing, so they cannot fill each batch", async (): Promise<void> => {
    vi.spyOn(console, "error").mockImplementation((): void => undefined);
    const now = T0 + 20 * 60_000;
    // More entries than one batch that always fail, all older than one tip of a working page.
    for (let index = 0; index < 60; index += 1) {
      const id = `stuck-${String(index).padStart(2, "0")}`;
      failingTips.add(`tip:kofi:${id}`);
      await entry(id, now - 8 * 60_000 + index, null);
    }
    await entry("healthy", now - 2 * 60_000, null);
    await repairTips(env, now);
    await repairTips(env, now + 60_000);
    const healthy = await env.DB.prepare("SELECT delivered_at FROM tip_ledger WHERE external_id='healthy'").first<{
      delivered_at: number | null;
    }>();
    expect(healthy?.delivered_at).toBe(now + 60_000);
    // Each stuck entry was tried at least once in the two runs.
    const tried = new Set(tipBodies.map((body) => body.deliveryId));
    expect([...failingTips].every((id) => tried.has(id))).toBe(true);
  });
});

describe("the logs", (): void => {
  it("have the service, a fixed code, and the status: never a token, a secret, a signature, a name, a message, or an amount", async (): Promise<void> => {
    const calls: unknown[][] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]): void => {
        calls.push(args);
      });
    const signature = await hmac("another-secret-123", JSON.stringify(bmcPayload()));
    await send(kofiRequest(kofiData({ verification_token: "wrong-token-1234" })));
    await send(await bmcRequest(bmcPayload(), { signature }));
    await send(kofiRequest(kofiData({ amount: "1.1234567" })));
    await send(kofiRequest(kofiData(), "D".repeat(43)));
    tipFailures = [500, "throw"];
    await send(kofiRequest(kofiData()));
    await send(await bmcRequest(bmcPayload()));
    await send(kofiRequest(kofiData()), T0 + 1_000);
    await recordTip(
      env,
      {
        streamerId: page,
        service: "bmc",
        kind: "tip",
        externalId: "x",
        amount: 7_770_000,
        currency: "EUR",
        fee: null,
        supporterName: NAME,
        message: NOTE,
        occurredAt: T0,
      },
      T0,
    );
    expect(calls.length).toBeGreaterThan(4);
    const text: string = JSON.stringify(calls);
    for (const secret of [
      KOFI_TOKEN,
      BMC_SECRET,
      "wrong-token-1234",
      signature,
      keys.kofi,
      keys.bmc,
      NAME,
      NOTE,
      "4.99",
      "4990000",
      "7770000",
      "someone@example.com",
    ])
      expect(text).not.toContain(secret);
    for (const [event, fields] of calls) {
      expect(["tip_webhook", "tip_send_failed"]).toContain(event);
      expect(Object.keys(fields as object).sort()).toEqual(["code", "service", "status"]);
    }
  });
});
