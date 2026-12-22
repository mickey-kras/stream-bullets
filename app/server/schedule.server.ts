import { z } from "zod";
import type { AppEnv } from "../env";
import { effectiveStatus, expandSeries, SERIES_HORIZON_MS, type SeriesRule } from "../lib/schedule";
import { addDays, localDateOf, parseDate, weekdayOf, zonedParts, zonedTime, type LocalDate } from "../lib/zoned";
import type { EventTopic, StreamEvent, StreamEventStatus, StreamImage, StreamLink, StreamPlatform } from "../types";
import { assertStreamerWritable } from "./access.server";
import { consumeMutationQuota } from "./data.server";
import { hiddenEntry } from "./hidden-sql";
import { HttpError } from "./http.server";
import { refreshPageOverlay } from "./overlay.server";
import { mapLimit } from "./concurrency";
import { inTurn } from "./sequence";
import { buildCalendar, type IcsEvent } from "./ics";
import type { Game, PublishPlatform } from "../lib/schedule-publish";
import { isPublished, unpublishEvents } from "./schedule-publish.server";
import { eventDeleteSchema, eventInputSchema, eventPatchSchema, type EventInput, type EventPatch } from "./validation";

// Cap upcoming streams in writes and cron below `UPCOMING_LIMIT`, so reads include every upcoming stream.
export const MAX_UPCOMING_EVENTS = 400;
// Streams that ended this long ago are deleted by the hourly cron.
export const EVENT_RETENTION_MS = 400 * 86_400_000;

interface EventRow {
  id: string;
  streamer_id: string;
  series_id: string | null;
  title: string;
  notes: string;
  starts_at: number;
  duration_min: number;
  platform: StreamPlatform;
  url: string;
  status: StreamEventStatus;
  vod_url: string | null;
  repeat_days: number;
  repeat_until: number | null;
  tz: string;
  is_exception: number;
  imported: number;
  hidden: number;
  created_at: number;
  updated_at: number;
  sequence: number;
}

interface OwnedEventRow extends EventRow {
  owner_id: string;
}

function parsed<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, result.error.issues[0]?.message ?? "Invalid input.");
  return result.data;
}

async function topicsFor(env: AppEnv, ids: string[]): Promise<Map<string, EventTopic[]>> {
  if (ids.length === 0) return new Map<string, EventTopic[]>();
  const map = new Map<string, EventTopic[]>(ids.map((id: string): [string, EventTopic[]] => [id, []]));
  const { results } = await env.DB.prepare(`SELECT t.event_id, e.id, e.title, e.category
    FROM stream_event_topics t JOIN entries e ON e.id=t.entry_id
    WHERE t.event_id IN (SELECT value FROM json_each(?)) AND NOT ${hiddenEntry("e")} ORDER BY e.created_at`)
    .bind(JSON.stringify(ids))
    .all<{ event_id: string; id: string; title: string; category: string }>();
  for (const row of results) map.get(row.event_id)?.push({ id: row.id, title: row.title, category: row.category });
  return map;
}

// The other platforms of each stream that the schedule import linked to it.
/** What the schedule import read for an entry: the other platforms, the Twitch category and the picture. */
interface SourceInfo {
  alsoOn: StreamLink[];
  category: StreamEvent["category"];
  image: StreamImage | null;
}

const NO_SOURCES: SourceInfo = { alsoOn: [], category: null, image: null };

interface SourceRow {
  event_id: string;
  platform: StreamPlatform;
  url: string;
  category: string | null;
  image_url: string | null;
}

function addSource(info: SourceInfo, link: SourceRow, primary: StreamPlatform | undefined): void {
  if (link.platform !== primary) info.alsoOn.push({ platform: link.platform, url: link.url });
  const image: string | null = link.image_url
    ? `/images/stream/${encodeURIComponent(link.event_id)}/${link.platform}`
    : null;
  if (link.platform === "twitch" && link.category) info.category = { name: link.category, cover: image };
  // A YouTube thumbnail wins over a Twitch cover: it shows this stream, the cover only its category.
  if (image && (link.platform === "youtube" || !info.image)) {
    const youtube = link.platform === "youtube";
    info.image = { url: image, small: youtube ? `${image}/small` : image, kind: youtube ? "thumbnail" : "cover" };
  }
}

async function sourcesFor(env: AppEnv, rows: EventRow[]): Promise<Map<string, SourceInfo>> {
  if (rows.length === 0) return new Map<string, SourceInfo>();
  const map = new Map<string, SourceInfo>(
    rows.map((row: EventRow): [string, SourceInfo] => [row.id, { alsoOn: [], category: null, image: null }]),
  );
  const { results } = await env.DB.prepare(`SELECT event_id, platform, url, category, image_url
    FROM stream_event_sources WHERE event_id IN (SELECT value FROM json_each(?)) ORDER BY platform`)
    .bind(JSON.stringify(rows.map((row: EventRow): string => row.id)))
    .all<SourceRow>();
  const platforms = new Map<string, StreamPlatform>(
    rows.map((row: EventRow): [string, StreamPlatform] => [row.id, row.platform]),
  );
  for (const link of results) {
    const info = map.get(link.event_id);
    if (info) addSource(info, link, platforms.get(link.event_id));
  }
  return map;
}

