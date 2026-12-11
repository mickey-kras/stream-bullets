import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { CHANNEL_PLATFORMS, CHAT_VIOLATION_CATEGORIES, CHAT_VIOLATION_DECISIONS } from "./enums";
import { enumCheck, streamers } from "./schema";

/**
 * The records of the AI check of live chat (docs/chat-bot.md#ai-check). One row for each flagged message: the viewer
 * as a platform user ID and a display name, the category, the decision, and the time. It never has the message text.
 * A `banned` row is the mark of a permanent ban: it has no category, and the naughty list leaves out each violation
 * of the viewer before it. The hourly cleanup deletes rows after 90 days. The page deletion deletes them too.
 */
export const chatViolations = sqliteTable(
  "chat_violations",
  {
    id: text("id").primaryKey(),
    streamerId: text("streamer_id")
      .notNull()
      .references(() => streamers.id, { onDelete: "cascade" }),
    platform: text("platform", { enum: CHANNEL_PLATFORMS }).notNull(),
    platformUserId: text("platform_user_id").notNull(),
    displayName: text("display_name").notNull(),
    /** The message on the platform, so a release of the owner finds its record. Null for a ban mark. */
    messageId: text("message_id"),
    category: text("category", { enum: CHAT_VIOLATION_CATEGORIES }),
    decision: text("decision", { enum: CHAT_VIOLATION_DECISIONS }).notNull(),
    /** The length of the automatic timeout, in seconds. Null without one. */
    durationSec: integer("duration_sec"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("chat_violations_chatter_idx").on(table.streamerId, table.platform, table.platformUserId, table.createdAt),
    index("chat_violations_streamer_idx").on(table.streamerId, table.createdAt),
    index("chat_violations_message_idx").on(table.streamerId, table.platform, table.messageId),
    index("chat_violations_expiry_idx").on(table.createdAt),
    enumCheck("chat_violations_platform_check", table.platform, CHANNEL_PLATFORMS),
    enumCheck("chat_violations_decision_check", table.decision, CHAT_VIOLATION_DECISIONS),
    check(
      "chat_violations_category_check",
      sql`(${table.decision} = 'banned' AND ${table.category} IS NULL) OR (${table.decision} <> 'banned' AND ${table.category} IS NOT NULL AND ${table.category} IN (${sql.raw(
        CHAT_VIOLATION_CATEGORIES.map((value: string): string => `'${value}'`).join(", "),
      )}))`,
    ),
    check("chat_violations_user_check", sql`length(${table.platformUserId}) BETWEEN 1 AND 128`),
    check("chat_violations_name_check", sql`length(${table.displayName}) <= 100`),
    check(
      "chat_violations_message_check",
      sql`${table.messageId} IS NULL OR length(${table.messageId}) BETWEEN 1 AND 128`,
    ),
    check(
      "chat_violations_duration_check",
      sql`${table.durationSec} IS NULL OR ${table.durationSec} BETWEEN 1 AND 1209600`,
    ),
  ],
);
