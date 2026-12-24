import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
  type AnySQLiteColumn,
} from "drizzle-orm/sqlite-core";
import { user } from "./auth-schema";
import {
  CARD_ICONS,
  CARD_TABS,
  ENTRY_STATUSES,
  MASH_PHASES,
  MODERATION_TARGETS,
  OVERLAY_MESSAGE_STYLES,
  OVERLAY_POSITIONS,
  OVERLAY_SIZES,
  OVERLAY_SOURCES,
  STREAM_EVENT_STATUSES,
  STREAM_PLATFORMS,
  STREAMER_STATUSES,
  SUPPORT_LINK_KINDS,
  sqlList,
} from "./enums";
export * from "./auth-schema";
export * from "./comment-revisions-schema";
export * from "./comment-answers-schema";
export * from "./answer-ranges-schema";
export * from "./stream-sources-schema";
export * from "./image-schema";
export * from "./stream-sessions-schema";
export * from "./channel-schema";
export * from "./tip-schema";
export * from "./notification-groups-schema";
export * from "./held-posts-schema";
export * from "./moderation-schema";
export * from "./chat-violations-schema";

// Keep SQLite CHECK values aligned with the TypeScript enum.
export function enumCheck(name: string, column: AnySQLiteColumn, values: readonly (string | number)[]) {
  return check(name, sql`${column} IN (${sql.raw(sqlList(values))})`);
}

export const streamers = sqliteTable(
  "streamers",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .unique()
      .references(() => user.id, { onDelete: "cascade" }),
    handle: text("handle").notNull().unique(),
    name: text("name").notNull(),
    about: text("about").notNull().default(""),
    avatar: text("avatar"),
    background: text("background"),
    revision: integer("revision").notNull().default(0),
    // Null falls back to the owner picture, then the default.
    logo: text("logo"),
    // Pin official pages first. A migration seeds the system Ideas board.
    isOfficial: integer("is_official", { mode: "boolean" }).notNull().default(false),
    // Null until the first change; later changes require 30 days.
    handleChangedAt: integer("handle_changed_at"),
    // Moderation state: frozen pages are public and read-only; suspended pages are hidden.
    status: text("status", { enum: STREAMER_STATUSES }).notNull().default("active"),
    statusReason: text("status_reason"),
    statusChangedAt: integer("status_changed_at"),
    // Last status-changing admin ID; cleared on account deletion.
    statusChangedBy: text("status_changed_by"),
    // Support links appear in About and optionally Community.
    supportVisible: integer("support_visible", { mode: "boolean" }).notNull().default(true),
    supportCard: integer("support_card", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    check("streamers_revision_check", sql`${table.revision} >= 0`),
    check("streamers_is_official_check", sql`${table.isOfficial} IN (0, 1)`),
    enumCheck("streamers_status_check", table.status, STREAMER_STATUSES),
    check("streamers_support_visible_check", sql`${table.supportVisible} IN (0, 1)`),
    check("streamers_support_card_check", sql`${table.supportCard} IN (0, 1)`),
    check("streamers_status_reason_check", sql`${table.statusReason} IS NULL OR length(${table.statusReason}) <= 500`),
    check(
      "streamers_handle_check",
      sql`length(${table.handle}) BETWEEN 3 AND 30 AND ${table.handle} NOT GLOB '*[^a-z0-9_]*'`,
    ),
    check("streamers_name_check", sql`length(${table.name}) BETWEEN 1 AND 40`),
    check("streamers_about_check", sql`length(${table.about}) <= 2000`),
  ],
);

