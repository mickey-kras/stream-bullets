import { TIP_SERVICES } from "../../db/enums";
import type { AppEnv } from "../env";
import { TIP_SECRET, type TipConnectionView, type TipService, type TipServiceView } from "../lib/tips";
import { auditStatement } from "./audit.server";
import { openSecret, sealSecret, tokenKeysConfigured, type SealedSecret } from "./channel-tokens.server";
import { HttpError } from "./http.server";
import { constantTimeEqual, hashOverlayKey, newOverlayKey } from "./overlay-key.server";

/**
 * The connection of a page to a tip service (docs/tip-services.md). The webhook URL is
 * `/hooks/tips/:service/:key`. The key is 32 random bytes in base64url. The table keeps only the SHA-256 hash of
 * the key: the owner sees the key one time, when it is made. The secret of the service is encrypted with
 * CHANNEL_TOKEN_KEYS and bound to its page and service, so a copy in another row does not open.
 *
 * The owner API (app/server/api/tips.ts) wires these functions. They do not check the owner. Each change writes an
 * audit row with the service and the actor, never the key, its hash, or the secret.
 */

/** A key of a webhook URL: 32 bytes in base64url without padding. */
export const TIP_KEY: RegExp = /^[\w-]{43}$/;

/** The connection that a webhook URL names. `secret` is null until the owner saves the secret of the service. */
export interface TipConnection {
  streamerId: string;
  service: TipService;
  secret: SealedSecret | null;
}

interface ConnectionRow {
  streamer_id: string;
  key_hash: string;
  secret_sealed: string | null;
  secret_key_id: string | null;
}

function secretContext(streamerId: string, service: TipService): string {
  return `tip-secret|${streamerId}|${service}`;
}

/** The audit row of a change, in the batch of the change: it goes in only when the change changed a row. */
function auditTip(
  env: AppEnv,
  streamerId: string,
  service: TipService,
  action: string,
  actorId: string | null,
  now: number,
): D1PreparedStatement {
  return auditStatement(
    env,
    {
      targetKind: "streamer",
      targetId: streamerId,
      streamerId,
      action,
      actorId,
      metadata: { service },
      createdAt: now,
    },
    { afterChange: true },
  );
}

interface StateRow {
  service: TipService;
  has_secret: number;
  created_at: number;
  updated_at: number;
}

/**
 * The state of each tip service for the page: connected or not, secret saved or not, and the times. It never has
 * the key, its hash, or the secret. `available` is false while the deployment has no valid encryption keys: then no
 * secret can be saved.
 */
export async function listTipConnections(env: AppEnv, streamerId: string): Promise<TipServiceView[]> {
  const { results } = await env.DB.prepare(
    `SELECT service, secret_sealed IS NOT NULL AS has_secret, created_at, updated_at
      FROM tip_connections WHERE streamer_id=?`,
  )
    .bind(streamerId)
    .all<StateRow>();
  const available: boolean = tokenKeysConfigured(env);
  return TIP_SERVICES.map((service: TipService): TipServiceView => {
    const row: StateRow | undefined = results.find((item: StateRow): boolean => item.service === service);
    const connection: TipConnectionView | null = row
      ? { secretSaved: row.has_secret === 1, connectedAt: row.created_at, updatedAt: row.updated_at }
      : null;
    return { service, available, connection };
  });
}

/**
 * Connects a page to a tip service and gives the key of its webhook URL. Only this answer has the key. A page that
 * already has the service gets a 409: the owner makes a new URL with `rotateTipKey`.
 */
