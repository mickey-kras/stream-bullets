/** Limits of the ChannelIngest object: retention, admission rates, polling and quotas. */

import { quotaDay } from "../lib/activity";
import { inTurn } from "./sequence";

/** Chat messages kept for the reconnect snapshot, and for how long. */
export const SNAPSHOT_SIZE = 100;
export const SNAPSHOT_MAX_AGE_MS = 10 * 60_000;
/** Support events kept for the reconnect snapshot. They stay as long as the chat messages. */
export const SUPPORT_SNAPSHOT_SIZE = 50;
/** Admission: a token bucket per page for chat. Messages past it are dropped and counted, never queued. */
export const ADMISSION_RATE = 50;
export const ADMISSION_BURST = 200;
/**
 * Moderation events (delete, ban, clear) have their own bucket, so a chat flood never holds them back and a
 * replayed moderation delivery cannot take over the object either.
 */
export const MODERATION_RATE = 20;
export const MODERATION_BURST = 200;
/**
 * Support events have their own bucket too. Thus a flood of follows from bot accounts never holds moderation back,
 * and it cannot take over the object.
 */
export const SUPPORT_RATE = 10;
export const SUPPORT_BURST = 100;
/**
 * Delivery and message ids, and the ids of deleted messages, are remembered this long. It is longer than the
 * webhook freshness window (MAX_WEBHOOK_AGE_MS, 10 minutes), so a retry inside that window is always recognized.
 */
export const SEEN_TTL_MS = 15 * 60_000;
/**
 * At most this many ids of each table. A delivery id is stored only for a delivery with at least one admitted
 * event, a message id only for admitted chat, a ban key only for an admitted ban, and a support id only for an
 * admitted support event. In 10 minutes the object admits at most C = 50 × 600 + 200 chat messages,
 * M = 20 × 600 + 200 moderation events and S = 10 × 600 + 100 support events, so the ids of that window fit in
 * 2C + 2M + 2S. The count limit removes the oldest ids only beyond that.
 */
export const SEEN_MAX =
  2 * (ADMISSION_RATE * 600 + ADMISSION_BURST) +
  2 * (MODERATION_RATE * 600 + MODERATION_BURST) +
  2 * (SUPPORT_RATE * 600 + SUPPORT_BURST);
/** How often a connection read that cache clears keep overtaking is tried before the object answers none. */
export const CONNECTION_READS = 3;
/** A connection read from D1 is used for this long, so a burst of deliveries does not read D1 each time. */
export const CONNECTION_CACHE_MS = 30_000;
/** Events read from one delivery. */
export const MAX_DELIVERY_EVENTS = 50;
/** Cleanup alarms run at most this often, so a busy page does not wake up for every expired id. */
export const CLEANUP_INTERVAL_MS = 60_000;
/** Activity sockets per page: overlay sources and the owner's preview. */
export const MAX_SOCKETS = 20;
/** last_event_at in D1 is written at most this often per channel. */
export const HEALTH_INTERVAL_MS = 30_000;
/**
 * YouTube: the floor between chat polls (5 units each), the wait between checks for a live broadcast while the
 * channel is not live (1 unit each), and the backoff bounds. At the floor, one live page spends 1,800 units an
 * hour; an open overlay on a channel that is not live spends 6 units an hour.
 */
export const YOUTUBE_MIN_POLL_MS = 10_000;
export const YOUTUBE_IDLE_POLL_MS = 10 * 60_000;
/**
 * The floor after a page without items, and for each poll once YOUTUBE_LOW_BUDGET_SHARE of a daily budget is
 * spent. It stays below LIVE_WINDOW_MS, so a message that waits one interval is still live.
 */
export const YOUTUBE_QUIET_POLL_MS = 20_000;
export const YOUTUBE_LOW_BUDGET_SHARE = 0.8;
/** The wait after a failed read of the web chat (the emoji pictures) before the next one. It spends no quota. */
export const YOUTUBE_WEB_CHAT_RETRY_MS = 10 * 60_000;
/**
 * For this long after the first consumer connects, the check for a live broadcast runs at the shorter interval:
 * chat starts soon after the streamer goes live. The window costs at most 30 units.
 */
