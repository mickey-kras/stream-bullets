import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { user } from "./auth-schema";
import { ANSWER_RANGE_ENDS, ANSWER_RANGE_SOURCES, STREAM_PLATFORMS, sqlList } from "./enums";
import { entries, entryComments, enumCheck, streamEvents, streamers } from "./schema";
import { streamSessions } from "./stream-sessions-schema";

/**
 * The time ranges in which the page owner replied to a comment, or discussed a topic, on stream. A comment or a
 * topic can have many ranges. `comment_id` is null for a range of the topic itself. `source` tells who started the
 * range: the owner on the page (`manual`), or the overlay that showed the topic or the comment on a live stream
 * (`auto`). While `ended_at` is null, the reply is in progress. `title` is the title of the stream at the start; a
 * range of a scheduled stream (`event_id`) follows the edits and the translations of that stream. A range without
 * a live stream has no title and no link. A removed comment loses its ranges.
 */
export const answerRanges = sqliteTable(
  "answer_ranges",
  {
    id: text("id").primaryKey(),
    streamerId: text("streamer_id")
      .notNull()
      .references(() => streamers.id, { onDelete: "cascade" }),
    entryId: text("entry_id")
      .notNull()
      .references(() => entries.id, { onDelete: "cascade" }),
    commentId: text("comment_id").references(() => entryComments.id, { onDelete: "cascade" }),
    source: text("source", { enum: ANSWER_RANGE_SOURCES }).notNull(),
    startedAt: integer("started_at").notNull(),
    endedAt: integer("ended_at"),
    endedBy: text("ended_by", { enum: ANSWER_RANGE_ENDS }),
    // A deleted report or a deleted scheduled stream keeps the range.
    sessionId: text("session_id").references(() => streamSessions.id, { onDelete: "set null" }),
    eventId: text("event_id").references(() => streamEvents.id, { onDelete: "set null" }),
    title: text("title"),
    startedBy: text("started_by").references(() => user.id, { onDelete: "set null" }),
  },
  (table) => [
    index("answer_ranges_entry_idx").on(table.entryId, table.startedAt),
    index("answer_ranges_comment_idx").on(table.commentId, table.startedAt),
    index("answer_ranges_session_idx").on(table.sessionId),
    // The overlay shows one topic and one comment at a time, so a page has one open automatic range of each kind.
    uniqueIndex("answer_ranges_open_topic_idx")
      .on(table.streamerId)
      .where(sql`${table.endedAt} IS NULL AND ${table.source} = 'auto' AND ${table.commentId} IS NULL`),
    uniqueIndex("answer_ranges_open_comment_idx")
      .on(table.streamerId)
      .where(sql`${table.endedAt} IS NULL AND ${table.source} = 'auto' AND ${table.commentId} IS NOT NULL`),
    // "Start replying" on a comment that has a reply in progress adds no second range.
    uniqueIndex("answer_ranges_open_manual_idx")
      .on(table.commentId)
      .where(sql`${table.endedAt} IS NULL AND ${table.source} = 'manual'`),
    enumCheck("answer_ranges_source_check", table.source, ANSWER_RANGE_SOURCES),
    // An open range has no end and no reason. An ended range has both, and its end is at or after its start. The
    // checks for null are necessary: a comparison with null is null, and SQLite accepts a CHECK that is null.
    check(
      "answer_ranges_end_check",
      sql`(${table.endedAt} IS NULL AND ${table.endedBy} IS NULL) OR (${table.endedAt} IS NOT NULL AND ${table.endedBy} IS NOT NULL AND ${table.endedAt} >= ${table.startedAt} AND ${table.endedBy} IN (${sql.raw(sqlList(ANSWER_RANGE_ENDS))}))`,
    ),
    check("answer_ranges_title_check", sql`${table.title} IS NULL OR length(${table.title}) BETWEEN 1 AND 100`),
  ],
);

/**
 * The link of a range to one platform where the stream was live. Each platform has its own start of the stream, so
 * each link has its own time codes: `offset_s` for the start of the range and `end_offset_s` for its end, in
 * seconds after `stream_started_at`. `url` is the stream or the channel without a time code. `external_id` is the
 * ID of the stream on the platform, when the server knows it.
 */
export const answerRangeLinks = sqliteTable(
  "answer_range_links",
  {
    rangeId: text("range_id")
      .notNull()
      .references(() => answerRanges.id, { onDelete: "cascade" }),
    platform: text("platform", { enum: STREAM_PLATFORMS }).notNull(),
    url: text("url").notNull(),
    streamStartedAt: integer("stream_started_at").notNull(),
    offsetS: integer("offset_s").notNull(),
    endOffsetS: integer("end_offset_s"),
    externalId: text("external_id"),
  },
  (table) => [
    primaryKey({ columns: [table.rangeId, table.platform] }),
    enumCheck("answer_range_links_platform_check", table.platform, STREAM_PLATFORMS),
    check("answer_range_links_url_check", sql`${table.url} LIKE 'https://_%' AND length(${table.url}) <= 500`),
    check("answer_range_links_offset_check", sql`${table.offsetS} BETWEEN 0 AND 172800`),
    check(
      "answer_range_links_end_offset_check",
      sql`${table.endOffsetS} IS NULL OR ${table.endOffsetS} BETWEEN ${table.offsetS} AND 172800`,
    ),
    check(
      "answer_range_links_external_check",
      sql`${table.externalId} IS NULL OR length(${table.externalId}) BETWEEN 1 AND 256`,
    ),
  ],
);
