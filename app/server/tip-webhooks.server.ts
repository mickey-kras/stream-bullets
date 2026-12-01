import { z } from "zod";
import { TIP_SERVICES } from "../../db/enums";
import type { AppEnv } from "../env";
import { TIP_EXTERNAL_ID, TIP_MESSAGE_LENGTH, TIP_NAME_LENGTH, parseMicros, type TipService } from "../lib/tips";
import { cut } from "../lib/alerts";
import { controlAlerts } from "./alert-control.server";
import type { SealedSecret } from "./channel-tokens.server";
import { HttpError, readBody } from "./http.server";
import { constantTimeEqual, hashOverlayKey, hex } from "./overlay-key.server";
import { TIP_KEY, openTipSecret, tipConnectionForKey, type TipConnection } from "./tip-connections.server";
import { recordTip, type TipEntry, type TipResult } from "./tip-ledger.server";

/**
 * The webhook of a tip service: `POST /hooks/tips/:service/:key` (docs/tip-services.md, "Security"). The Worker
 * refuses a body over 64 KiB first. It then finds the connection by the hash of the key and checks the
 * notification: the HMAC of the raw body for Buy Me a Coffee, the verification token for Ko-fi. Only a checked
 * notification is parsed further, written to the ledger, or sent. The logs have the service, a fixed code, and the
 * HTTP status: never a token, a secret, a signature, a name, a message, an email address, or an amount. A signed
 * test event of Buy Me a Coffee plays the test alert of a tip and makes no entry.
 */

export const MAX_TIP_BODY_BYTES = 64 * 1024;
const TIP_PATH: RegExp = /^\/hooks\/tips\/([^/]*)\/([^/]*)$/;
/** The Buy Me a Coffee events that make an entry. Each other event gets 200 and makes no entry. */
const BMC_EVENTS: ReadonlySet<string> = new Set(["donation.created", "donation.refunded"]);

/** True for a path of a tip webhook. Such a path never reaches the router. */
export function isTipHook(path: string): boolean {
  return path.startsWith("/hooks/tips/");
}

/** The fixed codes of the log. */
type TipCode =
  | "method"
  | "size"
  | "unknown_url"
  | "limited"
  | "secret_missing"
  | "secret_unreadable"
  | "signature"
  | "token"
  | "payload"
  | "unavailable"
  | "send_failed"
  | "test_refused";

/**
 * A refused notification. `forged` marks what a sender without the URL or the secret causes: only those count
 * against the limit of the address. A bad payload behind a valid check comes from the service itself.
 */
class TipRefused extends HttpError {
  constructor(
    status: number,
    message: string,
    readonly reason: TipCode,
    readonly forged: boolean,
  ) {
    super(status, message);
  }
}

function refused(status: 400 | 401 | 404 | 405 | 413 | 429 | 503, reason: TipCode, forged: boolean): TipRefused {
  const messages: Record<typeof status, string> = {
    400: "Invalid payload.",
    401: "Invalid signature.",
    404: "Not found.",
    405: "Method not allowed.",
    413: "Request is too large.",
    429: "Too many requests. Please try again in a minute.",
    503: "Tips are unavailable.",
  };
  return new TipRefused(status, messages[status], reason, forged);
}

function logTip(service: TipService | "unknown", code: TipCode, status: number): void {
  if (status >= 500) console.error("tip_webhook", { service, code, status });
  else console.warn("tip_webhook", { service, code, status });
}

/** The text of a name or a message: at most `max` characters, and null when it is empty. */
function clean(value: string | null | undefined, max: number): string | null {
  const text: string = cut((value ?? "").trim(), max);
  return text === "" ? null : text;
}

/** A time in milliseconds: Unix seconds, or a date text. Null when it is not a valid time. */
function timeOf(value: number | string): number | null {
  const time: number = typeof value === "number" || /^\d{1,12}$/.test(value) ? Number(value) * 1000 : Date.parse(value);
  return Number.isSafeInteger(time) && time >= 0 ? time : null;
}

const decimal = z.union([z.string().max(32), z.number()]);
const currency = z
  .string()
  .regex(/^[A-Za-z]{3}$/)
  .transform((value: string): string => value.toUpperCase());
const time = z.union([z.number().int().nonnegative(), z.string().max(64)]);

// Ko-fi --------------------------------------------------------------------------------------------------------------

/** The token alone: the check reads no other field before it passes. */
const kofiTokenSchema = z.object({ verification_token: z.string().max(256) });
const kofiTypeSchema = z.object({ type: z.string().max(64) });
/** The fields of a Ko-fi donation that StreamBullets keeps. The parse drops each other field. */
const kofiDonationSchema = z.object({
  message_id: z.string().regex(TIP_EXTERNAL_ID),
  timestamp: z.string().max(64),
  is_public: z.boolean(),
  from_name: z.string().max(10_000).nullable().optional(),
  message: z.string().max(10_000).nullable().optional(),
  amount: decimal,
  currency,
});