export const YOUTUBE_STARTUP_WINDOW_MS = 30 * 60_000;
export const YOUTUBE_STARTUP_POLL_MS = 60_000;
export const BACKOFF_MIN_MS = 1_000;
export const BACKOFF_MAX_MS = 5 * 60_000;
/** The stored YouTube channel title is read again from YouTube this often while an overlay is open. */
export const YOUTUBE_NAME_REFRESH_MS = 86_400_000;
/** A failed title read is tried again after this long. */
export const YOUTUBE_NAME_RETRY_MS = 60 * 60_000;
/** The hourly expiry job skips a connection whose refresh it tried this recently: less than the job's interval. */
export const YOUTUBE_JOB_RETRY_MS = 50 * 60_000;
/** Units of the shared daily YouTube Data API quota (10,000 by default) the feed may spend, across all pages. */
export const YOUTUBE_DAILY_BUDGET = 9_000;
/** Units one page may spend each day: 5 hours of live chat. Lower it when more pages share the daily budget. */
export const YOUTUBE_PAGE_DAILY_BUDGET = 9_000;
/** Refresh an access token this long before it expires. */
export const REFRESH_MARGIN_MS = 60_000;

type Admission = "chat" | "moderation" | "support";
type Bucket = { tokens: number; at: number };

const ADMISSIONS: Readonly<Record<Admission, { rate: number; burst: number }>> = {
  chat: { rate: ADMISSION_RATE, burst: ADMISSION_BURST },
  moderation: { rate: MODERATION_RATE, burst: MODERATION_BURST },
  support: { rate: SUPPORT_RATE, burst: SUPPORT_BURST },
};

function newBuckets(): Record<Admission, Bucket> {
  return {
    chat: { tokens: ADMISSION_BURST, at: 0 },
    moderation: { tokens: MODERATION_BURST, at: 0 },
    support: { tokens: SUPPORT_BURST, at: 0 },
  };
}

/** The token buckets of one ingest object, and the count of the events that they refused. */
export class Admissions {
  private buckets: Record<Admission, Bucket> = newBuckets();
  private readonly dropped: Record<Admission, number> = { chat: 0, moderation: 0, support: 0 };
  private loggedAt = 0;

  /** Takes up to `count` tokens from a bucket and returns how many it got. The rest is dropped and counted. */
  admit(kind: Admission, count: number, now: number): number {
    if (count === 0) return 0;
    const { rate, burst } = ADMISSIONS[kind];
    const bucket = this.buckets[kind];
    const tokens = Math.min(burst, bucket.tokens + (Math.max(0, now - bucket.at) / 1000) * rate);
    const admitted = Math.min(count, Math.floor(tokens));
    this.buckets[kind] = { tokens: tokens - admitted, at: now };
    this.dropped[kind] += count - admitted;
    // Only counts, at most one log each minute: never an id or a text.
    if (admitted < count && now - this.loggedAt >= 60_000) {
      console.warn("channel_ingest_dropped", { ...this.dropped });
      for (const name of Object.keys(ADMISSIONS) as Admission[]) this.dropped[name] = 0;
      this.loggedAt = now;
    }
    return admitted;
  }

  /** Full buckets again: the page went away, and the object starts as new. */
  reset(): void {
    this.buckets = newBuckets();
  }
}

/** Provider subscriptions are checked at most this often while a consumer listens. */
export const RECONCILE_INTERVAL_MS = 10 * 60_000;
/** The watchdog acts only when no delivery was accepted for this long while a consumer listened. */
export const WATCHDOG_QUIET_MS = 10 * 60_000;
/** The watchdog reports one channel at most this often. */
export const WATCHDOG_COOLDOWN_MS = 60 * 60_000;
/** Sampled refusals inside WATCHDOG_QUIET_MS before the watchdog counts them: one a minute for each isolate. */
export const WATCHDOG_MIN_REFUSALS = 3;

/** The units of one YouTube chat post (liveChatMessages.insert). */
export const YOUTUBE_POST_UNITS = 20;
/** The units of one YouTube message delete (liveChatMessages.delete). */
export const YOUTUBE_DELETE_UNITS = 20;
/** The units of one YouTube ban or timeout (liveChatBans.insert). */
export const YOUTUBE_BAN_UNITS = 200;

/**
 * A part of the YouTube budgets that one kind of spend can take at most: `pageBudget` for each page and `budget` for
 * all pages. Viewers set the pace of automatic filter actions, so these get their own part: a raid on one page can
 * use up that part, but not the units of the owners' own work and of the other pages (docs/chat-bot.md#youtube-quota).
 */
export interface YoutubePool {
  name: string;
  pageBudget: number;
  budget: number;
}