export const entries = sqliteTable(
  "entries",
  {
    id: text("id").primaryKey(),
    streamerId: text("streamer_id")
      .notNull()
      .references(() => streamers.id, { onDelete: "cascade" }),
    authorId: text("author_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["topic", "choice", "binary"] }).notNull(),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    category: text("category").notNull().default(""),
    options: text("options", { mode: "json" }).$type<string[]>().notNull().default([]),
    binaryLabels: text("binary_labels", { mode: "json" }).$type<string[]>(),
    createdAt: integer("created_at").notNull(),
    endsAt: integer("ends_at"),
    revealed: integer("revealed", { mode: "boolean" }).notNull().default(false),
    // Ideas board status, set by admins on the official page. Null everywhere else.
    status: text("status", { enum: ENTRY_STATUSES }),
    statusReason: text("status_reason"),
    statusChangedAt: integer("status_changed_at"),
  },
  (table) => [
    check(
      "entries_status_check",
      sql`${table.status} IS NULL OR ${table.status} IN (${sql.raw(sqlList(ENTRY_STATUSES))})`,
    ),
    check("entries_status_reason_check", sql`${table.statusReason} IS NULL OR length(${table.statusReason}) <= 500`),
    index("entries_history_idx").on(table.streamerId, table.createdAt, table.id),
    index("entries_kind_history_idx").on(table.streamerId, table.kind, table.createdAt, table.id),
    index("entries_author_idx").on(table.authorId),
    check("entries_kind_check", sql`${table.kind} IN ('topic', 'choice', 'binary')`),
    check("entries_title_check", sql`length(${table.title}) BETWEEN 1 AND 160`),
    check("entries_body_check", sql`length(${table.body}) <= 2000`),
    check("entries_category_check", sql`length(${table.category}) <= 40`),
    check("entries_revealed_check", sql`${table.revealed} IN (0, 1)`),
    check(
      "entries_options_check",
      sql`json_valid(${table.options}) AND json_type(${table.options}) = 'array' AND ((${table.kind} = 'topic' AND json_array_length(${table.options}) = 0) OR (${table.kind} = 'choice' AND json_array_length(${table.options}) BETWEEN 2 AND 6) OR (${table.kind} = 'binary' AND ${table.options} = '["Yes","No"]'))`,
    ),
    check(
      "entries_binary_labels_check",
      sql`${table.binaryLabels} IS NULL OR (${table.kind} = 'binary' AND json_valid(${table.binaryLabels}) AND json_type(${table.binaryLabels}) = 'array' AND json_array_length(${table.binaryLabels}) = 2 AND json_type(${table.binaryLabels}, '$[0]') = 'text' AND json_type(${table.binaryLabels}, '$[1]') = 'text' AND length(trim(json_extract(${table.binaryLabels}, '$[0]'))) BETWEEN 1 AND 80 AND length(trim(json_extract(${table.binaryLabels}, '$[1]'))) BETWEEN 1 AND 80 AND json_extract(${table.binaryLabels}, '$[0]') <> json_extract(${table.binaryLabels}, '$[1]'))`,
    ),
    check("entries_deadline_check", sql`${table.endsAt} IS NULL OR ${table.endsAt} > ${table.createdAt}`),
  ],
);

export const entryActivityCounts = sqliteTable(
  "entry_activity_counts",
  {
    entryId: text("entry_id")
      .primaryKey()
      .references(() => entries.id, { onDelete: "cascade" }),
    likes: integer("likes").notNull().default(0),
    dislikes: integer("dislikes").notNull().default(0),
    comments: integer("comments").notNull().default(0),
  },
  (table) => [
    check(
      "entry_activity_counts_check",
      sql`${table.likes} >= 0 AND ${table.dislikes} >= 0 AND ${table.comments} >= 0`,
    ),
  ],
);

export const entryVotes = sqliteTable(
  "entry_votes",
  {
    entryId: text("entry_id")
      .notNull()
      .references(() => entries.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    choice: integer("choice").notNull(),
    // The server time of the latest vote write. The hourly job sets it to null after VOTE_TIME_RETENTION_MS
    // (app/server/cleanup.server.ts). A vote without a time counts for no session.
    votedAt: integer("voted_at"),
  },
  (table) => [
    primaryKey({ columns: [table.entryId, table.userId] }),
    index("entry_votes_user_idx").on(table.userId),
    index("entry_votes_time_idx").on(table.entryId, table.votedAt),
    index("entry_votes_voted_at_idx").on(table.votedAt).where(sql`${table.votedAt} IS NOT NULL`),
    check("entry_votes_choice_check", sql`${table.choice} BETWEEN 0 AND 5`),
  ],
);

// Triggers on `entry_votes` (0019) maintain counts: at most six rows per poll.
export const entryVoteCounts = sqliteTable(
  "entry_vote_counts",
  {
    entryId: text("entry_id")
      .notNull()
      .references(() => entries.id, { onDelete: "cascade" }),
    choice: integer("choice").notNull(),
    votes: integer("votes").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.entryId, table.choice] }),
    check("entry_vote_counts_check", sql`${table.choice} BETWEEN 0 AND 5 AND ${table.votes} >= 0`),
  ],
);

export const entryReactions = sqliteTable(
  "entry_reactions",
  {
    entryId: text("entry_id")
      .notNull()
      .references(() => entries.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    value: integer("value").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.entryId, table.userId] }),
    index("entry_reactions_user_idx").on(table.userId),
    check("entry_reactions_value_check", sql`${table.value} IN (-1, 1)`),
  ],
);

export const entryComments = sqliteTable(
  "entry_comments",
  {
    id: text("id").primaryKey(),
    entryId: text("entry_id")
      .notNull()
      .references(() => entries.id, { onDelete: "cascade" }),
    authorId: text("author_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    createdAt: integer("created_at").notNull(),
    parentId: text("parent_id"),
    editedAt: integer("edited_at"),
    // Deleted parents remain as "Comment removed" placeholders.
    removedAt: integer("removed_at"),
  },
  (table) => [
    index("entry_comments_history_idx").on(table.entryId, table.createdAt, table.id),
    index("entry_comments_parent_idx").on(table.parentId),
    index("entry_comments_author_idx").on(table.authorId),
    uniqueIndex("entry_comments_parent_scope_idx").on(table.id, table.entryId),
    foreignKey({
      columns: [table.parentId, table.entryId],
      foreignColumns: [table.id as AnySQLiteColumn, table.entryId as AnySQLiteColumn],
      name: "entry_comments_parent_fk",
    }).onDelete("cascade"),
    check("entry_comments_text_check", sql`length(${table.text}) BETWEEN 1 AND 2000`),
    check("entry_comments_parent_check", sql`${table.parentId} IS NULL OR ${table.parentId} <> ${table.id}`),
  ],
);

export const commentMentions = sqliteTable(
  "comment_mentions",
  {
    commentId: text("comment_id")
      .notNull()
      .references(() => entryComments.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    start: integer("start").notNull(),
    end: integer("end").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.commentId, table.userId] }),
    index("comment_mentions_user_idx").on(table.userId),
    check(
      "comment_mentions_range_check",
      sql`${table.start} >= 0 AND ${table.end} > ${table.start} AND ${table.end} <= 2000`,
    ),
  ],
);