export async function createTipConnection(
  env: AppEnv,
  streamerId: string,
  service: TipService,
  now: number = Date.now(),
  actorId: string | null = null,
): Promise<string> {
  const key: string = newOverlayKey();
  const [result] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO tip_connections (streamer_id, service, key_hash, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)
        ON CONFLICT (streamer_id, service) DO NOTHING`,
    ).bind(streamerId, service, await hashOverlayKey(key), now),
    auditTip(env, streamerId, service, "tip_connected", actorId, now),
  ]);
  if (result.meta.changes === 0) throw new HttpError(409, "This tip service is already connected.", "tip_connected");
  return key;
}

/** Gives a new key to the webhook URL of a connection. The old URL stops at once. */
export async function rotateTipKey(
  env: AppEnv,
  streamerId: string,
  service: TipService,
  now: number = Date.now(),
  actorId: string | null = null,
): Promise<string> {
  const key: string = newOverlayKey();
  const [result] = await env.DB.batch([
    env.DB.prepare("UPDATE tip_connections SET key_hash=?1, updated_at=?2 WHERE streamer_id=?3 AND service=?4").bind(
      await hashOverlayKey(key),
      now,
      streamerId,
      service,
    ),
    auditTip(env, streamerId, service, "tip_url_rotated", actorId, now),
  ]);
  if (result.meta.changes === 0) throw new HttpError(404, "Connect this tip service first.", "tip_not_connected");
  return key;
}

/**
 * Saves the encrypted secret of the service. A new secret stops the old one at once. A deployment without valid
 * encryption keys keeps no secret and answers 503. It never keeps plain text.
 */
export async function saveTipSecret(
  env: AppEnv,
  streamerId: string,
  service: TipService,
  secret: string,
  now: number = Date.now(),
  actorId: string | null = null,
): Promise<void> {
  if (!TIP_SECRET.test(secret)) throw new HttpError(400, "Paste the secret of the tip service.", "tip_secret_invalid");
  const sealed: SealedSecret | null = await sealSecret(env, secretContext(streamerId, service), secret);
  if (sealed === null) throw new HttpError(503, "Tip services are not configured.", "tip_unavailable");
  const [result] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE tip_connections SET secret_sealed=?1, secret_key_id=?2, updated_at=?3
        WHERE streamer_id=?4 AND service=?5`,
    ).bind(sealed.sealed, sealed.keyId, now, streamerId, service),
    auditTip(env, streamerId, service, "tip_secret_saved", actorId, now),
  ]);
  if (result.meta.changes === 0) throw new HttpError(404, "Connect this tip service first.", "tip_not_connected");
}

/**
 * Removes the connection: the URL stops at once, and the secret goes with the row. The ledger entries of the page
 * stay. A page without the connection gets a 404.
 */
export async function disconnectTip(
  env: AppEnv,
  streamerId: string,
  service: TipService,
  now: number = Date.now(),
  actorId: string | null = null,
): Promise<void> {
  const [result] = await env.DB.batch([
    env.DB.prepare("DELETE FROM tip_connections WHERE streamer_id=? AND service=?").bind(streamerId, service),
    auditTip(env, streamerId, service, "tip_disconnected", actorId, now),
  ]);
  if (result.meta.changes === 0) throw new HttpError(404, "This tip service is not connected.", "tip_not_connected");
}

/**
 * The connection of a webhook URL, or null for an unknown URL. The database finds the row by the hash of the key.
 * The hashes are then compared in constant time.
 */
export async function tipConnectionForKey(
  env: AppEnv,
  service: TipService,
  key: string,
): Promise<TipConnection | null> {
  if (!TIP_KEY.test(key)) return null;
  const hash: string = await hashOverlayKey(key);
  const row: ConnectionRow | null = await env.DB.prepare(
    "SELECT streamer_id, key_hash, secret_sealed, secret_key_id FROM tip_connections WHERE key_hash=? AND service=?",
  )
    .bind(hash, service)
    .first<ConnectionRow>();
  if (row === null || !constantTimeEqual(hash, row.key_hash)) return null;
  const secret: SealedSecret | null =
    row.secret_sealed === null || row.secret_key_id === null
      ? null
      : { sealed: row.secret_sealed, keyId: row.secret_key_id };
  return { streamerId: row.streamer_id, service, secret };
}

/** The secret of a connection, or null when its encryption key is gone or the value does not open. */
export function openTipSecret(env: AppEnv, connection: TipConnection, secret: SealedSecret): Promise<string | null> {
  return openSecret(env, secretContext(connection.streamerId, connection.service), secret);
}
