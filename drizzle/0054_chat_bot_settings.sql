-- The chatbot settings of a page (docs/chat-bot.md). No row means the defaults: posting off on each platform.
CREATE TABLE `chat_bot_settings` (
	`streamer_id` text PRIMARY KEY NOT NULL,
	`settings` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`streamer_id`) REFERENCES `streamers`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "chat_bot_settings_settings_check" CHECK(json_valid("chat_bot_settings"."settings") AND json_type("chat_bot_settings"."settings") = 'object' AND length("chat_bot_settings"."settings") <= 4000)
);