// One machine translation of a comment for one locale. `text` is null when the comment needs no translation
// or the translation failed its checks. `source_hash` is the SHA-256 of the comment text that was translated.
export const commentTranslations = sqliteTable(
  "comment_translations",
  {
    commentId: text("comment_id")
      .notNull()
      .references(() => entryComments.id, { onDelete: "cascade" }),
    locale: text("locale").notNull(),
    sourceHash: text("source_hash").notNull(),
    text: text("text"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.commentId, table.locale] })],
);

// One machine translation of a topic, poll or idea for one locale. `title` is null when the entry needs no
// translation or the translation failed its checks.
export const entryTranslations = sqliteTable(
  "entry_translations",
  {
    entryId: text("entry_id")
      .notNull()
      .references(() => entries.id, { onDelete: "cascade" }),
    locale: text("locale").notNull(),
    sourceHash: text("source_hash").notNull(),
    title: text("title"),
    body: text("body"),
    options: text("options", { mode: "json" }).$type<string[]>(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.entryId, table.locale] })],
);

// One machine translation of a text of a page for one locale: the About text, a Community card or a scheduled
// stream. `source_hash` is the SHA-256 of the kind and the text, so streams of one series share a row. `value`
// is the JSON `{title, body, options}`. It is null when the text needs no translation or the translation failed
// its checks. The translation job deletes the rows of a text that the page no longer has.
export const pageTranslations = sqliteTable(
  "page_translations",
  {
    streamerId: text("streamer_id")
      .notNull()
      .references(() => streamers.id, { onDelete: "cascade" }),
    sourceHash: text("source_hash").notNull(),
    locale: text("locale").notNull(),
    value: text("value"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.streamerId, table.sourceHash, table.locale] })],
);

// One row for each start of the translation model. A row reserves the comment text and locale, so two
// requests at the same time start the model one time. The rows also count toward the daily limit. They have
// no foreign key: an edit or a removal of the comment does not remove them. Cron deletes them after 2 days.
export const translationAttempts = sqliteTable(
  "translation_attempts",
  {
    // The ID of a comment or of an entry.
    commentId: text("comment_id").notNull(),
    locale: text("locale").notNull(),
    sourceHash: text("source_hash").notNull(),
    // The time of the last start, and the number of starts for this text and locale.
    createdAt: integer("created_at").notNull(),
    starts: integer("starts").notNull().default(1),
  },
  (table) => [
    primaryKey({ columns: [table.commentId, table.locale, table.sourceHash] }),
    index("translation_attempts_created_idx").on(table.createdAt),
  ],
);

export const notificationPreferences = sqliteTable(
  "notification_preferences",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    replies: integer("replies").notNull().default(1),
    mentions: integer("mentions").notNull().default(1),
    topics: integer("topics").notNull().default(1),
    polls: integer("polls").notNull().default(1),
    comments: integer("comments").notNull().default(1),
    pollClosed: integer("poll_closed").notNull().default(1),
    // Polls of the account that ended up to this time have their notification. NULL: not checked yet.
    pollsCheckedAt: integer("polls_checked_at"),
    // Browser push of each kind (app/server/push.server.ts). Off until the account turns it on.
    pushReplies: integer("push_replies").notNull().default(0),
    pushMentions: integer("push_mentions").notNull().default(0),
    pushTopics: integer("push_topics").notNull().default(0),
    pushPolls: integer("push_polls").notNull().default(0),
    pushComments: integer("push_comments").notNull().default(0),
    pushPollClosed: integer("push_poll_closed").notNull().default(0),
  },
  (table) => [
    check("notification_preferences_replies_check", sql`${table.replies} IN (0,1)`),
    check("notification_preferences_mentions_check", sql`${table.mentions} IN (0,1)`),
    check("notification_preferences_topics_check", sql`${table.topics} IN (0,1)`),
    check("notification_preferences_polls_check", sql`${table.polls} IN (0,1)`),
    check("notification_preferences_comments_check", sql`${table.comments} IN (0,1)`),
    check("notification_preferences_poll_closed_check", sql`${table.pollClosed} IN (0,1)`),
    check(
      "notification_preferences_push_check",
      sql`${table.pushReplies} IN (0,1) AND ${table.pushMentions} IN (0,1) AND ${table.pushTopics} IN (0,1)
        AND ${table.pushPolls} IN (0,1) AND ${table.pushComments} IN (0,1) AND ${table.pushPollClosed} IN (0,1)`,
    ),
  ],
);

// The email digest of an account (app/server/email-digest.server.ts). No row or no switch: no email. The digest covers
// the events after `covered_at`. `token` is the secret of the link that stops the email without a sign-in.
export const notificationEmails = sqliteTable(
  "notification_emails",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    replies: integer("replies").notNull().default(0),
    mentions: integer("mentions").notNull().default(0),
    topics: integer("topics").notNull().default(0),
    polls: integer("polls").notNull().default(0),
    comments: integer("comments").notNull().default(0),
    pollClosed: integer("poll_closed").notNull().default(0),
    // 1: each day. 0: each week.
    daily: integer("daily").notNull().default(0),
    token: text("token").notNull(),
    coveredAt: integer("covered_at").notNull(),
    // The time of the last email. NULL: none yet.
    sentAt: integer("sent_at"),
  },
  (table) => [
    uniqueIndex("notification_emails_token_idx").on(table.token),
    check(
      "notification_emails_switches_check",
      sql`${table.replies} IN (0,1) AND ${table.mentions} IN (0,1) AND ${table.topics} IN (0,1)
        AND ${table.polls} IN (0,1) AND ${table.comments} IN (0,1) AND ${table.pollClosed} IN (0,1)`,
    ),
    check("notification_emails_daily_check", sql`${table.daily} IN (0,1)`),
    check("notification_emails_token_check", sql`length(${table.token})=64`),
  ],
);

