import type { AppEnv } from "../env";
import { tipSupport, type TipEntryKind, type TipFacts, type TipService } from "../lib/tips";
import { activityAvailable } from "./channel-tokens.server";
import { mapLimit } from "./concurrency";
import { callIngest } from "./ingest-call.server";

/**
 * The tip ledger and the recognition event of a tip (docs/tip-services.md, "Ledger and recognition event"). The
 * Worker writes the entry first, with `delivered_at` empty. Then it sends the support event to the ingest object of
 * the page, and it sets `delivered_at` after the object accepts it. The object removes an event ID that it knows,
 * so a second send in 10 minutes shows no second alert. After 10 minutes, no send happens.
 */

/** No send happens for an entry that is this old: the object possibly no longer knows its ID. */
export const TIP_SEND_WINDOW_MS = 10 * 60_000;
/** The scheduled repair sends the event of a tip that stays without `delivered_at` for this long. */
export const TIP_REPAIR_AFTER_MS = 60_000;
/** The scheduled repair runs each minute, apart from the hourly jobs. */
export const TIP_REPAIR_CRON = "* * * * *";
/** The cleanup removes the message of an entry after 90 days. The amount stays. */
export const TIP_MESSAGE_RETENTION_MS = 90 * 86_400_000;
/** The most entries that one run of the repair sends. */
const REPAIR_BATCH = 50;
// Entries that one repair run sends at once.
const REPAIR_CONCURRENCY = 4;

/** One entry that a verified notification makes. */
export interface TipEntry extends Omit<TipFacts, "createdAt"> {
  streamerId: string;
  kind: TipEntryKind;
  /** Micros of `currency`, or null when the service reports no fee. */
  fee: number | null;
}

/** What the ledger did with a notification. `send_failed`: the entry is new and its event did not reach the object. */
export type TipResult = "recorded" | "known" | "send_failed";

interface LedgerRow {
  streamer_id: string;
  service: TipService;
  external_id: string;
  amount: number;
  currency: string;
  supporter_name: string | null;
  message: string | null;
  occurred_at: number;
  created_at: number;
  delivered_at: number | null;
}

const ROW_COLUMNS = `streamer_id, service, external_id, amount, currency, supporter_name, message, occurred_at,
  created_at, delivered_at`;

function factsOf(row: LedgerRow): TipFacts {
  return {
    service: row.service,
    externalId: row.external_id,
    amount: row.amount,
    currency: row.currency,
    supporterName: row.supporter_name,
    message: row.message,
    occurredAt: row.occurred_at,
    createdAt: row.created_at,
  };
}

/**
 * Logs a failed send with the service, a fixed code, and the status of the object. Never the event. The entry gets
 * the time of the failure, so the scheduled repair tries it after the entries that did not fail last.
 */
async function sendFailed(
  env: AppEnv,
  streamerId: string,
  tip: TipFacts,
  now: number,
  event: string,
  code: string,
  status: number,
): Promise<false> {
  console.error(event, { service: tip.service, code, status });
  await env.DB.prepare(
    `UPDATE tip_ledger SET attempted_at=?1
      WHERE streamer_id=?2 AND service=?3 AND external_id=?4 AND kind='tip' AND delivered_at IS NULL`,
  )
    .bind(now, streamerId, tip.service, tip.externalId)
    .run();
  return false;
}

/**
 * Sends the event of one tip to the ingest object of its page and sets `delivered_at`. True when the object
 * accepted it. False when the send failed: the failure is logged, and the entry stays without `delivered_at`.
 */
async function deliver(env: AppEnv, streamerId: string, tip: TipFacts, now: number, log: string): Promise<boolean> {
  let response: Response;
  try {
    response = await callIngest(env, streamerId, "tip", {
      init: { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(tipSupport(tip)) },
    });
  } catch (error: unknown) {
    const code: string = error instanceof TypeError ? "transport_error" : "unexpected_error";
    return await sendFailed(env, streamerId, tip, now, log, code, 0);
  }
  if (!response.ok) return await sendFailed(env, streamerId, tip, now, log, "ingest_refused", response.status);
  await env.DB.prepare(
    `UPDATE tip_ledger SET delivered_at=?1
      WHERE streamer_id=?2 AND service=?3 AND external_id=?4 AND kind='tip' AND delivered_at IS NULL`,
  )
    .bind(now, streamerId, tip.service, tip.externalId)
    .run();
  return true;
}

/**
 * Writes the entry of a verified notification, then sends the event of a new tip. A refund makes an entry and no
 * event. A notification that the ledger has makes no second entry. When its tip has no `delivered_at` and is less
 * than 10 minutes old, the event goes again first: a retry of the service repairs a send that failed. The event
 * always comes from the stored entry, so each send is the same event.
 *
 * While the activity feed is off, no event goes. The scheduled repair sends it when the feed is on again in time.
 */
