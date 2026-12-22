import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { user } from "./auth-schema";
import { PAGE_BLOCK_SOURCES } from "./enums";
import { enumCheck, streamers } from "./schema";

// A block of one account on one page (docs/moderation.md). The account can read the page but cannot post, comment,
// vote, react, or report spam there. Its content stays, and the page can hide it. The page owner or an admin adds and
// removes the row.
export const pageBlocks = sqliteTable(
  "page_blocks",
  {
    streamerId: text("streamer_id")
      .notNull()
      .references(() => streamers.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
    // The owner or the admin who added the block. Cleared on account deletion.
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    reason: text("reason").notNull().default(""),
    // `page`: from a menu on the page. `report`: from the admin report queue.
    source: text("source", { enum: PAGE_BLOCK_SOURCES }).notNull(),
    // 1: the page hides the topics, polls, and comments of the account from everyone else.
    hidden: integer("hidden").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.streamerId, table.userId] }),
    index("page_blocks_user_idx").on(table.userId),
    index("page_blocks_created_by_idx").on(table.createdBy),
    enumCheck("page_blocks_source_check", table.source, PAGE_BLOCK_SOURCES),
    check("page_blocks_reason_check", sql`length(${table.reason}) <= 500`),
  ],
);

// A site-wide restriction of one account by an admin. The account can sign in and read, but cannot post, comment,
// vote, react, or report spam on any page. Its own page and its content stay as they are.
export const accountRestrictions = sqliteTable(
  "account_restrictions",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    reason: text("reason").notNull(),
    createdAt: integer("created_at").notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
  },
  (table) => [
    index("account_restrictions_created_by_idx").on(table.createdBy),
    check("account_restrictions_reason_check", sql`length(${table.reason}) BETWEEN 1 AND 40`),
  ],
);

// The machine translation of a report snapshot for one locale, for the admin report queue. `source_hash` is the
// SHA-256 of the snapshot. `text` is null when no translation is necessary or the translation failed its checks.
// The row goes with the account of the author, and cleanup removes it after 30 days.
export const reportTranslations = sqliteTable(
  "report_translations",
  {
    sourceHash: text("source_hash").notNull(),
    locale: text("locale").notNull(),
    authorId: text("author_id").references(() => user.id, { onDelete: "cascade" }),
    text: text("text"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sourceHash, table.locale] }),
    index("report_translations_author_idx").on(table.authorId),
    index("report_translations_created_idx").on(table.createdAt),
  ],
);