/** The JSON of the `data` field of a Ko-fi form. Any failure is a 400 before the check. */
function kofiJson(body: Uint8Array<ArrayBuffer>): unknown {
  try {
    const fields = new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(body)).getAll("data");
    if (fields.length !== 1) throw new SyntaxError("One data field");
    return JSON.parse(fields[0]) as unknown;
  } catch {
    throw refused(400, "payload", true);
  }
}

/** Ko-fi: the verification token in the `data` JSON of a form. Null for a type that version 1 does not use. */
function kofiEntry(body: Uint8Array<ArrayBuffer>, connection: TipConnection, secret: string): TipEntry | null {
  const value: unknown = kofiJson(body);
  const token = kofiTokenSchema.safeParse(value);
  if (!token.success || !constantTimeEqual(token.data.verification_token, secret)) throw refused(401, "token", true);
  const type = kofiTypeSchema.safeParse(value);
  if (!type.success) throw refused(400, "payload", false);
  if (type.data.type !== "Donation") return null;
  const parsed = kofiDonationSchema.safeParse(value);
  if (!parsed.success) throw refused(400, "payload", false);
  const donation = parsed.data;
  const amount: number | null = parseMicros(donation.amount);
  const occurredAt: number | null = timeOf(donation.timestamp);
  if (amount === null || occurredAt === null) throw refused(400, "payload", false);
  // `is_public: false`: the supporter asked for privacy. The ledger keeps no name and no message.
  return {
    streamerId: connection.streamerId,
    service: "kofi",
    kind: "tip",
    externalId: donation.message_id,
    amount,
    currency: donation.currency,
    fee: null,
    supporterName: donation.is_public ? clean(donation.from_name, TIP_NAME_LENGTH) : null,
    message: donation.is_public ? clean(donation.message, TIP_MESSAGE_LENGTH) : null,
    occurredAt,
  };
}

// Buy Me a Coffee ----------------------------------------------------------------------------------------------------

const bmcEnvelopeSchema = z.object({ type: z.string().max(64), live_mode: z.boolean(), created: time.optional() });
/** The fields of a Buy Me a Coffee payment that StreamBullets keeps. The parse drops each other field. */
const bmcDataSchema = z.object({
  data: z.object({
    id: z.union([z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), z.string().regex(TIP_EXTERNAL_ID)]),
    amount: decimal,
    currency,
    application_fee: decimal.nullable().optional(),
    supporter_name: z.string().max(10_000).nullable().optional(),
    support_note: z.string().max(10_000).nullable().optional(),
    note_hidden: z
      .union([z.boolean(), z.enum(["true", "false"])])
      .nullable()
      .optional(),
    created_at: time,
    refunded_at: time.nullable().optional(),
  }),
});

async function bmcSignature(secret: string, body: Uint8Array<ArrayBuffer>): Promise<string> {
  const key: CryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, body));
}

/** What a checked notification asks for: an entry, the test alert of a tip, or nothing. */
type Checked = TipEntry | "test" | null;

/**
 * Buy Me a Coffee: HMAC-SHA256 of the raw body, checked before the JSON parse. Null for an event that version 1
 * does not use, and for the test event of a refund. `test` for the test event of a donation (`live_mode: false`).
 */
async function bmcEntry(
  request: Request,
  body: Uint8Array<ArrayBuffer>,
  connection: TipConnection,
  secret: string,
): Promise<Checked> {
  const signature: string = (request.headers.get("x-signature-sha256") ?? "").slice(0, 256).toLowerCase();
  if (!constantTimeEqual(await bmcSignature(secret, body), signature)) throw refused(401, "signature", true);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw refused(400, "payload", false);
  }
  const envelope = bmcEnvelopeSchema.safeParse(value);
  if (!envelope.success) throw refused(400, "payload", false);
  if (!BMC_EVENTS.has(envelope.data.type)) return null;
  if (!envelope.data.live_mode) return envelope.data.type === "donation.created" ? "test" : null;
  const parsed = bmcDataSchema.safeParse(value);
  if (!parsed.success) throw refused(400, "payload", false);
  const data = parsed.data.data;
  const refund: boolean = envelope.data.type === "donation.refunded";
  const amount: number | null = parseMicros(data.amount);
  const fee: number | null = data.application_fee == null ? null : parseMicros(data.application_fee, true);
  const when: number | string = (refund ? (data.refunded_at ?? envelope.data.created) : null) ?? data.created_at;
  const occurredAt: number | null = timeOf(when);
  if (amount === null || occurredAt === null || (data.application_fee != null && fee === null))
    throw refused(400, "payload", false);
  const hidden: boolean = data.note_hidden === true || data.note_hidden === "true";
  // A refund makes no alert: its entry keeps no name and no message.
  return {
    streamerId: connection.streamerId,
    service: "bmc",
    kind: refund ? "refund" : "tip",
    externalId: String(data.id),
    amount,
    currency: data.currency,
    fee,
    supporterName: refund ? null : clean(data.supporter_name, TIP_NAME_LENGTH),
    // `note_hidden: "true"`: the supporter asked for privacy. The ledger keeps no message.
    message: refund || hidden ? null : clean(data.support_note, TIP_MESSAGE_LENGTH),
    occurredAt,
  };
}

