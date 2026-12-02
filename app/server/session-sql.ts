/**
 * The tables of the stream session recorder in the page's ChannelIngest object (docs/stream-reports.md). The
 * `session_*` tables hold the open session only: the recorder clears them when the session ends. `page_people` holds
 * the person keys of the page for the estimate. `session_outbox` holds the D1 writes that did not succeed yet, in
 * their order. No table has a name, a platform user ID, or a message. `session_support_ids` has the event IDs of the
 * support that the session counted: the ID of a delivery or of a YouTube message, not of a person.
 */

/** Clears the tables that hold the open session. The end of a session runs it. */
const CLEAR_SESSION = [
  "DELETE FROM session_counts",
  "DELETE FROM session_buckets",
  "DELETE FROM session_support",
  "DELETE FROM session_support_ids",
  "DELETE FROM session_people",
  "DELETE FROM session_gaps",
] as const;

export const SESSION_SQL = {
  create: [
    "CREATE TABLE IF NOT EXISTS session_kv (key TEXT PRIMARY KEY, body TEXT NOT NULL)",
    // `short`: a limit or the admission dropped events, so the counts can be low. `keys`: 0 after a disconnect
    // deleted the person keys of the platform.
    `CREATE TABLE IF NOT EXISTS session_counts (platform TEXT PRIMARY KEY, chat INTEGER NOT NULL DEFAULT 0,
      removed INTEGER NOT NULL DEFAULT 0, anonymous INTEGER NOT NULL DEFAULT 0, short INTEGER NOT NULL DEFAULT 0,
      keys INTEGER NOT NULL DEFAULT 1)`,
    `CREATE TABLE IF NOT EXISTS session_buckets (bucket INTEGER NOT NULL, platform TEXT NOT NULL,
      chat INTEGER NOT NULL DEFAULT 0, support INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (bucket, platform))`,
    // `currency` is the ISO 4217 code of money, else empty: `amount` is then in the native unit of the kind.
    // `priced`: the events with an amount. A kind without one has no sum.
    `CREATE TABLE IF NOT EXISTS session_support (platform TEXT NOT NULL, kind TEXT NOT NULL, currency TEXT NOT NULL,
      events INTEGER NOT NULL, priced INTEGER NOT NULL, amount INTEGER NOT NULL, PRIMARY KEY (platform, kind, currency))`,
    // The IDs of the support events that the session counted, so an event that comes again counts one time.
    "CREATE TABLE IF NOT EXISTS session_support_ids (id TEXT PRIMARY KEY)",
    `CREATE TABLE IF NOT EXISTS session_people (key TEXT PRIMARY KEY, platform TEXT NOT NULL,
      chatted INTEGER NOT NULL DEFAULT 0, supported INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS session_gaps (seq INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL,
      reason TEXT NOT NULL, from_at INTEGER NOT NULL, to_at INTEGER)`,
    "CREATE TABLE IF NOT EXISTS page_people (key TEXT PRIMARY KEY, platform TEXT NOT NULL, last_at INTEGER NOT NULL)",
    "CREATE INDEX IF NOT EXISTS page_people_time_idx ON page_people (platform, last_at)",
    `CREATE TABLE IF NOT EXISTS session_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
      final INTEGER NOT NULL, body TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)`,
  ],
  /** Adds one chat message or one support event to a bucket of the timeline. */
  bucket: `INSERT INTO session_buckets (bucket, platform, chat, support) VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT (bucket, platform) DO UPDATE SET chat = chat + excluded.chat, support = support + excluded.support`,
  /** Adds to the counts of a platform. */
  count: `INSERT INTO session_counts (platform, chat, removed, anonymous) VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT (platform) DO UPDATE SET chat = chat + excluded.chat, removed = removed + excluded.removed,
      anonymous = anonymous + excluded.anonymous`,
  flag: `INSERT INTO session_counts (platform, short, keys) VALUES (?1, ?2, ?3)
    ON CONFLICT (platform) DO UPDATE SET short = max(short, excluded.short), keys = min(keys, excluded.keys)`,
  support: `INSERT INTO session_support (platform, kind, currency, events, priced, amount) VALUES (?1, ?2, ?3, 1, ?4, ?5)
    ON CONFLICT (platform, kind, currency) DO UPDATE SET events = events + 1, priced = priced + excluded.priced,
      amount = amount + excluded.amount`,
  /** Records the ID of a support event. It returns a row only the first time. */
  supportId: "INSERT INTO session_support_ids (id) VALUES (?) ON CONFLICT (id) DO NOTHING RETURNING id",
  person: `INSERT INTO session_people (key, platform, chatted, supported) VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT (key) DO UPDATE SET chatted = max(chatted, excluded.chatted),
      supported = max(supported, excluded.supported)`,
  /** Ends the newest open gap of a platform for a reason. */
  gapEnd: `UPDATE session_gaps SET to_at = max(from_at, ?3) WHERE seq = (SELECT max(seq) FROM session_gaps
    WHERE platform = ?1 AND reason = ?2 AND to_at IS NULL)`,
  /** The people of the session who the page saw in a session that ended at or after `?2`. */
  seenBefore: `SELECT count(*) AS n FROM session_people s JOIN page_people p ON p.key = s.key
    WHERE s.platform = ?1 AND p.last_at >= ?2`,
  /** The end of a session: each person of the session was seen at `?1`. */
  remember: `INSERT INTO page_people (key, platform, last_at) SELECT key, platform, ?1 FROM session_people WHERE true
    ON CONFLICT (key) DO UPDATE SET last_at = max(last_at, excluded.last_at)`,
  /** The oldest keys over the limit of the page. */
  trim: "DELETE FROM page_people WHERE key IN (SELECT key FROM page_people ORDER BY last_at LIMIT ?)",
} as const;

export function createSessionTables(sql: SqlStorage): void {
  for (const statement of SESSION_SQL.create) sql.exec(statement);
}

export function readKv(sql: SqlStorage, key: string): unknown {
  const row = sql.exec<{ body: string }>("SELECT body FROM session_kv WHERE key = ?", key).toArray()[0];
  if (!row) return undefined;
  try {
    return JSON.parse(row.body) as unknown;
  } catch {
    return null;
  }
}

export function writeKv(sql: SqlStorage, key: string, value: unknown): void {
  sql.exec(
    "INSERT INTO session_kv (key, body) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET body = excluded.body",
    key,
    JSON.stringify(value),
  );
}

export function clearSessionTables(sql: SqlStorage): void {
  for (const statement of CLEAR_SESSION) sql.exec(statement);
}

/** The value of a `count(*) AS n` query. */
export function countOf(sql: SqlStorage, query: string, ...bindings: (string | number)[]): number {
  return sql.exec<{ n: number }>(query, ...bindings).toArray()[0]?.n ?? 0;
}
