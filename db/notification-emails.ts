import { sql } from "drizzle-orm";
import { check, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { user } from "./auth-schema";

// One switch for each kind of notification.
export function kindSwitches(value: 0 | 1) {
  return {
    replies: integer("replies").notNull().default(value),
    mentions: integer("mentions").notNull().default(value),
    topics: integer("topics").notNull().default(value),
    polls: integer("polls").notNull().default(value),
    comments: integer("comments").notNull().default(value),
    pollClosed: integer("poll_closed").notNull().default(value),
  };
}

// The email digest of an account (app/server/email-digest.server.ts). No row or no switch: no email. The digest covers
// the events after `covered_at`. `token` is the secret of the link that stops the email without a sign-in.
export const notificationEmails = sqliteTable(
  "notification_emails",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    ...kindSwitches(0),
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