// One browser that receives the push notifications of an account. The endpoint is the address of the browser at its
// push service; `p256dh` and `auth` are the keys that encrypt each message for it (RFC 8291).
export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("push_subscriptions_endpoint_idx").on(table.endpoint),
    index("push_subscriptions_user_idx").on(table.userId, table.createdAt),
    check("push_subscriptions_endpoint_check", sql`length(${table.endpoint}) BETWEEN 9 AND 1024`),
    check("push_subscriptions_keys_check", sql`length(${table.p256dh})=87 AND length(${table.auth})=22`),
  ],
);

export const notifications = sqliteTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    commentId: text("comment_id")
      .notNull()
      .references(() => entryComments.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["reply", "mention"] }).notNull(),
    createdAt: integer("created_at").notNull(),
    read: integer("read").notNull().default(0),
  },
  (table) => [
    uniqueIndex("notifications_delivery_idx").on(table.userId, table.commentId),
    index("notifications_inbox_idx").on(table.userId, table.createdAt, table.id),
    index("notifications_actor_idx").on(table.actorId, table.createdAt),
    index("notifications_comment_idx").on(table.commentId),
    index("notifications_expiry_idx").on(table.createdAt),
    check("notifications_kind_check", sql`${table.kind} IN ('reply','mention')`),
    check("notifications_read_check", sql`${table.read} IN (0,1)`),
  ],
);

export const commentLikes = sqliteTable(
  "comment_likes",
  {
    commentId: text("comment_id")
      .notNull()
      .references(() => entryComments.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.commentId, table.userId] }),
    index("comment_likes_user_idx").on(table.userId),
  ],
);

export const appRateLimits = sqliteTable(
  "app_rate_limits",
  {
    key: text("key").primaryKey(),
    count: integer("count").notNull(),
    windowStart: integer("window_start").notNull(),
  },
  (table) => [
    index("app_rate_limits_expiry_idx").on(table.windowStart),
    check("app_rate_limits_count_check", sql`${table.count} >= 0`),
  ],
);

export const polls = sqliteTable("polls", {
  id: text("id").primaryKey(),
  question: text("question").notNull(),
  kind: text("kind").notNull(),
  options: text("options").notNull(),
  createdAt: integer("created_at").notNull(),
  endsAt: integer("ends_at").notNull(),
  revealed: integer("revealed").notNull().default(0),
});
export const votes = sqliteTable(
  "poll_votes",
  {
    pollId: text("poll_id")
      .notNull()
      .references(() => polls.id),
    userId: text("user_id").notNull(),
    choice: integer("choice").notNull(),
  },
  (table) => [primaryKey({ columns: [table.pollId, table.userId] }), index("poll_votes_user_idx").on(table.userId)],
);
export const reactions = sqliteTable(
  "poll_reactions",
  {
    pollId: text("poll_id")
      .notNull()
      .references(() => polls.id),
    userId: text("user_id").notNull(),
    value: integer("value").notNull(),
  },
  (table) => [primaryKey({ columns: [table.pollId, table.userId] }), index("poll_reactions_user_idx").on(table.userId)],
);
export const comments = sqliteTable(
  "poll_comments",
  {
    id: text("id").primaryKey(),
    pollId: text("poll_id")
      .notNull()
      .references(() => polls.id),
    userId: text("user_id").notNull(),
    text: text("text").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("poll_comments_history_idx").on(table.pollId, table.createdAt, table.id),
    index("poll_comments_rate_idx").on(table.pollId, table.userId, table.createdAt),
  ],
);

export const streamerApplications = sqliteTable(
  "streamer_applications",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .unique()
      .references(() => user.id, { onDelete: "cascade" }),
    links: text("links", { mode: "json" }).$type<string[]>().notNull(),
    note: text("note").notNull().default(""),
    status: text("status", { enum: ["pending", "approved", "rejected"] })
      .notNull()
      .default("pending"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    reviewedAt: integer("reviewed_at"),
    reviewedBy: text("reviewed_by").references(() => user.id, { onDelete: "set null" }),
  },
  (table) => [
    index("streamer_applications_queue_idx").on(table.status, table.updatedAt, table.id),
    check("streamer_applications_status_check", sql`${table.status} IN ('pending', 'approved', 'rejected')`),
    check(
      "streamer_applications_links_check",
      sql`json_valid(${table.links}) AND json_type(${table.links}) = 'array' AND json_array_length(${table.links}) BETWEEN 1 AND 5`,
    ),
    check("streamer_applications_note_check", sql`length(${table.note}) <= 1000`),
    check(
      "streamer_applications_review_check",
      sql`(${table.status} = 'pending' AND ${table.reviewedAt} IS NULL) OR (${table.status} <> 'pending' AND ${table.reviewedAt} IS NOT NULL)`,
    ),
  ],
);

