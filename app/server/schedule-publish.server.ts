import { z } from "zod";
import type { AppEnv } from "../env";
import type { ActivityPlatform } from "../lib/activity";
import {
  DEFAULT_PUBLISH_SETTINGS,
  PUBLISH_NAMES,
  PUBLISH_PLATFORMS,
  SCHEDULE_SCOPES,
  publishGranted,
  publishSettingsSchema,
  publishTargetsSchema,
  type GameChoice,
  type Publication,
  type PublicationState,
  type PublishFailure,
  type PublishPlatform,
  type PublishSettings,
  type PublishState,
  type PublishView,
} from "../lib/schedule-publish";
import { assertStreamerWritable } from "./access.server";
import { configuredPlatform } from "./channel-providers.server";
import { activityAvailable } from "./channel-tokens.server";
import { getOwnStreamer } from "./data.server";
import { HttpError } from "./http.server";
import { mapLimit } from "./concurrency";
import { callIngest } from "./ingest-call.server";
import { consumeMutationQuota, consumeQuota } from "./quota.server";
import {
  NOTHING_APPLIED,
  studioUrl,
  twitchCategories,
  type PlatformStream,
  type PublishedStream,
  type YoutubeGameApplied,
} from "./schedule-publish-calls.server";
import { publishAnswerSchema, type PublishAnswer, type PublishRequest } from "./schedule-publish-host";

/**
 * Publishing of scheduled streams (docs/schedule-publishing.md). A stream that the owner publishes keeps one row in
 * `stream_event_publications` for each platform, with its state there. Each save of the stream sends the stream to
 * each platform that has it; a failure stays on the row until a retry or the next save. A published stream is also
 * a source in `stream_event_sources`, so the import (schedule-import.server.ts) finds it and adds no second entry.
 */

// Settings -----------------------------------------------------------------------------------------------------

export async function readPublishSettings(db: D1Database, streamerId: string): Promise<PublishSettings> {
  const row = await db
    .prepare("SELECT twitch, youtube, youtube_game_text FROM schedule_publish_settings WHERE streamer_id=?")
    .bind(streamerId)
    .first<{ twitch: number; youtube: number; youtube_game_text: number }>();
  if (!row) return DEFAULT_PUBLISH_SETTINGS;
  return { twitch: row.twitch === 1, youtube: row.youtube === 1, youtubeGameText: row.youtube_game_text === 1 };
}

/** The scopes that a connect asks for so the platform can publish: none while publishing is off there. */
export function scheduleScopes(settings: PublishSettings, platform: ActivityPlatform): readonly string[] {
  return platform !== "kick" && platform !== "instagram" && settings[platform] ? SCHEDULE_SCOPES[platform] : [];
}

interface ConnectionRow {
  platform: ActivityPlatform;
  status: string;
  scopes: string;
}

async function connectionRows(env: AppEnv, streamerId: string): Promise<ConnectionRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT platform, status, scopes FROM channel_connections WHERE streamer_id=? AND platform IN ('twitch','youtube')",
  )
    .bind(streamerId)
    .all<ConnectionRow>();
  return results;
}

function stateOf(settings: PublishSettings, platform: PublishPlatform, rows: ConnectionRow[]): PublishState {
  if (!settings[platform]) return "off";
  const row: ConnectionRow | undefined = rows.find((item: ConnectionRow): boolean => item.platform === platform);
  if (!row || row.status === "needs_reauth" || !publishGranted(platform, row.scopes.split(" "))) return "reconnect";
  return "ready";
}

export async function publishView(env: AppEnv, streamerId: string): Promise<PublishView> {
  const [settings, rows] = await Promise.all([
    readPublishSettings(env.DB, streamerId),
    connectionRows(env, streamerId),
  ]);
  return {
    settings,
    states: { twitch: stateOf(settings, "twitch", rows), youtube: stateOf(settings, "youtube", rows) },
  };
}

async function ownPage(env: AppEnv, viewerId: string): Promise<string> {
  const streamer = await getOwnStreamer(env, viewerId);
  if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
  return streamer.id;
}

/** `GET /api/schedule/publishing`. */
export async function ownPublishView(env: AppEnv, viewerId: string): Promise<PublishView> {
  return publishView(env, await ownPage(env, viewerId));
}