/** A pool as shares of the page budget and of the shared budget, so a larger daily quota raises it too. */
function youtubePool(name: string, pageShare: number, share: number): YoutubePool {
  return {
    name,
    pageBudget: Math.floor(YOUTUBE_PAGE_DAILY_BUDGET * pageShare),
    budget: Math.floor(YOUTUBE_DAILY_BUDGET * share),
  };
}

/** Automatic filter actions. At 9,000 units: 450 a day on one page (22 deletes or 2 timeouts), 1,800 for all pages. */
export const YOUTUBE_FILTER_POOL: YoutubePool = youtubePool("filter", 0.05, 0.2);
/** Answers to viewers' commands. At 9,000 units: 900 a day on one page (45 answers), 1,800 for all pages. */
export const YOUTUBE_REPLY_POOL: YoutubePool = youtubePool("reply", 0.1, 0.2);

/**
 * Spends units of today's YouTube quota: the page's own budget first, then the shared one. Returns the larger spent
 * share of the two budgets (0 to 1), or null when either is used up; a refused spend gives the units of the budgets
 * before it back. `share` is the part of each budget that the spend may reach: a chatbot post stops at
 * YOUTUBE_LOW_BUDGET_SHARE, so chat reading keeps the rest. A `pool` is spent first, for the page and for all pages.
 */
export async function spendYoutubeQuota(
  db: D1Database,
  streamerId: string | undefined,
  units: number,
  now: number,
  share = 1,
  pool: YoutubePool | null = null,
): Promise<number | null> {
  const { day, resetAt } = quotaDay(now);
  const spend = (key: string, budget: number): Promise<{ count: number } | null> =>
    db
      .prepare(
        `INSERT INTO app_rate_limits (key, count, window_start) SELECT ?1, ?2, ?3 WHERE ?2 <= ?4
          ON CONFLICT(key) DO UPDATE SET count = count + excluded.count
          WHERE app_rate_limits.count + excluded.count <= ?4
          RETURNING count`,
      )
      // The row starts at the day's reset, so the 24-hour cleanup never removes it before the day ends.
      .bind(key, units, resetAt, budget)
      .first<{ count: number }>();
  const budgets: [key: string, budget: number][] = [
    ...(pool
      ? ([
          [`youtube-pool:${pool.name}:${day}:${streamerId}`, pool.pageBudget],
          [`youtube-pool:${pool.name}:${day}`, pool.budget],
        ] as [string, number][])
      : []),
    [`youtube-quota:${day}:${streamerId}`, Math.floor(YOUTUBE_PAGE_DAILY_BUDGET * share)],
    [`youtube-quota:${day}`, Math.floor(YOUTUBE_DAILY_BUDGET * share)],
  ];
  const counts: number[] = [];
  // One budget after the other, in order: a refused budget ends the spend, so the budgets after it stay untouched.
  for await (const row of inTurn(budgets, ([key, budget]: [string, number]) => spend(key, budget))) {
    if (row) {
      counts.push(row.count);
      continue;
    }
    const spent = budgets.slice(0, counts.length);
    if (spent.length > 0)
      await db.batch(
        spent.map(([spentKey]: [string, number]) =>
          db.prepare("UPDATE app_rate_limits SET count = count - ? WHERE key = ?").bind(units, spentKey),
        ),
      );
    return null;
  }
  const [own, shared] = counts.slice(-2);
  return Math.max(own / YOUTUBE_PAGE_DAILY_BUDGET, shared / YOUTUBE_DAILY_BUDGET);
}

/**
 * True when a chatbot post would take a YouTube budget past YOUTUBE_LOW_BUDGET_SHARE today: posting stops until the
 * next quota day, and chat reading keeps the rest.
 */
export async function youtubePostPaused(db: D1Database, streamerId: string, now: number): Promise<boolean> {
  const { day } = quotaDay(now);
  const pageKey = `youtube-quota:${day}:${streamerId}`;
  const sharedKey = `youtube-quota:${day}`;
  const { results } = await db
    .prepare("SELECT key, count FROM app_rate_limits WHERE key IN (?, ?)")
    .bind(pageKey, sharedKey)
    .all<{ key: string; count: number }>();
  const spent = (key: string): number => results.find((row) => row.key === key)?.count ?? 0;
  return (
    spent(pageKey) + YOUTUBE_POST_UNITS > YOUTUBE_PAGE_DAILY_BUDGET * YOUTUBE_LOW_BUDGET_SHARE ||
    spent(sharedKey) + YOUTUBE_POST_UNITS > YOUTUBE_DAILY_BUDGET * YOUTUBE_LOW_BUDGET_SHARE
  );
}
