import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { user } from "./auth-schema";
import { NOTIFICATION_GROUP_KINDS } from "./enums";
import { entries, entryComments, enumCheck, streamers } from "./schema";

// One row for many events of one kind and target. The group records its events when they arrive, in
// `notification_group_entries` and `notification_group_comments`. The list counts the events when it reads the row,
// so removed content leaves the count. At most one open row exists for each kind and target.
export const notificationGroups = sqliteTable(
  "notification_groups",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: NOTIFICATION_GROUP_KINDS }).notNull(),
    streamerId: text("streamer_id")
      .notNull()
      .references(() => streamers.id, { onDelete: "cascade" }),
    // The page for new topics and polls, else the entry.
    targetId: text("target_id").notNull(),
    entryId: text("entry_id").references(() => entries.id, { onDelete: "cascade" }),
    // The topic, poll or comment that opened the group, which got its push. A later event never replaces it.
    openerId: text("opener_id"),
    // The time of the first event, for the account export.
    firstAt: integer("first_at").notNull(),
    lastAt: integer("last_at").notNull(),
    read: integer("read").notNull().default(0),
    // A read group is closed: new events open a new group. Marking a closed group unread leaves it closed.
    closed: integer("closed").notNull().default(0),
  },
  (table) => [
    uniqueIndex("notification_groups_open_idx")
      .on(table.userId, table.kind, table.targetId)
      .where(sql`${table.closed} = 0`),
    index("notification_groups_inbox_idx").on(table.userId, table.lastAt, table.id),
    index("notification_groups_target_idx").on(table.userId, table.kind, table.targetId),
    index("notification_groups_entry_idx").on(table.entryId),
    index("notification_groups_streamer_idx").on(table.streamerId),
    index("notification_groups_expiry_idx").on(table.lastAt),
    enumCheck("notification_groups_kind_check", table.kind, NOTIFICATION_GROUP_KINDS),
    check("notification_groups_read_check", sql`${table.read} IN (0,1)`),
    check("notification_groups_closed_check", sql`${table.closed} IN (0,1)`),
  ],
);

// The topics and polls that a group got when they were posted. The cleanup job deletes rows after the retention time.
export const notificationGroupEntries = sqliteTable(
  "notification_group_entries",
  {
    groupId: text("group_id")
      .notNull()
      .references(() => notificationGroups.id, { onDelete: "cascade" }),
    entryId: text("entry_id")
      .notNull()
      .references(() => entries.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.groupId, table.entryId] }),
    index("notification_group_entries_entry_idx").on(table.entryId),
    index("notification_group_entries_expiry_idx").on(table.createdAt),
  ],
);

// The comments that a comment group got when they were posted. A later change to the single notifications of the
// account does not add a comment to the group or remove one from it. The cleanup job deletes rows after the retention
// time.
export const notificationGroupComments = sqliteTable(
  "notification_group_comments",
  {
    groupId: text("group_id")
      .notNull()
      .references(() => notificationGroups.id, { onDelete: "cascade" }),
    commentId: text("comment_id")
      .notNull()
      .references(() => entryComments.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.groupId, table.commentId] }),
    index("notification_group_comments_comment_idx").on(table.commentId),
    index("notification_group_comments_expiry_idx").on(table.createdAt),
  ],
);