/** `PATCH /api/schedule/publishing`: the fields that change. A platform that turns on needs a reconnect. */
export async function patchPublishSettings(env: AppEnv, viewerId: string, value: unknown): Promise<PublishView> {
  const patch = publishSettingsSchema.safeParse(value);
  if (!patch.success) throw new HttpError(400, patch.error.issues[0]?.message ?? "Invalid settings.");
  const streamerId: string = await ownPage(env, viewerId);
  await assertStreamerWritable(env, streamerId, viewerId);
  await consumeMutationQuota(env, viewerId);
  const next: PublishSettings = { ...(await readPublishSettings(env.DB, streamerId)), ...patch.data };
  await env.DB.prepare(`INSERT INTO schedule_publish_settings (streamer_id, twitch, youtube, youtube_game_text, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(streamer_id) DO UPDATE SET twitch=excluded.twitch,
      youtube=excluded.youtube, youtube_game_text=excluded.youtube_game_text, updated_at=excluded.updated_at`)
    .bind(streamerId, next.twitch ? 1 : 0, next.youtube ? 1 : 0, next.youtubeGameText ? 1 : 0, Date.now())
    .run();
  return publishView(env, streamerId);
}

// Games --------------------------------------------------------------------------------------------------------

/** The game list of the test deployment, which calls no platform. */
export const TEST_GAMES: readonly GameChoice[] = [
  { id: "1000001", name: "Test Racing", cover: null },
  { id: "1000002", name: "Test Quest", cover: null },
  { id: "1000003", name: "Just Testing", cover: null },
];

export const gameQuerySchema = z.object({ q: z.string().trim().min(1).max(100) }).strict();

/** `GET /api/schedule/games?q=`: the Twitch categories that match, for the owner's form. */
export async function searchGames(env: AppEnv, viewerId: string, query: string): Promise<GameChoice[]> {
  await ownPage(env, viewerId);
  await consumeQuota(env, `games:${viewerId}`, 30);
  if (env.APP_ENV === "test") {
    const wanted: string = query.toLowerCase();
    return TEST_GAMES.filter((game: GameChoice): boolean => game.name.toLowerCase().includes(wanted));
  }
  if (!configuredPlatform(env, "twitch")) throw new HttpError(503, "The game list is not available now.");
  try {
    return await twitchCategories(env, query);
  } catch (error: unknown) {
    console.warn("game_search_failed", { cause: error instanceof Error ? error.name : "unknown" });
    throw new HttpError(502, "Twitch did not answer. Try again.");
  }
}

// Publishing ---------------------------------------------------------------------------------------------------

/** Refuses a save that asks for a platform where publishing is off. */
export async function assertPublishTargets(
  env: AppEnv,
  viewerId: string,
  targets: readonly PublishPlatform[],
  eventId: string | null = null,
): Promise<void> {
  if (targets.length === 0) return;
  const settings: PublishSettings = await readPublishSettings(env.DB, await ownPage(env, viewerId));
  const off: PublishPlatform | undefined = targets.find((platform: PublishPlatform): boolean => !settings[platform]);
  if (off) throw new HttpError(409, "Turn on publishing for this platform in Channels first.", "publish_off");
  if (eventId === null) return;
  // The import found the stream on the platform: a create there would add a second copy. Its id can name a
  // recurring Twitch segment, so the app does not take that stream over either.
  const imported = await env.DB.prepare(`SELECT s.platform FROM stream_event_sources s WHERE s.event_id=?
      AND s.platform IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM stream_event_publications p
        WHERE p.event_id=s.event_id AND p.platform=s.platform) LIMIT 1`)
    .bind(eventId, JSON.stringify(targets))
    .first<{ platform: PublishPlatform }>();
  if (imported)
    throw new HttpError(
      409,
      `This stream is on ${PUBLISH_NAMES[imported.platform]} already. Edit it there.`,
      "publish_imported",
    );
}

interface EventRow {
  id: string;
  streamer_id: string;
  title: string;
  notes: string;
  starts_at: number;
  duration_min: number;
  tz: string;
  status: string;
  game_id: string | null;
  game_name: string | null;
}

interface PublicationRow {
  event_id: string;
  streamer_id: string;
  platform: PublishPlatform;
  external_id: string | null;
  url: string | null;
  state: PublicationState;
  failure: PublishFailure | null;
  game_tag: string | null;
  category_before: string | null;
  updated_at: number;
}