export async function recordTip(env: AppEnv, entry: TipEntry, now: number = Date.now()): Promise<TipResult> {
  const inserted = await env.DB.prepare(
    `INSERT INTO tip_ledger (streamer_id, service, external_id, kind, amount, currency, fee, supporter_name, message,
        occurred_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (streamer_id, service, external_id, kind) DO NOTHING RETURNING created_at`,
  )
    .bind(
      entry.streamerId,
      entry.service,
      entry.externalId,
      entry.kind,
      entry.amount,
      entry.currency,
      entry.fee,
      entry.supporterName,
      entry.message,
      entry.occurredAt,
      now,
    )
    .first<{ created_at: number }>();
  if (entry.kind === "refund" || !activityAvailable(env)) return inserted === null ? "known" : "recorded";
  if (inserted !== null) {
    const tip: TipFacts = { ...entry, createdAt: inserted.created_at };
    return (await deliver(env, entry.streamerId, tip, now, "tip_send_failed")) ? "recorded" : "send_failed";
  }
  const row: LedgerRow | null = await env.DB.prepare(
    `SELECT ${ROW_COLUMNS} FROM tip_ledger WHERE streamer_id=? AND service=? AND external_id=? AND kind='tip'`,
  )
    .bind(entry.streamerId, entry.service, entry.externalId)
    .first<LedgerRow>();
  if (row !== null && row.delivered_at === null && now - row.created_at < TIP_SEND_WINDOW_MS)
    await deliver(env, row.streamer_id, factsOf(row), now, "tip_send_failed");
  return "known";
}

/**
 * The scheduled repair, each minute: sends the events of tips that stay without `delivered_at` for one minute and
 * are less than 10 minutes old. A failed send is logged, and the next run tries again while the entry is in time.
 * Entries that never failed go first, then the entry whose last failure is the oldest. Thus entries that keep
 * failing cannot fill each batch and keep the other entries out of their window.
 */
export async function repairTips(env: AppEnv, now: number): Promise<void> {
  if (!activityAvailable(env)) return;
  const rows = await env.DB.prepare(
    `SELECT ${ROW_COLUMNS} FROM tip_ledger
      WHERE delivered_at IS NULL AND kind='tip' AND created_at <= ?1 AND created_at > ?2
      ORDER BY attempted_at IS NOT NULL, attempted_at, created_at LIMIT ?3`,
  )
    .bind(now - TIP_REPAIR_AFTER_MS, now - TIP_SEND_WINDOW_MS, REPAIR_BATCH)
    .all<LedgerRow>();
  // Each entry is its own event; a failed send is logged and recorded inside `deliver`.
  await mapLimit(
    rows.results,
    REPAIR_CONCURRENCY,
    (row: LedgerRow): Promise<boolean> => deliver(env, row.streamer_id, factsOf(row), now, "tip_repair_failed"),
  );
}

/** The cleanup statement for `cleanExpiredData`: removes the message of each entry after 90 days. */
export function pruneTipMessages(env: AppEnv, now: number): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE tip_ledger SET message=NULL
      WHERE rowid IN (SELECT rowid FROM tip_ledger WHERE message IS NOT NULL AND created_at < ? LIMIT 5000)`,
  ).bind(now - TIP_MESSAGE_RETENTION_MS);
}

/** A tip service connection in the data export of the owner: never the URL key, its hash, or the secret. */
export interface TipConnectionExport {
  service: TipService;
  secretSaved: boolean;
  connectedAt: string;
  updatedAt: string;
}

/**
 * A ledger entry in the data export of the owner. The amount and the fee are integer micros of the currency. The
 * name and the message of the supporter are not in it: they are the personal data of another person.
 */
export interface TipExport {
  service: TipService;
  kind: TipEntryKind;
  externalId: string;
  amountMicros: number;
  currency: string;
  feeMicros: number | null;
  occurredAt: string;
  receivedAt: string;
}

interface LedgerExportRow {
  row_cursor: number;
  service: TipService;
  kind: TipEntryKind;
  external_id: string;
  amount: number;
  currency: string;
  fee: number | null;
  occurred_at: number;
  created_at: number;
}

/**
 * The tip service connections and the ledger of a page, for the data export of its owner. The ledger is read in
 * rowid order, `pageSize` rows per query, so a page with many tips does not load them in one result. The entries are
 * then ordered by time.
 */
export async function exportTips(
  env: AppEnv,
  streamerId: string,
  pageSize: number,
): Promise<{ tipConnections: TipConnectionExport[]; tips: TipExport[] }> {
  const { results: connections } = await env.DB.prepare(
    `SELECT service, secret_sealed IS NOT NULL AS secret_saved, created_at, updated_at FROM tip_connections
      WHERE streamer_id=? ORDER BY service`,
  )
    .bind(streamerId)
    .all<{ service: TipService; secret_saved: number; created_at: number; updated_at: number }>();
  const entries: LedgerExportRow[] = [];
  for (let cursor = 0; ; ) {
    const { results } = await env.DB.prepare(
      `SELECT rowid AS row_cursor, service, kind, external_id, amount, currency, fee, occurred_at, created_at
        FROM tip_ledger WHERE streamer_id=?1 AND rowid>?2 ORDER BY rowid LIMIT ?3`,
    )
      .bind(streamerId, cursor, pageSize)
      .all<LedgerExportRow>();
    entries.push(...results);
    const last: LedgerExportRow | undefined = results.at(-1);
    if (!last || results.length < pageSize) break;
    cursor = last.row_cursor;
  }
  entries.sort(
    (a: LedgerExportRow, b: LedgerExportRow): number =>
      a.occurred_at - b.occurred_at ||
      a.service.localeCompare(b.service) ||
      a.external_id.localeCompare(b.external_id) ||
      a.kind.localeCompare(b.kind),
  );
  const iso = (ms: number): string => new Date(ms).toISOString();
  return {
    tipConnections: connections.map((row) => ({
      service: row.service,
      secretSaved: row.secret_saved === 1,
      connectedAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    })),
    tips: entries.map((row: LedgerExportRow) => ({
      service: row.service,
      kind: row.kind,
      externalId: row.external_id,
      amountMicros: row.amount,
      currency: row.currency,
      feeMicros: row.fee,
      occurredAt: iso(row.occurred_at),
      receivedAt: iso(row.created_at),
    })),
  };
}