// The stream that StreamBullets published on the primary platform of each event, for the public links: the URL that
// the owner entered can be a channel page (docs/schedule-publishing.md).
async function publishedUrls(env: AppEnv, rows: readonly EventRow[]): Promise<Map<string, string>> {
  if (rows.length === 0) return new Map<string, string>();
  const { results } = await env.DB.prepare(`SELECT p.event_id, p.url FROM stream_event_publications p
      JOIN stream_events e ON e.id=p.event_id AND e.platform=p.platform
    WHERE p.event_id IN (SELECT value FROM json_each(?)) AND p.url IS NOT NULL AND p.state <> 'cancelled'`)
    .bind(JSON.stringify(rows.map((row: EventRow): string => row.id)))
    .all<{ event_id: string; url: string }>();
  return new Map<string, string>(results.map((row): [string, string] => [row.event_id, row.url]));
}

// The game of each single stream that has one (docs/schedule-publishing.md).
async function gamesFor(env: AppEnv, ids: string[]): Promise<Map<string, Game>> {
  if (ids.length === 0) return new Map<string, Game>();
  const { results } = await env.DB.prepare(`SELECT event_id, game_id, game_name FROM stream_event_games
    WHERE event_id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(ids))
    .all<{ event_id: string; game_id: string; game_name: string }>();
  return new Map<string, Game>(
    results.map((row): [string, Game] => [row.event_id, { id: row.game_id, name: row.game_name }]),
  );
}

async function eventValues(env: AppEnv, rows: EventRow[], now: number): Promise<StreamEvent[]> {
  const ids: string[] = rows.map((row: EventRow): string => row.id);
  const [topics, sources, games, published] = await Promise.all([
    topicsFor(env, ids),
    sourcesFor(env, rows),
    gamesFor(env, ids),
    publishedUrls(env, rows),
  ]);
  return rows.map(
    (row: EventRow): StreamEvent => ({
      ...eventValue(row, topics.get(row.id) ?? [], sources.get(row.id) ?? NO_SOURCES, games.get(row.id) ?? null, now),
      publishedUrl: published.get(row.id) ?? null,
    }),
  );
}

function eventValue(
  row: EventRow,
  topics: EventTopic[],
  sources: SourceInfo,
  game: Game | null,
  now: number,
): Omit<StreamEvent, "publishedUrl"> {
  return {
    id: row.id,
    seriesId: row.series_id,
    title: row.title,
    notes: row.notes,
    startsAt: row.starts_at,
    durationMin: row.duration_min,
    platform: row.platform,
    url: row.url,
    status: effectiveStatus(row.status, row.starts_at, row.duration_min, now),
    vodUrl: row.vod_url,
    repeatDays: row.repeat_days,
    repeatUntil: row.repeat_until,
    tz: row.tz,
    topics,
    alsoOn: sources.alsoOn,
    category: sources.category,
    image: sources.image,
    game,
    updatedAt: row.updated_at,
    sequence: row.sequence,
    hidden: row.hidden === 1,
  };
}

// Upcoming streams read at most: more than `MAX_UPCOMING_EVENTS`, which no write passes.
export const UPCOMING_LIMIT = 500;
// Past streams the schedule shows at most, newest kept.
export const PAST_LIMIT = 200;

// Read upcoming/past separately to prevent history displacing upcoming streams. Return `[from, to)` oldest
// first; retain only the newest `past` historical rows. Without `limits.hidden`, leave out the streams that the
// owner took off the schedule.
async function eventRows(
  env: AppEnv,
  streamerId: string,
  range: { from: number; to: number; now: number },
  limits: { upcoming: number; past: number; hidden: boolean },
): Promise<EventRow[]> {
  const overlap = `streamer_id=? AND starts_at < ? AND starts_at + duration_min * 60000 > ?${limits.hidden ? "" : " AND hidden=0"}`;
  const [upcoming, past] = await env.DB.batch<EventRow>([
    env.DB.prepare(`SELECT * FROM stream_events WHERE ${overlap} AND starts_at >= ?
      ORDER BY starts_at, id LIMIT ?`).bind(streamerId, range.to, range.from, range.now, limits.upcoming),
    env.DB.prepare(`SELECT * FROM stream_events WHERE ${overlap} AND starts_at < ?
      ORDER BY starts_at DESC, id DESC LIMIT ?`).bind(streamerId, range.to, range.from, range.now, limits.past),
  ]);
  return [...past.results].reverse().concat(upcoming.results);
}

// Streams that overlap `[from, to)`, oldest first: up to 500 from `now` on and the 200 latest before it. `hidden`:
// with the streams that the owner took off the schedule, for the owner.
export async function listEvents(
  env: AppEnv,
  streamerId: string,
  from: number,
  to: number,
  now: number = Date.now(),
  hidden: boolean = false,
): Promise<StreamEvent[]> {
  const limits = { upcoming: UPCOMING_LIMIT, past: PAST_LIMIT, hidden };
  const results = await eventRows(env, streamerId, { from, to, now }, limits);
  return eventValues(env, results, now);
}

// Topics the owner can link to a stream: the 30 newest.
export async function listTopicChoices(env: AppEnv, streamerId: string): Promise<EventTopic[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, title, category FROM entries WHERE streamer_id=? AND kind='topic' AND NOT ${hiddenEntry()}
      ORDER BY created_at DESC, id DESC LIMIT 30`,
  )
    .bind(streamerId)
    .all<EventTopic>();
  return results;
}