function publicationValue(row: PublicationRow): Publication {
  return {
    eventId: row.event_id,
    platform: row.platform,
    state: row.state,
    failure: row.failure,
    url: row.url,
    studioUrl: studioUrl(row.platform, row.external_id),
    updatedAt: row.updated_at,
  };
}

async function publicationRows(env: AppEnv, eventIds: readonly string[]): Promise<PublicationRow[]> {
  if (eventIds.length === 0) return [];
  const { results } = await env.DB.prepare(`SELECT event_id, streamer_id, platform, external_id, url, state, failure,
      game_tag, category_before, updated_at FROM stream_event_publications WHERE event_id IN (SELECT value FROM json_each(?)) ORDER BY event_id, platform`)
    .bind(JSON.stringify(eventIds))
    .all<PublicationRow>();
  return results;
}

/** `GET /api/schedule/publications`: the state of each stream of the page that starts after yesterday. */
export async function listPublications(env: AppEnv, viewerId: string, now: number): Promise<Publication[]> {
  const streamerId: string = await ownPage(env, viewerId);
  const { results } =
    await env.DB.prepare(`SELECT p.event_id, p.streamer_id, p.platform, p.external_id, p.url, p.state, p.failure,
        p.game_tag, p.category_before, p.updated_at FROM stream_event_publications p JOIN stream_events e ON e.id=p.event_id
      WHERE p.streamer_id=? AND e.starts_at >= ? ORDER BY e.starts_at, p.platform LIMIT 1000`)
      .bind(streamerId, now - 86_400_000)
      .all<PublicationRow>();
  return results.map(publicationValue);
}

/** The test deployment calls no platform: each call succeeds with a made-up stream. */
function testAnswer(request: PublishRequest): PublishAnswer {
  if (request.action !== "create") return { result: "done", stream: null };
  const id: string = `test-${crypto.randomUUID()}`;
  const url: string =
    request.platform === "twitch" ? "https://www.twitch.tv/test_channel" : `https://www.youtube.com/watch?v=${id}`;
  return { result: "done", stream: { externalId: id, url } };
}

async function send(env: AppEnv, streamerId: string, request: PublishRequest): Promise<PublishAnswer> {
  if (env.APP_ENV === "test") return testAnswer(request);
  if (!activityAvailable(env)) return { result: "unavailable" };
  try {
    const response: Response = await callIngest(env, streamerId, "publish", {
      init: { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) },
    });
    const answer = publishAnswerSchema.safeParse(response.ok ? await response.json().catch((): null => null) : null);
    if (answer.success) return answer.data;
    console.error("schedule_publish_ingest_failed", { status: response.status });
  } catch (error: unknown) {
    console.error("schedule_publish_ingest_failed", { cause: error instanceof Error ? error.name : "unknown" });
  }
  return { result: "failed" };
}

function publishedStream(event: EventRow): PublishedStream {
  return {
    title: event.title,
    notes: event.notes,
    startsAt: event.starts_at,
    durationMin: event.duration_min,
    tz: event.tz,
    game: event.game_id && event.game_name ? { id: event.game_id, name: event.game_name } : null,
  };
}

/** One sync of one platform: the request to send, or null when the platform already has the stream as it is. */
function requestFor(
  event: EventRow,
  row: PublicationRow | undefined,
  platform: PublishPlatform,
  gameText: boolean,
  now: number,
): PublishRequest | null {
  const externalId: string | null = row?.external_id ?? null;
  if (event.status === "cancelled") {
    if (externalId === null || row?.state === "cancelled") return null;
    return { action: platform === "twitch" ? "cancel" : "delete", platform, externalId };
  }
  // A stream that started stays on the platforms as it is.
  if (event.starts_at < now) return null;
  const stream: PublishedStream = publishedStream(event);
  if (externalId === null) return { action: "create", platform, stream, gameText };
  const applied: YoutubeGameApplied = { tag: row?.game_tag ?? null, categoryBefore: row?.category_before ?? null };
  return { action: "update", platform, externalId, stream, gameText, applied };
}

function sourceLink(env: AppEnv, event: EventRow, platform: PublishPlatform, made: PlatformStream, now: number) {
  return env.DB.prepare(`INSERT INTO stream_event_sources (streamer_id,platform,external_id,event_id,url,category,
      image_url,read_at,unlisted) VALUES (?,?,?,?,?,?,NULL,?,0)
    ON CONFLICT(streamer_id,platform,external_id) DO UPDATE SET event_id=excluded.event_id, url=excluded.url`).bind(
    event.streamer_id,
    platform,
    made.externalId,
    event.id,
    made.url,
    platform === "twitch" ? event.game_name : null,
    now,
  );
}

