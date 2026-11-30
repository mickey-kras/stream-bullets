-- The chatbot settings hold custom commands and timers (docs/chat-bot.md#storage), so their text can be 16,000
-- characters. SQLite cannot change a CHECK, so the table is made again with its rows. No table refers to it and it
-- has no trigger; it refers only to `streamers`, so the foreign keys stay on.
CREATE TABLE `__new_chat_bot_settings` (
	`streamer_id` text PRIMARY KEY NOT NULL,
	`settings` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`streamer_id`) REFERENCES `streamers`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "chat_bot_settings_settings_check" CHECK(json_valid("__new_chat_bot_settings"."settings") AND json_type("__new_chat_bot_settings"."settings") = 'object' AND length("__new_chat_bot_settings"."settings") <= 16000)
);
--> statement-breakpoint
INSERT INTO `__new_chat_bot_settings`("streamer_id", "settings", "updated_at") SELECT "streamer_id", "settings", "updated_at" FROM `chat_bot_settings`;--> statement-breakpoint
DROP TABLE `chat_bot_settings`;--> statement-breakpoint
ALTER TABLE `__new_chat_bot_settings` RENAME TO `chat_bot_settings`;