// Content reports (EU DSA, Article 16). Plain target/page IDs survive deletion; snapshots retain reported text.
export const contentReports = sqliteTable(
  "content_reports",
  {
    id: text("id").primaryKey(),
    targetKind: text("target_kind", { enum: ["entry", "comment"] }).notNull(),
    targetId: text("target_id").notNull(),
    streamerId: text("streamer_id").notNull(),
    reporterId: text("reporter_id").references(() => user.id, { onDelete: "set null" }),
    // Keep the author ID to erase copied report text on account deletion; then clear it.
    targetAuthorId: text("target_author_id").references(() => user.id, { onDelete: "set null" }),
    reason: text("reason", { enum: ["illegal", "harassment", "spam", "privacy", "other"] }).notNull(),
    details: text("details").notNull().default(""),
    snapshot: text("snapshot").notNull(),
    status: text("status", { enum: ["open", "actioned", "dismissed"] })
      .notNull()
      .default("open"),
    createdAt: integer("created_at").notNull(),
    resolvedAt: integer("resolved_at"),
    resolvedBy: text("resolved_by").references(() => user.id, { onDelete: "set null" }),
  },
  (table) => [
    index("content_reports_queue_idx").on(table.status, table.createdAt, table.id),
    index("content_reports_target_idx").on(table.targetKind, table.targetId, table.status),
    index("content_reports_reporter_idx").on(table.reporterId),
    index("content_reports_resolver_idx").on(table.resolvedBy),
    index("content_reports_target_author_idx").on(table.targetAuthorId),
    index("content_reports_streamer_idx").on(table.streamerId, table.status),
    uniqueIndex("content_reports_open_unique")
      .on(table.reporterId, table.targetKind, table.targetId)
      .where(sql`${table.status} = 'open'`),
    check("content_reports_target_kind_check", sql`${table.targetKind} IN ('entry', 'comment')`),
    check(
      "content_reports_reason_check",
      sql`${table.reason} IN ('illegal', 'harassment', 'spam', 'privacy', 'other')`,
    ),
    check("content_reports_status_check", sql`${table.status} IN ('open', 'actioned', 'dismissed')`),
    check("content_reports_details_check", sql`length(${table.details}) <= 1000`),
    check("content_reports_snapshot_check", sql`length(${table.snapshot}) BETWEEN 1 AND 2000`),
    check(
      "content_reports_resolution_check",
      sql`(${table.status} = 'open' AND ${table.resolvedAt} IS NULL) OR (${table.status} <> 'open' AND ${table.resolvedAt} IS NOT NULL)`,
    ),
  ],
);