// The range the streamer page loads first: 90 days back (past streams) and the 12 weeks a series covers.
export function defaultRange(now: number): { from: number; to: number } {
  return { from: now - 90 * 86_400_000, to: now + SERIES_HORIZON_MS + 7 * 86_400_000 };
}

async function ownStreamerId(env: AppEnv, viewerId: string): Promise<string> {
  const row = await env.DB.prepare("SELECT id FROM streamers WHERE owner_id=?").bind(viewerId).first<{ id: string }>();
  if (!row) throw new HttpError(403, "Only streamers can schedule streams.");
  return row.id;
}

async function ownedEvent(env: AppEnv, viewerId: string, id: string): Promise<OwnedEventRow> {
  const row = await env.DB.prepare(
    "SELECT x.*, s.owner_id FROM stream_events x JOIN streamers s ON s.id=x.streamer_id WHERE x.id=?",
  )
    .bind(id)
    .first<OwnedEventRow>();
  if (row?.owner_id !== viewerId) throw new HttpError(404, "Stream not found.");
  return row;
}

// Keeps only topics of this page.
async function validTopics(env: AppEnv, streamerId: string, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const { results } = await env.DB.prepare(
    "SELECT id FROM entries WHERE streamer_id=? AND kind='topic' AND id IN (SELECT value FROM json_each(?))",
  )
    .bind(streamerId, JSON.stringify([...new Set(ids)]))
    .all<{ id: string }>();
  return results.map((row: { id: string }): string => row.id);
}

interface Plan {
  starts: number[];
  seriesId: string | null;
  repeatDays: number;
  repeatUntil: number | null;
  // The series has no stream left after these before its end date.
  done?: boolean;
  // The series' wall-clock time, when known: a stream in the spring gap is stored an hour later than it.
  time?: { hour: number; minute: number };
}

// Whether a series with an end date has no stream left after `after`.
function seriesDone(rule: SeriesRule, after: number): boolean {
  if (rule.until === null) return false;
  const next = { ...rule, first: addDays(localDateOf(after, rule.zone), 1) };
  return expandSeries(next, Number.POSITIVE_INFINITY, 1).length === 0;
}

// Weekly series include the first date's weekday. Generate 12 weeks or until the end date; cron extends later.
export function planEvents(input: EventInput, now: number, seriesId: string | null = null): Plan {
  const first = parseDate(input.date);
  if (!first) throw new HttpError(400, "Pick a valid date.", "invalid_schedule_date");
  const [hour, minute] = input.time.split(":").map(Number);
  const start = zonedTime(first, hour, minute, input.tz);
  if (input.repeatDays === 0) return { starts: [start], seriesId: null, repeatDays: 0, repeatUntil: null };
  const days = input.repeatDays | (1 << weekdayOf(first));
  const until: LocalDate | null = input.repeatUntil ? parseDate(input.repeatUntil) : null;
  if (
    until &&
    until.year * 10_000 + until.month * 100 + until.day < first.year * 10_000 + first.month * 100 + first.day
  )
    throw new HttpError(400, "The end date is before the first stream.", "invalid_schedule_date");
  const repeatUntil = until ? zonedTime(addDays(until, 1), 0, 0, input.tz) - 1 : null;
  const rule: SeriesRule = { first, hour, minute, zone: input.tz, days, until };
  const starts = expandSeries(rule, Math.max(now + SERIES_HORIZON_MS, start + 1));
  if (starts.length === 0)
    throw new HttpError(400, "No stream falls on the chosen days before the end date.", "schedule_no_occurrences");
  const done = seriesDone(rule, starts.at(-1)!);
  return {
    starts,
    seriesId: seriesId ?? crypto.randomUUID(),
    repeatDays: days,
    repeatUntil,
    done,
    time: { hour, minute },
  };
}

interface Template {
  title: string;
  notes: string;
  durationMin: number;
  platform: StreamPlatform;
  url: string;
  tz: string;
  vodUrl?: string | null;
}

