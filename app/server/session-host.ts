import nodeCrypto from "node:crypto";
import { z } from "zod";
import { CHANNEL_PLATFORMS } from "../../db/enums";
import type { AppEnv } from "../env";
import {
  isSupport,
  type ActivityEvent,
  type ActivityPlatform,
  type ActivityStream,
  type ActivitySupport,
  type SupportKind,
  STREAM_TITLE_LENGTH,
} from "../lib/activity";
import {
  MAX_BUCKETS,
  MAX_GAPS,
  MAX_PAGE_PEOPLE,
  MAX_SESSION_PEOPLE,
  PEOPLE_LOOKBACK_DAYS,
  MAX_CURRENCIES,
  PLATFORM_SUPPORT,
  sessionReportSchema,
  type PlatformSummary,
  type SessionGap,
  type SessionReport,
  type SupportSummary,
} from "../lib/stream-report";
import {
  BUCKET_MS,
  EMPTY_SESSION_STATE,
  GAP_REASONS,
  MAX_EVENT_ID_LENGTH,
  MAX_INTERVALS,
  SESSION_ENDS,
  SESSION_PLATFORMS,
  SESSION_STARTS,
  channelInterruption,
  liveIntervalSchema,
  nextWakeAt,
  sessionCounts,
  sessionPlatform,
  sessionStateSchema,
  sessionStep,
  streamSignal,
  type GapReason,
  type Interruption,
  type LiveInterval,
  type OpenSession,
  type ScheduleWindow,
  type SessionClosing,
  type SessionEffect,
  type SessionOpening,
  type SessionPlatform,
  type SessionSignal,
  type SessionState,
} from "../lib/stream-session";
import { twitchLiveStream } from "./channel-providers.server";
import type { Connection } from "./channel-ingest-state";
import { activityAvailable } from "./channel-tokens.server";
import { SESSION_SQL, clearSessionTables, countOf, createSessionTables, readKv, writeKv } from "./session-sql";
import { scheduleWindow, writeReport, type ReportWrite } from "./session-store.server";

/**
 * The stream session recorder of a page (issue #1047, docs/stream-reports.md). It feeds the live signals, the chat,
 * the support, and the status of the connections to `sessionStep`, and applies the effects. It counts in the
 * object's own tables, so a chat message costs no D1 write. The reports go to D1 through an outbox: a write that
 * fails stays in the outbox, and the alarm tries it again.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** A live session writes its report to D1 at this interval, so a lost object leaves its counts. */
export const CHECKPOINT_MS = 5 * MINUTE_MS;
/** The recorder reads the live stream of the schedule at most once in this time. */
export const SCHEDULE_READ_MS = 5 * MINUTE_MS;
/** The wait before a D1 write that failed runs again. */
export const WRITE_RETRY_MS = MINUTE_MS;
/** The attempts of one D1 write, about one day. The hourly job then ends a live row that the recorder lost. */
export const MAX_WRITE_ATTEMPTS = 1440;

/** What the recorder needs from the page's ChannelIngest object. */
export interface SessionHostOptions {
  sql: SqlStorage;
  db: D1Database;
  streamerId: () => string | undefined;
  /** Sets the object's alarm to `at`, unless it already runs earlier. */
  schedule: (at: number) => Promise<void>;
  /** Whether a consumer listens: the object reads YouTube only then. */
  listening: () => boolean;
  /** Asks the provider if the channel is live. Null: the provider cannot say. */
  check: (platform: ActivityPlatform) => Promise<boolean | null>;
  /**
   * Runs after the first report of a session and after its last report reached D1: the stream started or ended at
   * the time `at`. A failure of it must not hold the outbox, so it reports its own failures.
   */
  written: (at: number) => Promise<void>;
}

interface Stored {
  state: SessionState;
  /** The D1 ID of the open session. */
  sessionId: string | null;
  /** The last report of the open session in the outbox. */
  checkpointAt: number;
  /** The channels that wait for a check. */
  checks: SessionPlatform[];
}