// Audit target/page IDs survive deletion. Clear the actor on admin account deletion.
export const moderationActions = sqliteTable(
  "moderation_actions",
  {
    id: text("id").primaryKey(),
    targetKind: text("target_kind", { enum: MODERATION_TARGETS }).notNull(),
    targetId: text("target_id").notNull(),
    streamerId: text("streamer_id"),
    action: text("action").notNull(),
    reason: text("reason").notNull().default(""),
    note: text("note").notNull().default(""),
    notifyOwner: integer("notify_owner", { mode: "boolean" }).notNull().default(false),
    actorId: text("actor_id").references(() => user.id, { onDelete: "set null" }),
    metadata: text("metadata", { mode: "json" }).$type<Record<string, unknown>>(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("moderation_actions_streamer_idx").on(table.streamerId, table.createdAt),
    index("moderation_actions_actor_idx").on(table.actorId),
    enumCheck("moderation_actions_target_kind_check", table.targetKind, MODERATION_TARGETS),
    check("moderation_actions_action_check", sql`length(${table.action}) BETWEEN 1 AND 40`),
    check("moderation_actions_reason_check", sql`length(${table.reason}) <= 500`),
    check("moderation_actions_note_check", sql`length(${table.note}) <= 1000`),
    check("moderation_actions_notify_check", sql`${table.notifyOwner} IN (0, 1)`),
    check(
      "moderation_actions_metadata_check",
      sql`${table.metadata} IS NULL OR (json_valid(${table.metadata}) AND length(${table.metadata}) <= 4096)`,
    ),
  ],
);
// Store weekly occurrences 12 weeks ahead. Series share `series_id`, `repeat_days` (Sunday bit 0 through
// Saturday bit 6 in `tz`), and `repeat_until`.
export const streamEvents = sqliteTable(
  "stream_events",
  {
    id: text("id").primaryKey(),
    streamerId: text("streamer_id")
      .notNull()
      .references(() => streamers.id, { onDelete: "cascade" }),
    seriesId: text("series_id"),
    title: text("title").notNull(),
    notes: text("notes").notNull().default(""),
    startsAt: integer("starts_at").notNull(),
    durationMin: integer("duration_min").notNull(),
    platform: text("platform", { enum: STREAM_PLATFORMS }).notNull(),
    url: text("url").notNull(),
    status: text("status", { enum: STREAM_EVENT_STATUSES }).notNull().default("scheduled"),
    vodUrl: text("vod_url"),
    repeatDays: integer("repeat_days").notNull().default(0),
    repeatUntil: integer("repeat_until"),
    tz: text("tz").notNull(),
    // Individually edited occurrences never become cron templates.
    isException: integer("is_exception", { mode: "boolean" }).notNull().default(false),
    // The schedule import created the stream and the owner did not edit it: a new read updates or removes it.
    imported: integer("imported", { mode: "boolean" }).notNull().default(false),
    // The owner took the stream off the schedule. Only the owner reads it. A new read of its source keeps the mark.
    hidden: integer("hidden", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    // The iCalendar SEQUENCE (RFC 5545 3.8.7.4): each update adds one, so two changes in one second still differ.
    sequence: integer("sequence").notNull().default(0),
  },
  (table) => [
    index("stream_events_schedule_idx").on(table.streamerId, table.startsAt),
    index("stream_events_series_idx").on(table.seriesId, table.startsAt),
    // The scheduled streams of all pages by their start, for the hourly reports of R8 (docs/stream-reports.md).
    index("stream_events_starts_idx").on(table.startsAt),
    check("stream_events_title_check", sql`length(${table.title}) BETWEEN 1 AND 100`),
    check("stream_events_notes_check", sql`length(${table.notes}) <= 1000`),
    check("stream_events_duration_check", sql`${table.durationMin} BETWEEN 15 AND 1440`),
    enumCheck("stream_events_platform_check", table.platform, STREAM_PLATFORMS),
    check("stream_events_url_check", sql`${table.url} LIKE 'https://_%' AND length(${table.url}) <= 500`),
    enumCheck("stream_events_status_check", table.status, STREAM_EVENT_STATUSES),
    check(
      "stream_events_vod_check",
      sql`${table.vodUrl} IS NULL OR (${table.vodUrl} LIKE 'https://_%' AND length(${table.vodUrl}) <= 500)`,
    ),
    check("stream_events_repeat_check", sql`${table.repeatDays} BETWEEN 0 AND 127`),
    check(
      "stream_events_series_check",
      sql`(${table.seriesId} IS NULL AND ${table.repeatDays} = 0) OR (${table.seriesId} IS NOT NULL AND ${table.repeatDays} > 0)`,
    ),
    check("stream_events_tz_check", sql`length(${table.tz}) BETWEEN 1 AND 64`),
    check("stream_events_exception_check", sql`${table.isException} IN (0, 1)`),
    check("stream_events_imported_check", sql`${table.imported} IN (0, 1)`),
  ],
);

/** When the import last read the scheduled streams of a page. */
export const scheduleImports = sqliteTable("schedule_imports", {
  streamerId: text("streamer_id")
    .primaryKey()
    .references(() => streamers.id, { onDelete: "cascade" }),
  readAt: integer("read_at").notNull(),
});

// Resume after this watermark, so deleted occurrences stay deleted. Legacy series start at their latest occurrence.
export const streamSeries = sqliteTable("stream_series", {
  id: text("id").primaryKey(),
  streamerId: text("streamer_id")
    .notNull()
    .references(() => streamers.id, { onDelete: "cascade" }),
  writtenThrough: integer("written_through").notNull(),
  // Original local time; spring-gap occurrences shift one hour, but this template does not.
  hour: integer("hour"),
  minute: integer("minute"),
  // Separate series templates (0018) survive occurrence edits/deletions. Legacy NULL templates fall back to
  // the latest unedited occurrence.
  title: text("title"),
  notes: text("notes"),
  durationMin: integer("duration_min"),
  platform: text("platform"),
  url: text("url"),
  tz: text("tz"),
  repeatDays: integer("repeat_days"),
  repeatUntil: integer("repeat_until"),
  // JSON array of topic entry ids.
  topics: text("topics"),
});

export const streamEventTopics = sqliteTable(
  "stream_event_topics",
  {
    eventId: text("event_id")
      .notNull()
      .references(() => streamEvents.id, { onDelete: "cascade" }),
    entryId: text("entry_id")
      .notNull()
      .references(() => entries.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.entryId] }),
    index("stream_event_topics_entry_idx").on(table.entryId),
  ],
);
const cardTargets = CARD_TABS.map((tab: string): string => `'tab:${tab}'`).join(", ");