function sourceUnlink(env: AppEnv, streamerId: string, platform: PublishPlatform, externalId: string) {
  return env.DB.prepare("DELETE FROM stream_event_sources WHERE streamer_id=? AND platform=? AND external_id=?").bind(
    streamerId,
    platform,
    externalId,
  );
}

interface PublicationWrite {
  externalId: string | null;
  url: string | null;
  state: PublicationState;
  failure: PublishFailure | null;
  applied?: YoutubeGameApplied;
}

function writePublication(env: AppEnv, event: EventRow, platform: PublishPlatform, row: PublicationWrite, now: number) {
  const applied: YoutubeGameApplied = row.applied ?? NOTHING_APPLIED;
  return env.DB.prepare(`INSERT INTO stream_event_publications
      (event_id, streamer_id, platform, external_id, url, state, failure, game_tag, category_before, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(event_id, platform) DO UPDATE SET external_id=excluded.external_id, url=excluded.url,
      state=excluded.state, failure=excluded.failure, game_tag=excluded.game_tag,
      category_before=excluded.category_before, syncing_at=NULL, updated_at=excluded.updated_at`).bind(
    event.id,
    event.streamer_id,
    platform,
    row.externalId,
    row.url,
    row.state,
    row.failure,
    applied.tag,
    applied.categoryBefore,
    now,
  );
}

/** An update went through. Twitch has no applied game, so its columns stay as they are. */
function markPublished(
  env: AppEnv,
  event: EventRow,
  platform: PublishPlatform,
  applied: YoutubeGameApplied | undefined,
  now: number,
) {
  if (!applied)
    return env.DB.prepare(`UPDATE stream_event_publications SET state='published', failure=NULL, syncing_at=NULL,
      updated_at=? WHERE event_id=? AND platform=?`).bind(now, event.id, platform);
  return env.DB.prepare(`UPDATE stream_event_publications SET state='published', failure=NULL, game_tag=?,
      category_before=?, syncing_at=NULL, updated_at=? WHERE event_id=? AND platform=?`).bind(
    applied.tag,
    applied.categoryBefore,
    now,
    event.id,
    platform,
  );
}

/** The statements that store the answer of one platform. */
function storeAnswer(
  env: AppEnv,
  event: EventRow,
  request: PublishRequest,
  answer: PublishAnswer,
  now: number,
): D1PreparedStatement[] {
  const { platform } = request;
  const before: string | null = "externalId" in request ? request.externalId : null;
  const ended: boolean = request.action === "cancel" || request.action === "delete";
  // A create whose game failed keeps the stream with the failure: the retry updates it.
  if (request.action === "create" && answer.stream) {
    const done: boolean = answer.result === "done";
    const failure: PublishFailure | null = answer.result === "done" ? null : answer.result;
    const applied: YoutubeGameApplied | undefined = answer.result === "done" ? answer.applied : undefined;
    const { externalId, url } = answer.stream;
    const state: PublicationState = done ? "published" : "failed";
    return [
      writePublication(env, event, platform, { externalId, url, state, failure, applied }, now),
      sourceLink(env, event, platform, answer.stream, now),
    ];
  }
  if (ended && (answer.result === "done" || answer.result === "gone"))
    return [
      writePublication(env, event, platform, { externalId: before, url: null, state: "cancelled", failure: null }, now),
      sourceUnlink(env, event.streamer_id, platform, before!),
    ];
  if (answer.result === "done") return [markPublished(env, event, platform, answer.applied, now)];
  // The platform no longer has the stream: the next save or a retry creates it again.
  if (answer.result === "gone" && before !== null)
    return [
      writePublication(env, event, platform, { externalId: null, url: null, state: "failed", failure: "gone" }, now),
      sourceUnlink(env, event.streamer_id, platform, before),
    ];
  return [
    env.DB.prepare(`INSERT INTO stream_event_publications
        (event_id, streamer_id, platform, external_id, url, state, failure, updated_at) VALUES (?,?,?,NULL,NULL,'failed',?,?)
      ON CONFLICT(event_id, platform) DO UPDATE SET state='failed', failure=excluded.failure, syncing_at=NULL,
        updated_at=excluded.updated_at`).bind(event.id, event.streamer_id, platform, answer.result, now),
  ];
}