// Insert occurrences with the `stream_series` template/watermark. `replace` rewrites the remaining series;
// otherwise only advance the watermark.
function insertStatements(
  env: AppEnv,
  streamerId: string,
  template: Template,
  plan: Plan,
  topicIds: string[],
  now: number,
  through: "extend" | "replace" = "extend",
): { statements: D1PreparedStatement[]; ids: string[] } {
  const statements: D1PreparedStatement[] = [];
  const ids: string[] = [];
  for (const start of plan.starts) {
    const id = crypto.randomUUID();
    ids.push(id);
    statements.push(
      env.DB.prepare(`INSERT INTO stream_events
        (id,streamer_id,series_id,title,notes,starts_at,duration_min,platform,url,status,vod_url,repeat_days,repeat_until,tz,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,'scheduled',?,?,?,?,?,?)`).bind(
        id,
        streamerId,
        plan.seriesId,
        template.title,
        template.notes,
        start,
        template.durationMin,
        template.platform,
        template.url,
        template.vodUrl ?? null,
        plan.repeatDays,
        plan.repeatUntil,
        template.tz,
        now,
        now,
      ),
    );
    if (topicIds.length > 0)
      statements.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO stream_event_topics (event_id,entry_id) SELECT ?, value FROM json_each(?)
            WHERE value IN (SELECT id FROM entries)`,
        ).bind(id, JSON.stringify(topicIds)),
      );
  }
  // A finished series is marked as written through its end date, so the cron never picks it again.
  const mark = plan.done && plan.repeatUntil !== null ? plan.repeatUntil : Math.max(...plan.starts);
  if (plan.seriesId !== null && (plan.starts.length > 0 || plan.done))
    statements.push(
      env.DB.prepare(`INSERT INTO stream_series (id,streamer_id,written_through,hour,minute,title,notes,duration_min,
          platform,url,tz,repeat_days,repeat_until,topics) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET written_through=${
          through === "replace" ? "excluded.written_through" : "max(written_through, excluded.written_through)"
        }, hour=coalesce(excluded.hour, hour), minute=coalesce(excluded.minute, minute), title=excluded.title,
          notes=excluded.notes, duration_min=excluded.duration_min, platform=excluded.platform, url=excluded.url,
          tz=excluded.tz, repeat_days=excluded.repeat_days, repeat_until=excluded.repeat_until,
          topics=excluded.topics`).bind(
        plan.seriesId,
        streamerId,
        mark,
        plan.time?.hour ?? null,
        plan.time?.minute ?? null,
        template.title,
        template.notes,
        template.durationMin,
        template.platform,
        template.url,
        template.tz,
        plan.repeatDays,
        plan.repeatUntil,
        JSON.stringify(topicIds),
      ),
    );
  return { statements, ids };
}

// End retained occurrences and the template on the day before `row`, preventing cron from recreating
// deleted/replaced streams.
function endSeriesBefore(env: AppEnv, seriesId: string, row: { starts_at: number; tz: string }): D1PreparedStatement[] {
  const until = zonedTime(localDateOf(row.starts_at, row.tz), 0, 0, row.tz) - 1;
  return [
    env.DB.prepare(`UPDATE stream_events SET repeat_until=?
      WHERE series_id=? AND starts_at < ? AND (repeat_until IS NULL OR repeat_until > ?)`).bind(
      until,
      seriesId,
      row.starts_at,
      until,
    ),
    env.DB.prepare(
      "UPDATE stream_series SET repeat_until=? WHERE id=? AND (repeat_until IS NULL OR repeat_until > ?)",
    ).bind(until, seriesId, until),
  ];
}

const UPCOMING_COUNT = "SELECT count(*) AS n FROM stream_events WHERE streamer_id=? AND starts_at >= ?";

async function upcomingCount(env: AppEnv, streamerId: string, now: number): Promise<number> {
  const row = await env.DB.prepare(UPCOMING_COUNT).bind(streamerId, now).first<{ n: number }>();
  return row?.n ?? 0;
}

function fullSchedule(): HttpError {
  return new HttpError(409, `A schedule can hold up to ${MAX_UPCOMING_EVENTS} upcoming streams.`);
}

// Preflight only; the atomic `capacityGuard` enforces the cap.
async function assertRoom(env: AppEnv, streamerId: string, adding: number, now: number, freed = 0): Promise<void> {
  if ((await upcomingCount(env, streamerId, now)) - freed + adding > MAX_UPCOMING_EVENTS) throw fullSchedule();
}

// Path of the bad-path error `capacityGuard` raises; `isCapacityError` looks for it.
const OVER_CAPACITY = "schedule over capacity";

// Final guard rolls back the batch above `MAX_UPCOMING_EVENTS`, including concurrent preflight passes. Invalid
// JSON path raises the error because SQLite RAISE requires a trigger.
export function capacityGuard(env: AppEnv, streamerId: string, now: number): D1PreparedStatement {
  return env.DB.prepare(
    `SELECT CASE WHEN (${UPCOMING_COUNT}) > ? THEN json_extract('{}', '${OVER_CAPACITY}') ELSE 1 END`,
  ).bind(streamerId, now, MAX_UPCOMING_EVENTS);
}

// Whether a batch failed on the guard that raises the bad-path error `marker`.
function failedGuard(error: unknown, marker: string): boolean {
  if (!(error instanceof Error)) return false;
  const cause = error.cause instanceof Error ? error.cause.message : "";
  return `${error.message} ${cause}`.includes(`bad JSON path: '${marker}'`);
}

// Whether a batch failed on its `capacityGuard`.
export function isCapacityError(error: unknown): boolean {
  return failedGuard(error, OVER_CAPACITY);
}

// Runs a batch that ends with `capacityGuard`, reporting a full page like `assertRoom`.
async function guardedBatch(env: AppEnv, statements: D1PreparedStatement[]): Promise<void> {
  try {
    await env.DB.batch(statements);
  } catch (error: unknown) {
    if (isCapacityError(error)) throw fullSchedule();
    throw error;
  }
}

function templateOf(input: EventInput): Template {
  return {
    title: input.title,
    notes: input.notes,
    durationMin: input.durationMin,
    platform: input.platform,
    url: input.url,
    tz: input.tz,
  };
}

// `POST /api/events`: one stream, or a weekly series written 12 weeks ahead. Returns the first one.
export async function createEvents(env: AppEnv, viewerId: string, value: unknown): Promise<StreamEvent> {
  const input = parsed(eventInputSchema, value);
  if (input.publishTo.length > 0 && input.repeatDays > 0)
    throw new HttpError(400, "Only a single stream can be published.", "publish_series");
  const streamerId = await ownStreamerId(env, viewerId);
  await assertStreamerWritable(env, streamerId, viewerId);
  await consumeMutationQuota(env, viewerId, true);
  const now = Date.now();
  const plan = planEvents(input, now);
  await assertRoom(env, streamerId, plan.starts.length, now);
  const topics = await validTopics(env, streamerId, input.topicIds);
  const { statements, ids } = insertStatements(env, streamerId, templateOf(input), plan, topics, now);
  const game: D1PreparedStatement[] =
    input.repeatDays === 0 && ids.length === 1 ? gameStatements(env, ids[0], input.game) : [];
  await guardedBatch(env, [...statements, ...game, capacityGuard(env, streamerId, now)]);
  const created = await getEvent(env, ids[0], now);
  if (!created) throw new Error("The stream was not saved.");
  return created;
}

// One stream by id; with `streamerId`, only when it belongs to that page (a shared link names any id). Without
// `hidden`, not a stream that the owner took off the schedule.
export async function getEvent(
  env: AppEnv,
  id: string,
  now: number = Date.now(),
  streamerId: string | null = null,
  hidden: boolean = true,
): Promise<StreamEvent | null> {
  const row = await env.DB.prepare(
    "SELECT * FROM stream_events WHERE id=?1 AND (?2 IS NULL OR streamer_id=?2) AND (?3 OR hidden=0)",
  )
    .bind(id, streamerId, hidden ? 1 : 0)
    .first<EventRow>();
  if (!row) return null;
  return (await eventValues(env, [row], now))[0];
}

// `PATCH /api/events/:id`: edit (this stream, or this and the following ones of a series), cancel, replay
// link.
export async function patchEvent(env: AppEnv, viewerId: string, id: string, value: unknown): Promise<StreamEvent> {
  const patch: EventPatch = parsed(eventPatchSchema, value);
  const row = await ownedEvent(env, viewerId, id);
  await assertStreamerWritable(env, row.streamer_id, viewerId);
  await consumeMutationQuota(env, viewerId);
  const now = Date.now();
  const status = effectiveStatus(row.status, row.starts_at, row.duration_min, now);
  if (patch.action === "cancel") {
    if (status === "ended") throw new HttpError(409, "This stream has already ended.");
    // A cancellation is owner content, like an edit: it takes the entry from the import, so the cleanup of a source
    // that left cannot delete the stream and its `STATUS:CANCELLED` record.
    await env.DB.prepare(
      "UPDATE stream_events SET status='cancelled', imported=0, updated_at=?, sequence=sequence+1 WHERE id=?",
    )
      .bind(now, id)
      .run();
    return (await getEvent(env, id, now))!;
  }
  if (patch.action === "hide" || patch.action === "show") {
    // The mark is not an edit: the entry stays with the import, so a new read still updates it, and removes it
    // when its source leaves.
    await env.DB.prepare("UPDATE stream_events SET hidden=?, updated_at=?, sequence=sequence+1 WHERE id=?")
      .bind(patch.action === "hide" ? 1 : 0, now, id)
      .run();
    return (await getEvent(env, id, now))!;
  }
  if (patch.action === "replay") {
    if (status !== "ended") throw new HttpError(409, "Add a replay link after the stream ends.");
    // A replay link is owner content: like an edit, it takes the entry from the import, so it outlives its source.
    await env.DB.prepare("UPDATE stream_events SET vod_url=?, imported=0, updated_at=?, sequence=sequence+1 WHERE id=?")
      .bind(patch.vodUrl, now, id)
      .run();
    return (await getEvent(env, id, now))!;
  }
  return editEvent(env, id, row, patch, now);
}

async function editOneEvent(
  env: AppEnv,
  id: string,
  row: OwnedEventRow,
  patch: Extract<EventPatch, { action: "edit" }>,
  topics: string[],
  now: number,
): Promise<StreamEvent> {
  // Preserve series/repeat settings when editing one occurrence.
  const first = parseDate(patch.date)!;
  const [hour, minute] = patch.time.split(":").map(Number);
  const start = zonedTime(first, hour, minute, patch.tz);
  // Only moving a past stream into the future increases upcoming count: the preflight uses the read above.
  if (row.starts_at < now && start >= now) await assertRoom(env, row.streamer_id, 1, now);
  // The read can be stale: a parallel edit can move this stream into the past and a create fill the free place. So a
  // future target always ends with the guard, which counts in the batch.
  const upcoming = start >= now;
  await guardedBatch(env, [
    env.DB.prepare(`UPDATE stream_events SET title=?, notes=?, starts_at=?, duration_min=?, platform=?, url=?, tz=?,
      status=CASE WHEN status='cancelled' THEN 'cancelled' ELSE 'scheduled' END, is_exception=1, imported=0, updated_at=?,
      sequence=sequence+1 WHERE id=?`).bind(
      patch.title,
      patch.notes,
      start,
      patch.durationMin,
      patch.platform,
      patch.url,
      patch.tz,
      now,
      id,
    ),
    env.DB.prepare("DELETE FROM stream_event_topics WHERE event_id=?").bind(id),
    env.DB.prepare(
      "INSERT OR IGNORE INTO stream_event_topics (event_id,entry_id) SELECT ?, value FROM json_each(?)",
    ).bind(id, JSON.stringify(topics)),
    ...gameStatements(env, id, row.series_id === null ? patch.game : null),
    ...(upcoming ? [capacityGuard(env, row.streamer_id, now)] : []),
  ]);
  return (await getEvent(env, id, now))!;
}

async function editEvent(
  env: AppEnv,
  id: string,
  row: OwnedEventRow,
  patch: Extract<EventPatch, { action: "edit" }>,
  now: number,
): Promise<StreamEvent> {
  const topics = await validTopics(env, row.streamer_id, patch.topicIds);
  const regenerate = patch.repeatDays > 0 && (patch.scope === "following" || row.series_id === null);
  // A published stream stays a single stream: a series would replace it with new streams that no platform has.
  if (patch.publishTo.length > 0 && (patch.repeatDays > 0 || row.series_id !== null))
    throw new HttpError(409, "Only a single stream can be published.", "publish_series");
  if (patch.repeatDays > 0 && row.series_id === null && (await isPublished(env, id)))
    throw new HttpError(409, "A published stream cannot repeat. Delete it and add a series.", "publish_series");
  if (!regenerate && !(patch.scope === "following" && row.series_id !== null)) {
    return editOneEvent(env, id, row, patch, topics, now);
  }
  // Replace the remaining series (or one-off) with the new plan.
  const plan = planEvents(patch, now, patch.repeatDays > 0 ? (row.series_id ?? null) : null);
  const removal =
    row.series_id === null
      ? env.DB.prepare("DELETE FROM stream_events WHERE id=?").bind(id)
      : env.DB.prepare("DELETE FROM stream_events WHERE series_id=? AND starts_at >= ?").bind(
          row.series_id,
          row.starts_at,
        );
  const freed = await env.DB.prepare(
    row.series_id === null
      ? "SELECT count(*) AS n FROM stream_events WHERE id=? AND starts_at >= ?"
      : "SELECT count(*) AS n FROM stream_events WHERE series_id=? AND starts_at >= max(?, ?)",
  )
    .bind(...(row.series_id === null ? [id, now] : [row.series_id, row.starts_at, now]))
    .first<{ n: number }>();
  await assertRoom(env, row.streamer_id, plan.starts.length, now, freed?.n ?? 0);
  const { statements, ids } = insertStatements(env, row.streamer_id, templateOf(patch), plan, topics, now, "replace");
  const ending = row.series_id === null ? [] : endSeriesBefore(env, row.series_id, row);
  await guardedBatch(env, [removal, ...ending, ...statements, capacityGuard(env, row.streamer_id, now)]);
  return (await getEvent(env, ids[0], now))!;
}

// `DELETE /api/events/:id`: this stream, or this and the following ones of its series. The streams leave the
// platforms first; returns the platforms that kept one of them.
export async function deleteEvent(
  env: AppEnv,
  viewerId: string,
  id: string,
  value: unknown,
): Promise<PublishPlatform[]> {
  const { scope } = parsed(eventDeleteSchema, value ?? {});
  const row = await ownedEvent(env, viewerId, id);
  await assertStreamerWritable(env, row.streamer_id, viewerId);
  await consumeMutationQuota(env, viewerId);
  const left: PublishPlatform[] = await unpublishEvents(
    env,
    row.series_id === null ? [id] : await seriesFrom(env, id, row, scope),
  );
  if (scope === "following" && row.series_id) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM stream_events WHERE series_id=? AND starts_at >= ?").bind(
        row.series_id,
        row.starts_at,
      ),
      ...endSeriesBefore(env, row.series_id, row),
    ]);
  } else {
    await env.DB.prepare("DELETE FROM stream_events WHERE id=?").bind(id).run();
  }
  return left;
}

// The streams that a delete of `scope` removes from a series.
async function seriesFrom(env: AppEnv, id: string, row: OwnedEventRow, scope: "one" | "following"): Promise<string[]> {
  if (scope === "one") return [id];
  const { results } = await env.DB.prepare("SELECT id FROM stream_events WHERE series_id=? AND starts_at >= ?")
    .bind(row.series_id, row.starts_at)
    .all<{ id: string }>();
  return results.map((item: { id: string }): string => item.id);
}

// The game row of a single stream: replaced on each save, removed without a game.
function gameStatements(env: AppEnv, id: string, game: Game | null): D1PreparedStatement[] {
  const remove = env.DB.prepare("DELETE FROM stream_event_games WHERE event_id=?").bind(id);
  if (game === null) return [remove];
  return [
    remove,
    env.DB.prepare("INSERT INTO stream_event_games (event_id, game_id, game_name) VALUES (?,?,?)").bind(
      id,
      game.id,
      game.name,
    ),
  ];
}

// A series as the cron extends it: its template, its time of day and how far it is written.
interface SeriesTemplate {
  series_id: string;
  streamer_id: string;
  title: string;
  notes: string;
  duration_min: number;
  platform: StreamPlatform;
  url: string;
  tz: string;
  repeat_days: number;
  repeat_until: number | null;
  hour: number | null;
  minute: number | null;
  // The template stream of a series written before 0018; null for one with a stored template.
  starts_at: number | null;
  // JSON array of topic entry ids.
  topics: string;
  last: number;
}

// The `series` the cron reads (`SERIES_TEMPLATES`), with `only` naming the one series to read.
function seriesCte(only: string | null): string {
  const one = (column: string): string => (only === null ? "" : ` AND ${column}=${only}`);
  return `marks AS (
    SELECT series_id, max(starts_at) AS last FROM stream_events
    WHERE series_id IS NOT NULL AND is_exception=0${one("series_id")} GROUP BY series_id
  ), series AS (
    SELECT w.id AS series_id, w.streamer_id, w.title, w.notes, w.duration_min, w.platform, w.url, w.tz,
      w.repeat_days, w.repeat_until, w.hour, w.minute, NULL AS starts_at, w.topics,
      max(w.written_through, coalesce(m.last, 0)) AS last
    FROM stream_series w LEFT JOIN marks m ON m.series_id=w.id WHERE w.title IS NOT NULL${one("w.id")}
    UNION ALL
    SELECT x.series_id, x.streamer_id, x.title, x.notes, x.duration_min, x.platform, x.url, x.tz,
      x.repeat_days, x.repeat_until, w.hour, w.minute, x.starts_at,
      (SELECT json_group_array(t.entry_id) FROM stream_event_topics t JOIN entries e ON e.id=t.entry_id
        WHERE t.event_id=x.id) AS topics,
      max(m.last, coalesce(w.written_through, 0)) AS last
    FROM stream_events x JOIN marks m ON m.series_id=x.series_id LEFT JOIN stream_series w ON w.id=x.series_id
    WHERE w.title IS NULL${one("x.series_id")} AND x.starts_at=(SELECT max(y.starts_at) FROM stream_events y
      WHERE y.series_id=x.series_id AND y.is_exception=0 AND y.status<>'cancelled')
  )`;
}

// Path of the bad-path error `freshGuard` raises.
const STALE_SERIES = "series changed since read";

// Reject the whole top-up if the series no longer matches `template`. Concurrent edits, endings, or top-ups
// change the template/end/watermark and invalidate stale writes.
function freshGuard(env: AppEnv, template: SeriesTemplate): D1PreparedStatement {
  return env.DB.prepare(`WITH ${seriesCte("?1")}
    SELECT CASE WHEN EXISTS(SELECT 1 FROM series WHERE series_id=?1 AND streamer_id IS ?2 AND title IS ?3
      AND notes IS ?4 AND duration_min IS ?5 AND platform IS ?6 AND url IS ?7 AND tz IS ?8 AND repeat_days IS ?9
      AND repeat_until IS ?10 AND hour IS ?11 AND minute IS ?12 AND starts_at IS ?13 AND topics IS ?14
      AND last IS ?15) THEN 1 ELSE json_extract('{}', '${STALE_SERIES}') END`).bind(
    template.series_id,
    template.streamer_id,
    template.title,
    template.notes,
    template.duration_min,
    template.platform,
    template.url,
    template.tz,
    template.repeat_days,
    template.repeat_until,
    template.hour,
    template.minute,
    template.starts_at,
    template.topics,
    template.last,
  );
}

// Writes a series' streams up to `horizon`; marks it finished when none are left. Returns how many it added.
async function topUpOne(env: AppEnv, template: SeriesTemplate, horizon: number, now: number): Promise<number> {
  // A series written before its time was stored falls back to its template stream's local time.
  const local = template.hour === null ? zonedParts(template.starts_at!, template.tz) : null;
  const rule: SeriesRule = {
    first: addDays(localDateOf(template.last, template.tz), 1),
    hour: template.hour ?? local!.hour,
    minute: template.minute ?? local!.minute,
    zone: template.tz,
    days: template.repeat_days,
    until: template.repeat_until === null ? null : localDateOf(template.repeat_until, template.tz),
  };
  const due = expandSeries(rule, horizon).filter((start: number): boolean => start > template.last);
  // Future-starting series initially use one seat; top up only to capacity and resume from the last written
  // occurrence.
  const room = due.length === 0 ? 0 : MAX_UPCOMING_EVENTS - (await upcomingCount(env, template.streamer_id, now));
  const starts = due.slice(0, Math.max(0, room));
  const done = starts.length === due.length && seriesDone(rule, due.at(-1) ?? template.last);
  if (starts.length === 0 && !done) return 0;
  const { statements } = insertStatements(
    env,
    template.streamer_id,
    {
      title: template.title,
      notes: template.notes,
      durationMin: template.duration_min,
      platform: template.platform,
      url: template.url,
      tz: template.tz,
    },
    {
      starts,
      seriesId: template.series_id,
      repeatDays: template.repeat_days,
      repeatUntil: template.repeat_until,
      done,
      time: { hour: rule.hour, minute: rule.minute },
    },
    z.array(z.string()).parse(JSON.parse(template.topics)),
    now,
  );
  const capacity = starts.length > 0 ? [capacityGuard(env, template.streamer_id, now)] : [];
  try {
    await env.DB.batch([freshGuard(env, template), ...statements, ...capacity]);
  } catch (error: unknown) {
    // Concurrent series/capacity changes defer top-up to a later run using current state.
    if (failedGuard(error, STALE_SERIES) || isCapacityError(error)) return 0;
    throw error;
  }
  return starts.length;
}

// Pages of `maxSeries` the cron reads at most per run while looking for series that need streams.
const TOP_UP_PAGES = 20;
// Overlays of one run that are refreshed at once.
const OVERLAY_CONCURRENCY = 5;

// The pages of extendable series in ID order, `size` each, at most `pages` of them, while `more()` holds. A page is
// read only after the caller took the one before: it starts after that page's last series.
async function* seriesPages(
  read: (cursor: string) => Promise<SeriesTemplate[]>,
  size: number,
  more: () => boolean,
  pages: number = TOP_UP_PAGES,
  cursor = "",
): AsyncGenerator<SeriesTemplate[], void, undefined> {
  if (pages <= 0 || !more()) return;
  const results: SeriesTemplate[] = await read(cursor);
  yield results;
  if (results.length < size) return;
  yield* seriesPages(read, size, more, pages - 1, results.at(-1)!.series_id);
}

// Read extendable series in ID order. Stored templates survive individual edits/cancellations. Legacy series
// copy the latest unedited, uncancelled occurrence and store it on first top-up. Resume after the later stored
// watermark/latest unedited occurrence. Skip full pages so they cannot consume the scan budget.
const SERIES_TEMPLATES = `WITH ${seriesCte(null)}
  SELECT * FROM series WHERE last < ? AND (repeat_until IS NULL OR repeat_until > last) AND series_id > ?
    AND (SELECT count(*) FROM stream_events u WHERE u.streamer_id=series.streamer_id AND u.starts_at >= ?) < ?
  ORDER BY series_id LIMIT ?`;

// Hourly: extend unfinished series 12 weeks ahead and delete expired history. Count only series with work
// toward `maxSeries`; mark finished series to exclude future scans. Return added occurrences.
export async function topUpSeries(env: AppEnv, now: number, maxSeries = 50): Promise<number> {
  const horizon = now + SERIES_HORIZON_MS;
  let added = 0;
  let written = 0;
  const pages = new Set<string>();
  const read = async (cursor: string): Promise<SeriesTemplate[]> =>
    (
      await env.DB.prepare(SERIES_TEMPLATES)
        .bind(horizon - 86_400_000, cursor, now, MAX_UPCOMING_EVENTS, maxSeries)
        .all<SeriesTemplate>()
    ).results;
  const topUp = async (template: SeriesTemplate) => ({
    template,
    count: await topUpOne(env, template, horizon, now),
  });
  const more = (): boolean => written < maxSeries;
  for await (const results of seriesPages(read, maxSeries, more)) {
    // One series after the other: series of the same page share its capacity of upcoming streams, so each top-up
    // counts what the one before wrote.
    for await (const { template, count } of inTurn(results, topUp)) {
      added += count;
      if (count > 0) {
        written += 1;
        pages.add(template.streamer_id);
      }
    }
  }
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM stream_events WHERE id IN (SELECT id FROM stream_events WHERE starts_at < ? LIMIT 5000)",
    ).bind(now - EVENT_RETENTION_MS),
    // Retain empty series while their template can produce future streams; remove only after the effective end
    // date.
    env.DB.prepare(`DELETE FROM stream_series
      WHERE NOT EXISTS(SELECT 1 FROM stream_events e WHERE e.series_id=stream_series.id)
        AND (title IS NULL OR repeat_until < ? OR repeat_until < written_through)`).bind(now),
  ]);
  // Refresh Up next overlays after cron writes, as for owner writes. Each page is its own row: a few at a time.
  await mapLimit([...pages], OVERLAY_CONCURRENCY, (page: string) => refreshPageOverlay(env, page, ["next"]));
  return added;
}

// The feed keeps fewer past streams than the page.
export const FEED_PAST_LIMIT = 100;

// Calendar feed includes 30 days back and 12 weeks ahead: all upcoming streams, latest past streams, and
// `STATUS:CANCELLED` records. It leaves out the streams that the owner took off the schedule.
export async function scheduleCalendar(
  env: AppEnv,
  streamer: { id: string; name: string; handle: string },
  origin: string,
  now: number = Date.now(),
): Promise<string> {
  const results = await eventRows(
    env,
    streamer.id,
    { from: now - 30 * 86_400_000, to: now + SERIES_HORIZON_MS + 7 * 86_400_000, now },
    { upcoming: UPCOMING_LIMIT, past: FEED_PAST_LIMIT, hidden: false },
  );
  const published: Map<string, string> = await publishedUrls(env, results);
  const events: IcsEvent[] = results.map(
    (row: EventRow): IcsEvent => ({
      id: row.id,
      title: row.title,
      notes: row.notes,
      startsAt: row.starts_at,
      durationMin: row.duration_min,
      url: published.get(row.id) ?? row.url,
      cancelled: row.status === "cancelled",
      updatedAt: row.updated_at,
      sequence: row.sequence,
    }),
  );
  return buildCalendar(streamer.name, events, { pageUrl: `${origin}/@${streamer.handle}`, now });
}
