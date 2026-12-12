import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { user } from "./auth-schema";
import { HELD_POST_FLAGS, HELD_POST_KINDS } from "./enums";
import { entries, entryComments, enumCheck, streamers } from "./schema";

/**
 * Posts that the AI review held (docs/moderation.md#ai-review). A held post is not in `entries` or `entry_comments`:
 * only its author and the page owner can see it. `payload` is the checked input of the post. "Approve" publishes it
 * with the same ID, "Remove" and "Block author" delete the row. The hourly cleanup deletes rows after 90 days. The
 * deletion of the page, the account, the topic or poll, or the edited comment deletes them too.
 */
export const heldPosts = sqliteTable(
  "held_posts",
  {
    id: text("id").primaryKey(),
    streamerId: text("streamer_id")
      .notNull()
      .references(() => streamers.id, { onDelete: "cascade" }),
    authorId: text("author_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: HELD_POST_KINDS }).notNull(),
    /** The topic or poll of a comment or an edit. */
    entryId: text("entry_id").references(() => entries.id, { onDelete: "cascade" }),
    /** The comment of an edit. */
    commentId: text("comment_id").references(() => entryComments.id, { onDelete: "cascade" }),
    payload: text("payload").notNull(),
    flag: text("flag", { enum: HELD_POST_FLAGS }).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("held_posts_streamer_idx").on(table.streamerId, table.createdAt, table.id),
    index("held_posts_author_idx").on(table.authorId, table.streamerId),
    index("held_posts_entry_idx").on(table.entryId),
    index("held_posts_comment_idx").on(table.commentId),
    index("held_posts_expiry_idx").on(table.createdAt),
    enumCheck("held_posts_kind_check", table.kind, HELD_POST_KINDS),
    enumCheck("held_posts_flag_check", table.flag, HELD_POST_FLAGS),
    check(
      "held_posts_target_check",
      sql`(${table.kind} IN ('topic', 'poll', 'mash') AND ${table.entryId} IS NULL AND ${table.commentId} IS NULL)
        OR (${table.kind} = 'comment' AND ${table.entryId} IS NOT NULL AND ${table.commentId} IS NULL)
        OR (${table.kind} = 'edit' AND ${table.entryId} IS NOT NULL AND ${table.commentId} IS NOT NULL)`,
    ),
    check(
      "held_posts_payload_check",
      sql`json_valid(${table.payload}) AND json_type(${table.payload}) = 'object' AND length(${table.payload}) <= 16384`,
    ),
  ],
);

/**
 * For each account and each page that it reviews, the newest held post that the account saw in the notifications.
 * A row of its own for each page keeps the own page and the official Ideas board apart for an administrator.
 */
export const heldReads = sqliteTable(
  "held_reads",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    streamerId: text("streamer_id")
      .notNull()
      .references(() => streamers.id, { onDelete: "cascade" }),
    readAt: integer("read_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.streamerId] }),
    index("held_reads_streamer_idx").on(table.streamerId),
  ],
);