function eventRow(env: AppEnv, eventId: string): Promise<EventRow | null> {
  return env.DB.prepare(`SELECT e.id, e.streamer_id, e.title, e.notes, e.starts_at, e.duration_min, e.tz, e.status,
      g.game_id, g.game_name FROM stream_events e LEFT JOIN stream_event_games g ON g.event_id=e.id WHERE e.id=?`)
    .bind(eventId)
    .first<EventRow>();
}

/** A sync that has not stored its answer by then has failed: a new sync may start. */
const SYNC_STALE_MS = 120_000;
/** Each round sends the edits that came in while the one before it waited for the platform. */
const SYNC_ROUNDS = 3;

/**
 * Claims the sync of one platform, so that overlapping syncs (two tabs, a retry during a save) create one stream
 * and each update starts from the stored state. A new row starts as failed: a create that never stores its answer
 * leaves a retry. Claims nothing when the stream is gone.
 */
async function claimSync(env: AppEnv, eventId: string, platform: PublishPlatform, now: number): Promise<boolean> {
  const result = await env.DB.prepare(`INSERT INTO stream_event_publications
      (event_id, streamer_id, platform, external_id, url, state, failure, syncing_at, updated_at)
      SELECT id, streamer_id, ?2, NULL, NULL, 'failed', 'failed', ?3, ?3 FROM stream_events WHERE id=?1
    ON CONFLICT(event_id, platform) DO UPDATE SET syncing_at=excluded.syncing_at
      WHERE syncing_at IS NULL OR syncing_at < ?4`)
    .bind(eventId, platform, now, now - SYNC_STALE_MS)
    .run();
  return result.meta.changes === 1;
}

/** Ends a claim that had nothing to send. A stream that never reached the platform and was cancelled since is done. */
function releaseSync(env: AppEnv, event: EventRow, row: PublicationRow | undefined, platform: PublishPlatform) {
  const cancelled: boolean = event.status === "cancelled" && row?.external_id === null;
  return env.DB.prepare(`UPDATE stream_event_publications SET syncing_at=NULL,
      state=CASE WHEN ?1 THEN 'cancelled' ELSE state END, failure=CASE WHEN ?1 THEN NULL ELSE failure END
    WHERE event_id=?2 AND platform=?3`).bind(cancelled ? 1 : 0, event.id, platform);
}

/** The stream was deleted while the create waited: its rows are gone, so the new copy goes too. */
async function dropOrphan(env: AppEnv, event: EventRow, platform: PublishPlatform, made: PlatformStream) {
  const ended: PublishAnswer = await send(env, event.streamer_id, {
    action: "delete",
    platform,
    externalId: made.externalId,
  });
  if (ended.result !== "done" && ended.result !== "gone")
    console.error("schedule_publish_orphan", { platform, failure: ended.result });
}

/** What a sync sends: a change to it after the send needs another round. */
function syncKey(event: EventRow): string {
  return JSON.stringify([event.status, publishedStream(event)]);
}

/**
 * Syncs one platform. A sync that finds the platform claimed stops: the holder reads the stream again after it
 * stores its answer, and sends the edits that came in meanwhile (docs/schedule-publishing.md).
 */
async function syncOne(env: AppEnv, eventId: string, platform: PublishPlatform, view: PublishView, now: number) {
  for (let round = 0; round < SYNC_ROUNDS; round++) {
    if (!(await claimSync(env, eventId, platform, now))) return;
    const event: EventRow | null = await eventRow(env, eventId);
    if (!event) return;
    const row: PublicationRow | undefined = (await publicationRows(env, [eventId])).find(
      (item: PublicationRow): boolean => item.platform === platform,
    );
    const request: PublishRequest | null = requestFor(event, row, platform, view.settings.youtubeGameText, now);
    if (request === null) {
      await releaseSync(env, event, row, platform).run();
      return;
    }
    const answer: PublishAnswer =
      view.states[platform] === "ready" ? await send(env, event.streamer_id, request) : { result: "reconnect" };
    if (request.action === "create" && answer.stream && !(await eventRow(env, eventId))) {
      await dropOrphan(env, event, platform, answer.stream);
      return;
    }
    // The answer ends the claim before the read below: an edit that this round missed finds the platform free,
    // or this read finds the edit.
    await env.DB.batch(storeAnswer(env, event, request, answer, now));
    const latest: EventRow | null = await eventRow(env, eventId);
    if (!latest || syncKey(latest) === syncKey(event)) return;
  }
  console.error("schedule_publish_busy", { platform });
}