const platformSchema = z.enum(SESSION_PLATFORMS);
const time = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const storedSchema: z.ZodType<Stored> = z.object({
  state: sessionStateSchema,
  sessionId: z.uuid().nullable(),
  checkpointAt: time,
  checks: z.array(platformSchema).max(SESSION_PLATFORMS.length),
});

const openingFields = {
  startedAt: time,
  startedBy: z.enum(SESSION_STARTS),
  eventId: z.string().min(1).max(MAX_EVENT_ID_LENGTH).nullable(),
  title: z.string().max(STREAM_TITLE_LENGTH).nullable(),
};

/** A stored write. Its report has no facts of the page yet, and it is valid as it is. */
const writeSchema: z.ZodType<ReportWrite> = z.object({
  id: z.uuid(),
  opening: z.object(openingFields),
  closing: z
    .object({
      ...openingFields,
      endedAt: time,
      endedBy: z.enum(SESSION_ENDS),
      intervals: z.array(liveIntervalSchema).max(MAX_INTERVALS),
    })
    .nullable(),
  report: sessionReportSchema,
  end: time,
});

// A type, not an interface: a row of SqlStorage needs an index signature.
type OutboxRow = { seq: number; body: string; attempts: number };

function fresh(): Stored {
  return {
    state: EMPTY_SESSION_STATE,
    sessionId: null,
    checkpointAt: 0,
    checks: [],
  };
}

