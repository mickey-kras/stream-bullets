import { sql } from "drizzle-orm";
import { check, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { streamers } from "./schema";

/**
 * The chatbot settings of a page (app/lib/chat-bot.ts validates the content, docs/chat-bot.md). No row means the
 * defaults: posting off on each platform.
 */
export const chatBotSettings = sqliteTable(
  "chat_bot_settings",
  {
    streamerId: text("streamer_id")
      .primaryKey()
      .references(() => streamers.id, { onDelete: "cascade" }),
    settings: text("settings").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    check(
      "chat_bot_settings_settings_check",
      sql`json_valid(${table.settings}) AND json_type(${table.settings}) = 'object' AND length(${table.settings}) <= 4000`,
    ),
  ],
);