/**
 * Sends the stream to each platform that has it, and to `add`. A platform without publishing on or without the
 * scope gets a `reconnect` failure without a call. Returns the states after the sync. The caller checked the owner.
 */
export async function syncEvent(
  env: AppEnv,
  eventId: string,
  add: readonly PublishPlatform[] = [],
  now: number = Date.now(),
): Promise<Publication[]> {
  const event: EventRow | null = await eventRow(env, eventId);
  if (!event) return [];
  const rows: PublicationRow[] = await publicationRows(env, [eventId]);
  const targets: PublishPlatform[] = PUBLISH_PLATFORMS.filter(
    (platform: PublishPlatform): boolean =>
      add.includes(platform) || rows.some((row: PublicationRow): boolean => row.platform === platform),
  );
  if (targets.length === 0) return [];
  const view: PublishView = await publishView(env, event.streamer_id);
  // Each platform has its own publication row, claim and stream: the platforms sync side by side.
  await Promise.all(targets.map((platform: PublishPlatform) => syncOne(env, eventId, platform, view, now)));
  return (await publicationRows(env, [eventId])).map(publicationValue);
}

/** `POST /api/events/:id/publish {platforms}`: a retry, or a stream published after its save. */
export async function publishEvent(
  env: AppEnv,
  viewerId: string,
  eventId: string,
  value: unknown,
): Promise<Publication[]> {
  const parsed = z.object({ platforms: publishTargetsSchema }).strict().safeParse(value);
  if (!parsed.success) throw new HttpError(400, "Pick the platforms.");
  const streamerId: string = await ownPage(env, viewerId);
  await assertStreamerWritable(env, streamerId, viewerId);
  await consumeMutationQuota(env, viewerId);
  const event = await env.DB.prepare("SELECT repeat_days FROM stream_events WHERE id=? AND streamer_id=?")
    .bind(eventId, streamerId)
    .first<{ repeat_days: number }>();
  if (!event) throw new HttpError(404, "Stream not found.");
  if (event.repeat_days > 0 && parsed.data.platforms.length > 0)
    throw new HttpError(409, "Only a single stream can be published.", "publish_series");
  await assertPublishTargets(env, viewerId, parsed.data.platforms, eventId);
  return syncEvent(env, eventId, parsed.data.platforms);
}

/**
 * Before a delete: removes the streams from the platforms. Returns the platforms that still have one of them, so
 * the owner can remove it there by hand. The rows go with the streams.
 */
export async function unpublishEvents(env: AppEnv, eventIds: readonly string[]): Promise<PublishPlatform[]> {
  // A cancelled YouTube broadcast is deleted already; a cancelled Twitch segment stays until this delete.
  type Published = PublicationRow & { external_id: string };
  const published: Published[] = (await publicationRows(env, eventIds)).filter(
    (row: PublicationRow): row is Published =>
      row.external_id !== null && !(row.state === "cancelled" && row.platform === "youtube"),
  );
  // Each stream is removed on its own: a few at a time, as a series can have many.
  const kept: (PublishPlatform | null)[] = await mapLimit(
    published,
    UNPUBLISH_CONCURRENCY,
    async (row: Published): Promise<PublishPlatform | null> => {
      const externalId: string = row.external_id;
      const request: PublishRequest = { action: "delete", platform: row.platform, externalId };
      const answer: PublishAnswer = await send(env, row.streamer_id, request);
      if (answer.result !== "done" && answer.result !== "gone") return row.platform;
      await sourceUnlink(env, row.streamer_id, row.platform, externalId).run();
      return null;
    },
  );
  const left = new Set<PublishPlatform>();
  for (const platform of kept) if (platform !== null) left.add(platform);
  return [...left];
}

/** The streams of one delete that are removed from their platforms at once. */
const UNPUBLISH_CONCURRENCY = 5;

/** Whether a stream has a copy on a platform, so it must stay a single stream. */
export async function isPublished(env: AppEnv, eventId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 AS found FROM stream_event_publications WHERE event_id=? AND external_id IS NOT NULL LIMIT 1",
  )
    .bind(eventId)
    .first<{ found: number }>();
  return row !== null;
}