// At most eight cards per page. No rows shows two defaults; first save persists them. Saves replace the list.
export const communityCards = sqliteTable(
  "community_cards",
  {
    id: text("id").primaryKey(),
    streamerId: text("streamer_id")
      .notNull()
      .references(() => streamers.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    icon: text("icon", { enum: CARD_ICONS }),
    title: text("title").notNull(),
    body: text("body").notNull(),
    buttonLabel: text("button_label"),
    buttonTarget: text("button_target"),
  },
  (table) => [
    uniqueIndex("community_cards_position_idx").on(table.streamerId, table.position),
    check("community_cards_position_check", sql`${table.position} BETWEEN 0 AND 7`),
    check(
      "community_cards_icon_check",
      sql`${table.icon} IS NULL OR ${table.icon} IN (${sql.raw(sqlList(CARD_ICONS))})`,
    ),
    check("community_cards_title_check", sql`length(${table.title}) BETWEEN 1 AND 60`),
    check("community_cards_body_check", sql`length(${table.body}) BETWEEN 1 AND 280`),
    check(
      "community_cards_button_check",
      sql`(${table.buttonLabel} IS NULL AND ${table.buttonTarget} IS NULL) OR (length(${table.buttonLabel}) BETWEEN 1 AND 30 AND (${table.buttonTarget} IN (${sql.raw(cardTargets)}) OR (${table.buttonTarget} LIKE 'https://_%' AND length(${table.buttonTarget}) <= 500)))`,
    ),
  ],
);

// Support and donation link-outs, at most 4 per page. StreamBullets never handles money.
export const streamerLinks = sqliteTable(
  "streamer_links",
  {
    id: text("id").primaryKey(),
    streamerId: text("streamer_id")
      .notNull()
      .references(() => streamers.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    kind: text("kind", { enum: SUPPORT_LINK_KINDS }).notNull(),
    label: text("label"),
    url: text("url").notNull(),
  },
  (table) => [
    uniqueIndex("streamer_links_position_idx").on(table.streamerId, table.position),
    check("streamer_links_position_check", sql`${table.position} BETWEEN 0 AND 3`),
    enumCheck("streamer_links_kind_check", table.kind, SUPPORT_LINK_KINDS),
    check("streamer_links_label_check", sql`${table.label} IS NULL OR length(${table.label}) BETWEEN 1 AND 30`),
    check("streamer_links_url_check", sql`${table.url} LIKE 'https://_%' AND length(${table.url}) <= 500`),
  ],
);
const overlaySourceCheck = (column: unknown) =>
  sql`json_valid(${column}) AND json_type(${column}) = 'object' AND json_extract(${column}, '$.type') IN (${sql.raw(sqlList(OVERLAY_SOURCES))}) AND length(${column}) <= 200`;

// Stored overlay layers. Missing keys take defaults; app/lib/overlay-layers.ts validates the content.
type StoredLayers = Record<string, unknown>;

// `air` and `preview` use `{type, ref}`; sources use `ref` for a poll, topic, or card. No row means `auto`.
export const overlayState = sqliteTable(
  "overlay_state",
  {
    streamerId: text("streamer_id")
      .primaryKey()
      .references(() => streamers.id, { onDelete: "cascade" }),
    air: text("air", { mode: "json" })
      .$type<{ type: (typeof OVERLAY_SOURCES)[number]; ref: string | null }>()
      .notNull()
      .default({ type: "auto", ref: null }),
    preview: text("preview", { mode: "json" })
      .$type<{ type: (typeof OVERLAY_SOURCES)[number]; ref: string | null }>()
      .notNull()
      .default({ type: "auto", ref: null }),
    position: text("position", { enum: OVERLAY_POSITIONS }).notNull().default("lower"),
    size: text("size", { enum: OVERLAY_SIZES }).notNull().default("m"),
    instant: integer("instant", { mode: "boolean" }).notNull().default(false),
    showResults: integer("show_results", { mode: "boolean" }).notNull().default(true),
    message: text("message").notNull().default(""),
    messageStyle: text("message_style", { enum: OVERLAY_MESSAGE_STYLES }).notNull().default("info"),
    revision: integer("revision").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
    // Orientation and grid cells of the layers. `{}` reads as the defaults in app/lib/overlay-layers.ts.
    layers: text("layers", { mode: "json" }).$type<StoredLayers>().notNull().default({}),
    // Server time when the chat test ends; a past time means no test.
    chatTestUntil: integer("chat_test_until").notNull().default(0),
    // The seconds that the message banner stays on stream: 0, or 5 to 86400. 0: until the owner hides it. The API
    // validates the value (app/server/overlay.server.ts).
    messageHideS: integer("message_hide_s").notNull().default(0),
    // Server time when the message banner hides; 0 means no end.
    messageUntil: integer("message_until").notNull().default(0),
    // The last applied layer write of up to 8 editors: [random editor id, write number] pairs, the most recent
    // editor first (app/server/overlay.server.ts).
    layersWrites: text("layers_writes", { mode: "json" }).$type<[string, number][]>().notNull().default([]),
    // The saved layouts of each output and the layout on stream. `{}` reads as no layouts
    // (app/lib/overlay-layouts.ts validates the content).
    layouts: text("layouts").notNull().default("{}"),
  },
  (table) => [
    check("overlay_state_air_check", overlaySourceCheck(table.air)),
    check("overlay_state_preview_check", overlaySourceCheck(table.preview)),
    enumCheck("overlay_state_position_check", table.position, OVERLAY_POSITIONS),
    enumCheck("overlay_state_size_check", table.size, OVERLAY_SIZES),
    check("overlay_state_flags_check", sql`${table.instant} IN (0, 1) AND ${table.showResults} IN (0, 1)`),
    check("overlay_state_message_check", sql`length(${table.message}) <= 120`),
    enumCheck("overlay_state_message_style_check", table.messageStyle, OVERLAY_MESSAGE_STYLES),
    check(
      "overlay_state_layers_check",
      sql`json_valid(${table.layers}) AND json_type(${table.layers}) = 'object' AND length(${table.layers}) <= 4000`,
    ),
    check("overlay_state_chat_test_check", sql`${table.chatTestUntil} >= 0`),
    check(
      "overlay_state_layers_writes_check",
      sql`json_valid(${table.layersWrites}) AND json_type(${table.layersWrites}) = 'array' AND json_array_length(${table.layersWrites}) <= 8 AND length(${table.layersWrites}) <= 800`,
    ),
    check("overlay_state_revision_check", sql`${table.revision} >= 0`),
  ],
);

// Store only the overlay key's SHA-256 hash, never the key.
export const overlayKeys = sqliteTable(
  "overlay_keys",
  {
    streamerId: text("streamer_id")
      .primaryKey()
      .references(() => streamers.id, { onDelete: "cascade" }),
    keyHash: text("key_hash").notNull(),
    // The key, encrypted with a key of CHANNEL_TOKEN_KEYS, so the owner can see the link again. Null: not kept.
    keySealed: text("key_sealed"),
    // The id of the encryption key.
    keyId: text("key_id"),
    createdAt: integer("created_at").notNull(),
    // The output of the key above: `horizontal` or `vertical` (app/server/overlay-key.server.ts validates it).
    output: text("output").notNull().default("horizontal"),
    // The key of the other output, with the same parts. Null: the other output has no key.
    otherKeyHash: text("other_key_hash"),
    otherKeySealed: text("other_key_sealed"),
    otherKeyId: text("other_key_id"),
    otherCreatedAt: integer("other_created_at"),
  },
  (table) => [
    check("overlay_keys_hash_check", sql`length(${table.keyHash}) = 64 AND ${table.keyHash} NOT GLOB '*[^0-9a-f]*'`),
  ],
);

// The key of the private OBS dock of a page. It grants the live controls and nothing else, and it is separate from
// the overlay keys. Store only its SHA-256 hash: the dock link shows one time.
export const dockKeys = sqliteTable(
  "dock_keys",
  {
    streamerId: text("streamer_id")
      .primaryKey()
      .references(() => streamers.id, { onDelete: "cascade" }),
    keyHash: text("key_hash").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    check("dock_keys_hash_check", sql`length(${table.keyHash}) = 64 AND ${table.keyHash} NOT GLOB '*[^0-9a-f]*'`),
  ],
);

// Mash Battles use `choice` entries with 2-4 options and expose API kind `mash`. `entry_votes` stores viewer
// sides; `winner` is an index, -1 for draw, or null until finished.
export const entryMash = sqliteTable(
  "entry_mash",
  {
    entryId: text("entry_id")
      .primaryKey()
      .references(() => entries.id, { onDelete: "cascade" }),
    durationS: integer("duration_s").notNull(),
    phase: text("phase", { enum: MASH_PHASES }).notNull().default("setup"),
    startsAt: integer("starts_at"),
    endsAt: integer("ends_at"),
    winner: integer("winner"),
  },
  (table) => [
    check("entry_mash_duration_check", sql`${table.durationS} BETWEEN 10 AND 120`),
    enumCheck("entry_mash_phase_check", table.phase, MASH_PHASES),
    check("entry_mash_winner_check", sql`${table.winner} IS NULL OR ${table.winner} BETWEEN -1 AND 3`),
    check(
      "entry_mash_window_check",
      sql`${table.endsAt} IS NULL OR (${table.startsAt} IS NOT NULL AND ${table.endsAt} > ${table.startsAt})`,
    ),
  ],
);

export const mashTaps = sqliteTable(
  "mash_taps",
  {
    entryId: text("entry_id")
      .notNull()
      .references(() => entries.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    side: integer("side").notNull(),
    taps: integer("taps").notNull().default(0),
    assistedTaps: integer("assisted_taps").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.entryId, table.userId] }),
    index("mash_taps_user_idx").on(table.userId),
    check("mash_taps_side_check", sql`${table.side} BETWEEN 0 AND 3`),
    check(
      "mash_taps_count_check",
      sql`${table.taps} >= 0 AND ${table.assistedTaps} >= 0 AND ${table.assistedTaps} <= ${table.taps}`,
    ),
  ],
);
// AI interest keys HMAC the IP and day; raw IPs are never stored and days cannot be linked. Cron prunes after
// 30 days. No account link or export/deletion.
export const aiInterest = sqliteTable(
  "ai_interest",
  {
    day: text("day").notNull(),
    ipHash: text("ip_hash").notNull(),
    value: integer("value").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.day, table.ipHash] }),
    check("ai_interest_day_check", sql`${table.day} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`),
    check("ai_interest_hash_check", sql`length(${table.ipHash}) BETWEEN 16 AND 128`),
    check("ai_interest_value_check", sql`${table.value} IN (-1, 1)`),
  ],
);

// Update UTC-day totals with each vote in one batch; read at most 31 rows. Cron prunes both tables to 30 days.
export const aiInterestDaily = sqliteTable(
  "ai_interest_daily",
  {
    day: text("day").primaryKey(),
    up: integer("up").notNull().default(0),
    down: integer("down").notNull().default(0),
  },
  (table) => [
    check("ai_interest_daily_day_check", sql`${table.day} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`),
    check("ai_interest_daily_count_check", sql`${table.up} >= 0 AND ${table.down} >= 0`),
  ],
);

// Anonymous UTC-day totals. No account, session, IP, URL, or user content.
export const conversionDaily = sqliteTable(
  "conversion_daily",
  {
    day: text("day").notNull(),
    event: text("event").notNull(),
    count: integer("count").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.day, table.event] }),
    check("conversion_daily_count_check", sql`${table.count} >= 0`),
  ],
);

// Random click receipts expire after one day; they cannot identify a visitor.
export const conversionClicks = sqliteTable(
  "conversion_clicks",
  {
    id: text("id").primaryKey(),
    event: text("event").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("conversion_clicks_created_idx").on(table.createdAt)],
);