// The route ---------------------------------------------------------------------------------------------------------

/** The service and the key of a tip path. Null for a path with a service that version 1 does not have. */
function target(path: string): { service: TipService; key: string } | null {
  const match: RegExpExecArray | null = TIP_PATH.exec(path);
  const service = TIP_SERVICES.find((item: TipService): boolean => item === match?.[1]);
  return match && service ? { service, key: match[2] } : null;
}

/** The secret of the connection. A connection without a saved secret cannot check anything: 401. */
async function secretOf(env: AppEnv, connection: TipConnection): Promise<string> {
  const sealed: SealedSecret | null = connection.secret;
  if (sealed === null) throw refused(401, "secret_missing", false);
  const secret: string | null = await openTipSecret(env, connection, sealed);
  if (secret === null) throw refused(503, "secret_unreadable", false);
  return secret;
}

/**
 * The test alert of a tip for a signed test event (docs/tip-services.md, "Test events"). It is the test of the owner
 * (app/server/alert-control.server.ts): the fixed sample of a tip, never a field of the event. It makes no ledger
 * entry and no support event, and it has the checks of that test: a writable page, the alerts on, and the write
 * quota of the owner. A refusal is logged with its status, and the service gets 200 for its test.
 */
async function testAlert(env: AppEnv, connection: TipConnection): Promise<void> {
  const ownerId: string | null = await env.DB.prepare("SELECT owner_id FROM streamers WHERE id=?")
    .bind(connection.streamerId)
    .first<string>("owner_id");
  try {
    if (ownerId === null) throw new HttpError(404, "Streamer not found.");
    await controlAlerts(env, connection.streamerId, ownerId, { op: "test", kind: "tip" });
  } catch (error: unknown) {
    if (!(error instanceof HttpError)) throw error;
    logTip(connection.service, "test_refused", error.status);
  }
}

async function handle(request: Request, env: AppEnv, path: string, now: number): Promise<Response> {
  if (request.method !== "POST") throw refused(405, "method", true);
  if (new URL(request.url).search) throw refused(400, "payload", true);
  let body: Uint8Array<ArrayBuffer>;
  try {
    body = await readBody(request, MAX_TIP_BODY_BYTES);
  } catch (error: unknown) {
    if (error instanceof HttpError && error.status === 413) throw refused(413, "size", true);
    if (error instanceof HttpError) throw refused(400, "payload", true);
    throw error;
  }
  const url = target(path);
  if (url === null || !TIP_KEY.test(url.key)) throw refused(404, "unknown_url", true);
  // Each URL has its own limit, so a flood to one URL cannot use up the limit of another page.
  if (!(await env.REQUEST_LIMITER.limit({ key: `tip-url:${url.service}:${await hashOverlayKey(url.key)}` })).success)
    throw refused(429, "limited", false);
  const connection: TipConnection | null = await tipConnectionForKey(env, url.service, url.key);
  if (connection === null) throw refused(404, "unknown_url", true);
  const secret: string = await secretOf(env, connection);
  const entry: Checked =
    url.service === "kofi" ? kofiEntry(body, connection, secret) : await bmcEntry(request, body, connection, secret);
  // An event type that version 1 does not use, or a test event: 200, so the service counts no failure.
  if (entry === "test") await testAlert(env, connection);
  if (entry === null || entry === "test") return new Response(null, { status: 200 });
  const result: TipResult = await recordTip(env, entry, now);
  // A new entry whose event did not reach the object: the service sends the notification again.
  if (result === "send_failed") throw refused(503, "send_failed", false);
  return new Response(null, { status: 200 });
}

/**
 * Answers a tip webhook. `client` is the hash of the address. A refusal that a forger causes counts against the
 * limit of the address. Tip services send from a few shared addresses, so a valid notification never counts.
 */
export async function tipWebhookResponse(
  request: Request,
  env: AppEnv,
  path: string,
  client: string,
  now: number = Date.now(),
): Promise<Response> {
  const service: TipService | "unknown" = target(path)?.service ?? "unknown";
  try {
    return await handle(request, env, path, now);
  } catch (error: unknown) {
    // A failure of the server: the Worker answers 500 and logs the class of the error.
    if (!(error instanceof TipRefused)) {
      logTip(service, "unavailable", 500);
      throw error;
    }
    logTip(service, error.reason, error.status);
    if (error.forged && !(await env.REQUEST_LIMITER.limit({ key: `tip-ip:${client}` })).success)
      throw refused(429, "limited", false);
    throw error;
  }
}
