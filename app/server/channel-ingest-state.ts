import type { ActivityPlatform, ChannelStatus } from "../lib/activity";
import type { YoutubeWebChat } from "./youtube-web-chat.server";

/** One stored channel connection as the ingest object uses it. */
export interface Connection {
  id: string;
  externalId: string;
  status: ChannelStatus;
  /** Why the status is not `active`, as stored (`status_code`). */
  code: string | null;
  /** When the last delivery was accepted, at a resolution of HEALTH_INTERVAL_MS. */
  lastEventAt: number | null;
  /** The page is suspended: nothing is received or polled until an admin lifts it. */
  suspended: boolean;
  /** The connection reads support events (`support_events`). Without it, the object drops each support event. */
  support: boolean;
}

/**
 * Reads the connection of one platform of a page from D1, with the status of the page. Null: the page has no
 * connection for the platform, or the ingest object does not know its page yet.
 */
export async function readConnection(
  db: D1Database,
  streamerId: string | undefined,
  platform: ActivityPlatform,
): Promise<Connection | null> {
  const row = await db
    .prepare(
      `SELECT c.id, c.external_id, c.status, c.status_code, c.last_event_at, c.support_events, s.status AS page_status
        FROM channel_connections c JOIN streamers s ON s.id = c.streamer_id WHERE c.streamer_id=? AND c.platform=?`,
    )
    .bind(streamerId, platform)
    .first<{
      id: string;
      external_id: string;
      status: ChannelStatus;
      status_code: string | null;
      last_event_at: number | null;
      support_events: number;
      page_status: string;
    }>();
  if (!row) return null;
  return {
    id: row.id,
    externalId: row.external_id,
    status: row.status,
    code: row.status_code,
    lastEventAt: row.last_event_at,
    suspended: row.page_status === "suspended",
    support: row.support_events === 1,
  };
}

/** The YouTube polling state that the ingest object keeps in its storage. */
export interface YoutubeState {
  liveChatId: string | null;
  pageToken: string | null;
  backoffMs: number;
  /** No poll runs before this time: the backoff, the polling interval and quota waits all set it. */
  nextPollAt: number;
  /** When the channel title was last read again from YouTube. */
  nameAt: number;
  /** Whether the poll last found the stream live. A live signal goes out only when this changes. */
  live: boolean;
  /** The video of the live broadcast, whose web chat has the emoji pictures. A state stored before has none. */
  videoId?: string | null;
  /** The open web chat of that video, or null before the first read and after a failed one. */
  webChat?: YoutubeWebChat | null;
  /** No web chat read runs before this time: a failed read waits YOUTUBE_WEB_CHAT_RETRY_MS. */
  webChatRetryAt?: number;
}

export const NEW_YOUTUBE_STATE: YoutubeState = {
  liveChatId: null,
  pageToken: null,
  backoffMs: 0,
  nextPollAt: 0,
  nameAt: 0,
  live: false,
};

/** The subscription repair schedule of one platform that the ingest object keeps in its storage. */
export interface RepairState {
  /** No subscription check runs before this time. */
  nextAt: number;
  /** Above zero while a repair is owed (a revocation or a failed check): it then runs without a consumer too. */
  backoffMs: number;
  /** When the watchdog last reported this channel. */
  alertedAt: number;
}

export const NEW_REPAIR_STATE: RepairState = { nextAt: 0, backoffMs: 0, alertedAt: 0 };

/** What one subscription check did. `skipped`: a connect, a disconnect or a close overtook it. */
export type ReconcileResult = "ok" | "repaired" | "failed" | "reauth" | "skipped";

/** True when an admin suspended the page: a suspended page shows nothing, so the ingest object accepts no socket. */
export async function pageSuspended(db: D1Database, streamerId: string | undefined): Promise<boolean> {
  const row = await db.prepare("SELECT status FROM streamers WHERE id=?").bind(streamerId).first<{ status: string }>();
  return row?.status === "suspended";
}

/**
 * Another connection uses the grant of this one (Instagram: the same Meta user). A revoke would end its tokens too,
 * so a disconnect only deletes this connection's tokens.
 */
export async function grantShared(db: D1Database, connectionId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 FROM channel_connections o JOIN channel_connections c
        ON o.platform = c.platform AND o.grant_id = c.grant_id AND o.id <> c.id WHERE c.id=? LIMIT 1`,
    )
    .bind(connectionId)
    .first();
  return row !== null;
}