/** Only the error class: a message can carry stored text. */
function cause(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/** The recorder of a ChannelIngest object. Twitch answers a check with Get Streams; Kick cannot answer one. */
export function sessionsOf(
  ctx: DurableObjectState,
  env: AppEnv,
  streamerId: () => string | undefined,
  schedule: (at: number) => Promise<void>,
  connection: (platform: ActivityPlatform) => Promise<Connection | null>,
  youtubeLive: () => Promise<boolean | null>,
  written: (at: number) => Promise<void>,
): SessionHost {
  // A socket that closes stays in the list during its close handler: only an open socket listens.
  const listening = (): boolean =>
    ctx.getWebSockets("activity").some((socket: WebSocket): boolean => socket.readyState === WebSocket.OPEN);
  const check = async (platform: ActivityPlatform): Promise<boolean | null> => {
    if (platform === "youtube") return youtubeLive();
    if (platform !== "twitch" || env.APP_ENV === "test" || !activityAvailable(env)) return null;
    const twitch: Connection | null = await connection("twitch");
    if (!twitch) return null;
    return (await twitchLiveStream(env, twitch.externalId)) !== null;
  };
  return new SessionHost({
    sql: ctx.storage.sql,
    db: env.DB,
    streamerId,
    schedule,
    listening,
    check,
    written,
  });
}

export class SessionHost {
  private stored: Stored = fresh();
  /** The people rows of the open session, so the limit needs no count for each message. */
  private people = 0;
  private scheduleReadAt = 0;
  private retryAt: number | null = null;
  /** The number of wipes. Work that a wipe overtook writes nothing. */
  private wipes = 0;
  private flushing: Promise<void> | null = null;
  /** The session whose first report this object sent to D1. After a restart of the object, a report tells again. */
  private told: string | null = null;
  private key: string | null = null;

  constructor(private readonly options: SessionHostOptions) {}

  /** Makes the tables and restores the state. A stored state that is not valid ends the open session in memory. */
  load(): void {
    const sql: SqlStorage = this.options.sql;
    createSessionTables(sql);
    const raw: unknown = readKv(sql, "state");
    const parsed = storedSchema.safeParse(raw);
    if (!parsed.success && raw !== undefined) {
      // The hourly job ends the D1 row of a session that the recorder lost.
      console.warn("stream_session_state_invalid");
      clearSessionTables(sql);
    }
    this.stored = parsed.success ? parsed.data : fresh();
    this.people = countOf(sql, "SELECT count(*) AS n FROM session_people");
  }

  /**
   * The start of the stream session that counts now, or null when none counts. The AI check counts the violations of a
   * viewer from here (docs/chat-bot.md#escalation): each new stream starts the ladder again.
   */
  currentStart(now: number): number | null {
    const session = this.stored.state.session;
    return session !== null && sessionCounts(this.stored.state, now) ? session.startedAt : null;
  }

  /** The page is going away, and the caller deleted the storage: the recorder starts again with empty tables. */
  wipe(): void {
    this.wipes += 1;
    this.stored = fresh();
    this.people = 0;
    this.scheduleReadAt = 0;
    this.retryAt = null;
    this.flushing = null;
    this.key = null;
    createSessionTables(this.options.sql);
  }

  /** A disconnect deletes the person keys of the platform. The counts of the reports stay. */
  dropPlatform(platform: ActivityPlatform): void {
    const sql: SqlStorage = this.options.sql;
    sql.exec("DELETE FROM page_people WHERE platform = ?", platform);
    sql.exec("DELETE FROM session_people WHERE platform = ?", platform);
    if (this.stored.state.session !== null) sql.exec(SESSION_SQL.flag, platform, 0, 0);
    this.people = countOf(sql, "SELECT count(*) AS n FROM session_people");
  }

  /** Reads the live stream of the schedule, at most once in SCHEDULE_READ_MS. A read that fails changes nothing. */
  async ready(now: number): Promise<void> {
    const streamerId: string | undefined = this.options.streamerId();
    if (streamerId === undefined || now - this.scheduleReadAt < SCHEDULE_READ_MS) return;
    this.scheduleReadAt = now;
    const wipes: number = this.wipes;
    let window: ScheduleWindow | null;
    try {
      window = await scheduleWindow(this.options.db, streamerId, now);
    } catch (error: unknown) {
      console.warn("stream_session_schedule_failed", { cause: cause(error) });
      return;
    }
    if (wipes !== this.wipes || JSON.stringify(window) === JSON.stringify(this.stored.state.schedule)) return;
    this.step({ type: "scheduleLive", window }, Date.now());
  }

  /** A consumer connected, or the last one left: the unwatched time of YouTube starts or ends now. */
  listenersChanged(now: number): void {
    if (this.options.streamerId() !== undefined) this.watch(now);
  }

  /** A live signal of a channel. */
  signal(event: ActivityStream, now: number): void {
    if (sessionPlatform(event.platform)) this.step(streamSignal({ ...event, platform: event.platform }), now);
  }

  /**
   * One event that the object stored and sent. A status changes the interruption of a channel. Live chat and
   * support that the platform sends count while the session counts. A replay, a direct tip, and a topic credit
   * never count. A support event counts one time in a session, and not when the platform says that it occurred
   * before the session.
   */
  receive(event: ActivityEvent, now: number): void {
    if (event.platform === "instagram") return;
    if (event.kind === "status") {
      this.interrupt(event.platform, channelInterruption(event.status) ?? this.idle(event.platform), now);
      return;
    }
    if (event.kind === "chat") {
      if (event.live) this.counted(event.platform, now, (bucket: number): void => this.chat(event, bucket));
    } else if (isSupport(event)) {
      const platform = event.platform;
      if (!event.replay && platform !== "direct" && PLATFORM_SUPPORT[platform].includes(event.kind))
        this.counted(platform, now, (bucket: number): void => this.support(platform, event, bucket));
    } else if (event.kind === "delete" && sessionCounts(this.stored.state, now)) {
      this.options.sql.exec(SESSION_SQL.count, event.platform, 0, 1, 0);
    }
  }

  /** The admission dropped these events: the counts of a platform with one of them can be low. */
  dropped(events: readonly ActivityEvent[], now: number): void {
    if (!sessionCounts(this.stored.state, now)) return;
    for (const event of events)
      if ((event.kind === "chat" || isSupport(event)) && event.platform !== "direct")
        this.options.sql.exec(SESSION_SQL.flag, event.platform, 1, 1);
  }

  /** The alarm: the deadlines, the checks, and the D1 writes. Then the next alarm. */
  async alarm(now: number): Promise<void> {
    if (this.options.streamerId() === undefined) return;
    await this.ready(now);
    this.watch(now);
    if (this.stored.state.session !== null) this.step({ type: "tick" }, now);
    // An open session still reads the keys from its start: the end of the session expires them.
    if (this.stored.state.session === null) this.expireKeys(now);
    await this.runChecks();
    await this.flush();
    await this.wake(Date.now());
  }

  /** Sends the outbox to D1 in its order. One flush runs at a time; a call during a flush waits for it. */
  flush(): Promise<void> {
    this.flushing ??= this.drain().finally((): void => {
      this.flushing = null;
    });
    return this.flushing;
  }

  /** Sets the alarm for the next deadline of the session, a check, a checkpoint, or a write that failed. */
  async wake(now: number): Promise<void> {
    const times: number[] = [];
    const next: number | null = nextWakeAt(this.stored.state, now);
    if (next !== null) times.push(next, this.stored.checkpointAt + CHECKPOINT_MS);
    if (this.stored.checks.length > 0) times.push(now);
    if (this.retryAt !== null) times.push(this.retryAt);
    const keys: number | null = this.stored.state.session === null ? this.keysExpireAt() : null;
    if (keys !== null) times.push(keys);
    if (times.length > 0) await this.options.schedule(Math.max(now, Math.min(...times)));
  }

  // Steps -------------------------------------------------------------------------------------------------------

  /** One step of the rules. The effects apply in their order, then the state and a due checkpoint are saved. */
  private step(signal: SessionSignal, now: number): void {
    const { state, effects } = sessionStep(this.stored.state, signal, now);
    for (const effect of effects) this.apply(effect, now);
    this.stored.state = state;
    const session: OpenSession | null = state.session;
    if (session !== null && now - this.stored.checkpointAt >= CHECKPOINT_MS) this.checkpoint(session, now);
    writeKv(this.options.sql, "state", this.stored);
  }

  /** The interruption of each channel: an outage from its status, or no consumer for YouTube. */
  private interrupt(platform: SessionPlatform, interruption: Interruption | null, now: number): void {
    if ((this.stored.state.interrupted[platform] ?? null) === interruption) return;
    this.step({ type: "status", platform, interruption }, now);
  }

  /** A channel without an outage: YouTube is unwatched while no consumer listens. */
  private idle(platform: SessionPlatform): Interruption | null {
    return platform === "youtube" && !this.options.listening() ? "unwatched" : null;
  }

  /** The start or the end of the unwatched time of YouTube. An outage holds until its status ends it. */
  private watch(now: number): void {
    if (this.stored.state.interrupted.youtube !== "outage") this.interrupt("youtube", this.idle("youtube"), now);
  }

  /** Activity of a channel: a step, and then the count while the session counts. */
  private counted(platform: SessionPlatform, now: number, count: (bucket: number) => void): void {
    this.watch(now);
    this.step({ type: "activity", platform }, now);
    const session: OpenSession | null = this.stored.state.session;
    if (session === null || !sessionCounts(this.stored.state, now)) return;
    count(Math.min(Math.floor((now - session.startedAt) / BUCKET_MS), MAX_BUCKETS - 1));
  }

  private chat(event: Extract<ActivityEvent, { kind: "chat" }>, bucket: number): void {
    const sql: SqlStorage = this.options.sql;
    sql.exec(SESSION_SQL.bucket, bucket, event.platform, 1, 0);
    sql.exec(SESSION_SQL.count, event.platform, 1, 0, 0);
    this.person(event.platform, event.user.id, 1, 0);
  }

  private support(platform: ActivityPlatform, event: ActivitySupport, bucket: number): void {
    const sql: SqlStorage = this.options.sql;
    // The first YouTube page after a connect can hold an old event. An event without a time counts.
    const startedAt: number = this.stored.state.session?.startedAt ?? 0;
    if (event.sentAt !== undefined && event.sentAt < startedAt) return;
    // The object forgets an event ID after SEEN_TTL_MS, and a YouTube page can come again later than that.
    if (sql.exec(SESSION_SQL.supportId, event.id).toArray().length === 0) return;
    sql.exec(SESSION_SQL.bucket, bucket, platform, 0, 1);
    sql.exec(
      SESSION_SQL.support,
      platform,
      event.kind,
      event.currency ?? "",
      event.amount === null ? 0 : 1,
      event.amount ?? 0,
    );
    sql.exec(SESSION_SQL.count, platform, 0, 0, event.anonymous ? 1 : 0);
    if (!event.anonymous && event.sender !== null) this.person(platform, event.sender.id, 0, 1);
  }

  /** The key of a person: HMAC-SHA256 of the page secret and `platform:userId`, 128 bits. */
  private person(platform: ActivityPlatform, userId: string, chatted: number, supported: number): void {
    const sql: SqlStorage = this.options.sql;
    const id: string = this.keyOf(platform, userId);
    const known: boolean = countOf(sql, "SELECT count(*) AS n FROM session_people WHERE key = ?", id) > 0;
    if (!known && this.people >= MAX_SESSION_PEOPLE) {
      sql.exec(SESSION_SQL.flag, platform, 1, 1);
      return;
    }
    sql.exec(SESSION_SQL.person, id, platform, chatted, supported);
    if (!known) this.people += 1;
  }

  private keyOf(platform: ActivityPlatform, userId: string): string {
    return nodeCrypto.createHmac("sha256", this.secret()).update(`${platform}:${userId}`).digest("hex").slice(0, 32);
  }

  /**
   * Deletes the key of one viewer, for the request of a viewer without an account. The open session then counts one
   * person less, so its counts of the platform are "at least". False: the page has no key of the viewer.
   */
  forget(platform: ActivityPlatform, userId: string): boolean {
    const sql: SqlStorage = this.options.sql;
    const key: string = this.keyOf(platform, userId);
    const page: number = sql.exec("DELETE FROM page_people WHERE key = ? RETURNING key", key).toArray().length;
    const session: number = sql.exec("DELETE FROM session_people WHERE key = ? RETURNING key", key).toArray().length;
    // The open session counts one person less now: its counts of the platform are "at least".
    if (session > 0) sql.exec(SESSION_SQL.flag, platform, 1, 1);
    this.people = countOf(sql, "SELECT count(*) AS n FROM session_people");
    return page + session > 0;
  }

  /** The secret of the person keys of the page. It never leaves the object. */
  private secret(): string {
    if (this.key !== null) return this.key;
    const stored: unknown = readKv(this.options.sql, "secret");
    this.key = typeof stored === "string" && /^[0-9a-f]{64}$/.test(stored) ? stored : null;
    if (this.key === null) {
      this.key = nodeCrypto.randomBytes(32).toString("hex");
      writeKv(this.options.sql, "secret", this.key);
    }
    return this.key;
  }

  // Effects -----------------------------------------------------------------------------------------------------

  private apply(effect: SessionEffect, now: number): void {
    const sql: SqlStorage = this.options.sql;
    switch (effect.type) {
      case "open":
        this.stored.sessionId = crypto.randomUUID();
        this.stored.checkpointAt = now;
        this.enqueue(effect.session, null, now, false);
        return;
      case "close":
        this.close(effect.session, now);
        return;
      case "gapStart":
        if (countOf(sql, "SELECT count(*) AS n FROM session_gaps") < MAX_GAPS)
          sql.exec(
            "INSERT INTO session_gaps (platform, reason, from_at) VALUES (?, ?, ?)",
            effect.platform,
            effect.reason,
            effect.at,
          );
        return;
      case "gapEnd":
        sql.exec(SESSION_SQL.gapEnd, effect.platform, effect.reason, effect.at);
        return;
      case "check":
        if (!this.stored.checks.includes(effect.platform)) this.stored.checks.push(effect.platform);
        return;
    }
  }

  /** The live report of the open session, at most once in CHECKPOINT_MS. */
  private checkpoint(session: OpenSession, now: number): void {
    this.stored.checkpointAt = now;
    const opening: SessionOpening = {
      startedAt: session.startedAt,
      startedBy: session.startedBy,
      eventId: session.eventId,
      title: session.title,
    };
    this.enqueue(opening, null, now, false);
  }

  /** The end of a session: its final report, the person keys of the page, and empty session tables. */
  private close(closing: SessionClosing, now: number): void {
    const sql: SqlStorage = this.options.sql;
    this.enqueue(closing, closing, closing.endedAt, true);
    sql.exec(SESSION_SQL.remember, closing.endedAt);
    this.expireKeys(now);
    const over: number = countOf(sql, "SELECT count(*) AS n FROM page_people") - MAX_PAGE_PEOPLE;
    if (over > 0) sql.exec(SESSION_SQL.trim, over);
    if (readKv(sql, "historySince") === undefined) writeKv(sql, "historySince", closing.startedAt);
    clearSessionTables(sql);
    this.people = 0;
    this.stored.sessionId = null;
    this.stored.checks = [];
  }

  /** Deletes the person keys that are older than the look-back time of their platform. */
  private expireKeys(now: number): void {
    for (const platform of CHANNEL_PLATFORMS)
      this.options.sql.exec(
        "DELETE FROM page_people WHERE platform = ? AND last_at < ?",
        platform,
        now - PEOPLE_LOOKBACK_DAYS[platform] * DAY_MS,
      );
  }

  /** When the oldest person key expires, or null for none. A page without a new session still loses its keys. */
  private keysExpireAt(): number | null {
    const rows = this.options.sql
      .exec<{ platform: ActivityPlatform; at: number }>(
        "SELECT platform, min(last_at) AS at FROM page_people GROUP BY platform",
      )
      .toArray();
    const times: number[] = rows.map((row): number => row.at + PEOPLE_LOOKBACK_DAYS[row.platform] * DAY_MS + 1);
    return times.length > 0 ? Math.min(...times) : null;
  }

  /** Adds a report to the outbox. A live report takes the place of the waiting live report of its session. */
  private enqueue(opening: SessionOpening, closing: SessionClosing | null, end: number, final: boolean): void {
    const id: string | null = this.stored.sessionId;
    if (id === null) return;
    const sql: SqlStorage = this.options.sql;
    const write: ReportWrite = {
      id,
      opening,
      closing,
      report: this.report(opening, closing, end),
      end,
    };
    if (!final) sql.exec("DELETE FROM session_outbox WHERE session_id = ? AND final = 0", id);
    sql.exec(
      "INSERT INTO session_outbox (session_id, final, body) VALUES (?, ?, ?)",
      id,
      final ? 1 : 0,
      JSON.stringify(write),
    );
  }

  // Reports -----------------------------------------------------------------------------------------------------

  /** The report from the tables of the object. D1 adds the facts of the page when it is written. */
  private report(opening: SessionOpening, closing: SessionClosing | null, end: number): SessionReport {
    const sql: SqlStorage = this.options.sql;
    const start: number = opening.startedAt;
    const intervals: LiveInterval[] = closing?.intervals ?? this.liveIntervals(end);
    const length: number = Math.min(MAX_BUCKETS, Math.max(0, Math.ceil((end - start) / BUCKET_MS)));
    const gaps: SessionGap[] = sql
      .exec<{
        platform: ActivityPlatform;
        reason: GapReason;
        from_at: number;
        to_at: number | null;
      }>("SELECT platform, reason, from_at, to_at FROM session_gaps ORDER BY from_at, seq")
      .toArray()
      .filter((row): boolean => GAP_REASONS.includes(row.reason) && row.from_at <= end)
      .map(
        (row): SessionGap => ({
          platform: row.platform,
          reason: row.reason,
          from: row.from_at,
          to: Math.min(end, row.to_at ?? end),
        }),
      );
    const names = new Set<ActivityPlatform>(intervals.map((interval: LiveInterval) => interval.platform));
    for (const row of sql
      .exec<{
        platform: ActivityPlatform;
      }>("SELECT platform FROM session_counts")
      .toArray())
      names.add(row.platform);
    const platforms: SessionReport["summary"]["platforms"] = {};
    const chat: SessionReport["timeline"]["chat"] = {};
    const support: SessionReport["timeline"]["support"] = {};
    for (const name of CHANNEL_PLATFORMS) {
      if (!names.has(name)) continue;
      platforms[name] = this.platformSummary(name, start, gaps);
      chat[name] = Array.from({ length }, (): number => 0);
      support[name] = Array.from({ length }, (): number => 0);
    }
    const rows = sql
      .exec<{
        bucket: number;
        platform: ActivityPlatform;
        chat: number;
        support: number;
      }>("SELECT bucket, platform, chat, support FROM session_buckets")
      .toArray();
    for (const row of rows) {
      const index: number = Math.min(row.bucket, length - 1);
      const chatList: number[] | undefined = chat[row.platform];
      const supportList: number[] | undefined = support[row.platform];
      if (index < 0 || !chatList || !supportList) continue;
      chatList[index] += row.chat;
      supportList[index] += row.support;
    }
    const historySince: unknown = readKv(sql, "historySince");
    return {
      summary: {
        v: 1,
        startedAt: start,
        endedAt: closing?.endedAt ?? null,
        startedBy: opening.startedBy,
        endedBy: closing?.endedBy ?? null,
        title: opening.title,
        platforms,
        page: { pollVotes: 0, topicsFeatured: 0, authorsCredited: 0 },
        historySince: typeof historySince === "number" ? historySince : null,
      },
      timeline: {
        v: 1,
        bucketMs: BUCKET_MS,
        start,
        chat,
        support,
        votes: [],
        intervals,
        gaps,
        markers: [],
      },
    };
  }

  /** The intervals of the open session until `end`. An interval that did not end has the reason `provider`. */
  private liveIntervals(end: number): LiveInterval[] {
    const session: OpenSession | null = this.stored.state.session;
    if (session === null) return [];
    const intervals: LiveInterval[] = [...session.intervals];
    for (const name of SESSION_PLATFORMS) {
      const live = session.platforms[name];
      if (live)
        intervals.push({
          platform: name,
          from: live.since,
          to: Math.max(live.since, end),
          endedBy: "provider",
        });
    }
    return intervals;
  }

  private platformSummary(platform: ActivityPlatform, start: number, gaps: readonly SessionGap[]): PlatformSummary {
    const sql: SqlStorage = this.options.sql;
    const counts = sql
      .exec<{
        chat: number;
        removed: number;
        anonymous: number;
        short: number;
        keys: number;
      }>("SELECT chat, removed, anonymous, short, keys FROM session_counts WHERE platform = ?", platform)
      .toArray()[0] ?? { chat: 0, removed: 0, anonymous: 0, short: 0, keys: 1 };
    const total: number = countOf(sql, "SELECT count(*) AS n FROM session_people WHERE platform = ?", platform);
    const cutoff: number = start - PEOPLE_LOOKBACK_DAYS[platform] * DAY_MS;
    const [support, overflow] = this.supportSummary(platform, counts.anonymous);
    const interrupted: boolean = gaps.some(
      (gap: SessionGap): boolean =>
        gap.platform === platform && (gap.reason === "outage" || gap.reason === "unwatched"),
    );
    return {
      chatMessages: counts.chat,
      removedMessages: counts.removed,
      peopleInChat: countOf(
        sql,
        "SELECT count(*) AS n FROM session_people WHERE platform = ? AND chatted = 1",
        platform,
      ),
      atLeast: counts.short === 1 || interrupted || overflow,
      contributors:
        counts.keys === 1
          ? {
              total,
              seenBefore: countOf(sql, SESSION_SQL.seenBefore, platform, cutoff),
            }
          : null,
      support,
    };
  }

  /**
   * The support of a platform. A report keeps the money of MAX_CURRENCIES currencies, those with the most events.
   * True with it: the money of a further currency is not in the report, so the counts are "at least".
   */
  private supportSummary(platform: ActivityPlatform, anonymous: number): [SupportSummary, boolean] {
    const summary: SupportSummary = {
      events: {},
      amounts: {},
      money: {},
      anonymous,
    };
    const rows = this.options.sql
      .exec<{
        kind: SupportKind;
        currency: string;
        events: number;
        priced: number;
        amount: number;
      }>(
        "SELECT kind, currency, events, priced, amount FROM session_support WHERE platform = ? ORDER BY events DESC, currency",
        platform,
      )
      .toArray();
    let overflow = false;
    for (const row of rows) {
      summary.events[row.kind] = (summary.events[row.kind] ?? 0) + row.events;
      if (row.priced === 0) continue;
      if (row.currency === "") summary.amounts[row.kind] = (summary.amounts[row.kind] ?? 0) + row.amount;
      else if (row.currency in summary.money || Object.keys(summary.money).length < MAX_CURRENCIES)
        summary.money[row.currency] = (summary.money[row.currency] ?? 0) + row.amount;
      else overflow = true;
    }
    return [summary, overflow];
  }

  // D1 ----------------------------------------------------------------------------------------------------------

  private async runChecks(): Promise<void> {
    const wipes: number = this.wipes;
    for (const platform of this.stored.checks) {
      let live: boolean | null;
      try {
        live = await this.options.check(platform);
      } catch (error: unknown) {
        console.warn("stream_session_check_failed", {
          platform,
          cause: cause(error),
        });
        live = null;
      }
      if (wipes !== this.wipes) return;
      this.stored.checks = this.stored.checks.filter((name: SessionPlatform): boolean => name !== platform);
      this.step({ type: "checked", platform, live }, Date.now());
    }
  }

  private async drain(): Promise<void> {
    // After a failure, the next attempt waits for its time: a delivery does not start it early. The alarm stays.
    if (this.retryAt !== null && Date.now() < this.retryAt) return;
    const wipes: number = this.wipes;
    const sql: SqlStorage = this.options.sql;
    for (;;) {
      const streamerId: string | undefined = this.options.streamerId();
      const row: OutboxRow | undefined = sql
        .exec<OutboxRow>("SELECT seq, body, attempts FROM session_outbox ORDER BY seq LIMIT 1")
        .toArray()[0];
      if (!row || streamerId === undefined) {
        this.retryAt = null;
        return;
      }
      const done: boolean = await this.send(row, streamerId);
      if (wipes !== this.wipes) return;
      if (!done) {
        sql.exec("UPDATE session_outbox SET attempts = attempts + 1 WHERE seq = ?", row.seq);
        this.retryAt = Date.now() + WRITE_RETRY_MS;
        await this.options.schedule(this.retryAt);
        return;
      }
      sql.exec("DELETE FROM session_outbox WHERE seq = ?", row.seq);
    }
  }

  /** Tells the start and the end of a session, after D1 has the report of it. */
  private async tell(write: ReportWrite): Promise<void> {
    const ended: number | undefined = write.closing?.endedAt;
    if (ended === undefined && this.told === write.id) return;
    this.told = write.id;
    await this.options.written(ended ?? Date.now());
  }

  /**
   * Sends one write. False: D1 failed, and the write waits for its next attempt. A write that fails at each attempt
   * must not hold the later ones: after the last attempt it goes, with an error in the log.
   */
  private async send(row: OutboxRow, streamerId: string): Promise<boolean> {
    let body: unknown = null;
    try {
      body = JSON.parse(row.body);
    } catch {
      // A damaged row is not valid: the schema refuses null.
    }
    const parsed = writeSchema.safeParse(body);
    if (!parsed.success) {
      console.warn("stream_session_write_invalid");
      return true;
    }
    try {
      if (await writeReport(this.options.db, streamerId, parsed.data, Date.now())) await this.tell(parsed.data);
      else console.warn("stream_session_report_invalid");
      return true;
    } catch (error: unknown) {
      console.error("stream_session_write_failed", { cause: cause(error), attempts: row.attempts + 1 });
      if (row.attempts + 1 < MAX_WRITE_ATTEMPTS) return false;
      console.error("stream_session_write_dropped");
      return true;
    }
  }
}
