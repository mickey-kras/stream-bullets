import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { CHANNEL_PLATFORMS, PUBLICATION_STATES, PUBLISH_FAILURES, PUBLISH_PLATFORMS, sqlList } from "./enums";
import { streamers, streamEvents } from "./schema";

/**
 * A scheduled stream that the import read from a connected channel (app/server/schedule-import.server.ts). One
 * stream can have one source for each platform. A source without a stream is one the owner deleted: a new read
 * does not add it again. A source that is not read again for 30 days is deleted. `category` is the Twitch category
 * and `image_url` the Twitch category cover or the YouTube thumbnail; the image route serves them.
 */
export const streamEventSources = sqliteTable(
  "stream_event_sources",
  {
    streamerId: text("streamer_id")
      .notNull()
      .references(() => streamers.id, { onDelete: "cascade" }),
    platform: text("platform", { enum: CHANNEL_PLATFORMS }).notNull(),
    externalId: text("external_id").notNull(),
    eventId: text("event_id").references(() => streamEvents.id, { onDelete: "set null" }),
    url: text("url").notNull(),
    category: text("category"),
    imageUrl: text("image_url"),
    readAt: integer("read_at").notNull(),
    // An unlisted YouTube broadcast. Its title stays out of AI translation (app/server/page-translation.server.ts).
    unlisted: integer("unlisted", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.streamerId, table.platform, table.externalId] }),
    index("stream_event_sources_event_idx").on(table.eventId),
    index("stream_event_sources_read_idx").on(table.readAt),
    check("stream_event_sources_platform_check", sql`${table.platform} IN (${sql.raw(sqlList(CHANNEL_PLATFORMS))})`),
    check("stream_event_sources_external_check", sql`length(${table.externalId}) BETWEEN 1 AND 256`),
    check("stream_event_sources_url_check", sql`${table.url} LIKE 'https://_%' AND length(${table.url}) <= 500`),
  ],
);

/** The platforms that the owner publishes scheduled streams to (docs/schedule-publishing.md). Off without a row. */
export const schedulePublishSettings = sqliteTable("schedule_publish_settings", {
  streamerId: text("streamer_id")
    .primaryKey()
    .references(() => streamers.id, { onDelete: "cascade" }),
  twitch: integer("twitch", { mode: "boolean" }).notNull().default(false),
  youtube: integer("youtube", { mode: "boolean" }).notNull().default(false),
  // The game name goes into the YouTube description and tags, so YouTube can find the game.
  youtubeGameText: integer("youtube_game_text", { mode: "boolean" }).notNull().default(true),
  updatedAt: integer("updated_at").notNull(),
});

/** The game of a scheduled stream: a Twitch category, which the stream takes on each platform that has one. */
export const streamEventGames = sqliteTable(
  "stream_event_games",
  {
    eventId: text("event_id")
      .primaryKey()
      .references(() => streamEvents.id, { onDelete: "cascade" }),
    gameId: text("game_id").notNull(),
    gameName: text("game_name").notNull(),
  },
  (table) => [
    check("stream_event_games_id_check", sql`length(${table.gameId}) BETWEEN 1 AND 32`),
    check("stream_event_games_name_check", sql`length(${table.gameName}) BETWEEN 1 AND 100`),
  ],
);

/**
 * A scheduled stream that StreamBullets published to a platform, and its state there. `external_id` is the Twitch
 * segment or the YouTube broadcast; null before the first create succeeded. The import links the same id in
 * `stream_event_sources`, so a read finds the stream and adds no second entry.
 */
export const streamEventPublications = sqliteTable(
  "stream_event_publications",
  {
    eventId: text("event_id")
      .notNull()
      .references(() => streamEvents.id, { onDelete: "cascade" }),
    streamerId: text("streamer_id")
      .notNull()
      .references(() => streamers.id, { onDelete: "cascade" }),
    platform: text("platform", { enum: PUBLISH_PLATFORMS }).notNull(),
    externalId: text("external_id"),
    url: text("url"),
    state: text("state", { enum: PUBLICATION_STATES }).notNull(),
    failure: text("failure", { enum: PUBLISH_FAILURES }),
    /** YouTube: the game tag that the app added to the video, to remove it when the game changes. */
    gameTag: text("game_tag"),
    /** YouTube: the video category before the app set Gaming, to restore it when the game goes. */
    categoryBefore: text("category_before"),
    /** When a sync of this platform started: a second sync leaves it the latest values until it stores its answer. */
    syncingAt: integer("syncing_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.platform] }),
    index("stream_event_publications_streamer_idx").on(table.streamerId),
    check(
      "stream_event_publications_platform_check",
      sql`${table.platform} IN (${sql.raw(sqlList(PUBLISH_PLATFORMS))})`,
    ),
    check("stream_event_publications_state_check", sql`${table.state} IN (${sql.raw(sqlList(PUBLICATION_STATES))})`),
    check(
      "stream_event_publications_failure_check",
      sql`${table.failure} IS NULL OR ${table.failure} IN (${sql.raw(sqlList(PUBLISH_FAILURES))})`,
    ),
    check(
      "stream_event_publications_external_check",
      sql`${table.externalId} IS NULL OR length(${table.externalId}) BETWEEN 1 AND 256`,
    ),
    check(
      "stream_event_publications_url_check",
      sql`${table.url} IS NULL OR (${table.url} LIKE 'https://_%' AND length(${table.url}) <= 500)`,
    ),
  ],
);
