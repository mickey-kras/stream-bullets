CREATE TABLE `chat_violations` (
	`id` text PRIMARY KEY NOT NULL,
	`streamer_id` text NOT NULL,
	`platform` text NOT NULL,
	`platform_user_id` text NOT NULL,
	`display_name` text NOT NULL,
	`message_id` text,
	`category` text,
	`decision` text NOT NULL,
	`duration_sec` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`streamer_id`) REFERENCES `streamers`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "chat_violations_platform_check" CHECK("chat_violations"."platform" IN ('twitch', 'youtube', 'kick', 'instagram')),
	CONSTRAINT "chat_violations_decision_check" CHECK("chat_violations"."decision" IN ('hidden', 'timeout', 'released', 'banned')),
	CONSTRAINT "chat_violations_category_check" CHECK(("chat_violations"."decision" = 'banned' AND "chat_violations"."category" IS NULL) OR ("chat_violations"."decision" <> 'banned' AND "chat_violations"."category" IS NOT NULL AND "chat_violations"."category" IN ('violence', 'sexual', 'harassment', 'self_harm', 'spam'))),
	CONSTRAINT "chat_violations_user_check" CHECK(length("chat_violations"."platform_user_id") BETWEEN 1 AND 128),
	CONSTRAINT "chat_violations_name_check" CHECK(length("chat_violations"."display_name") <= 100),
	CONSTRAINT "chat_violations_message_check" CHECK("chat_violations"."message_id" IS NULL OR length("chat_violations"."message_id") BETWEEN 1 AND 128),
	CONSTRAINT "chat_violations_duration_check" CHECK("chat_violations"."duration_sec" IS NULL OR "chat_violations"."duration_sec" BETWEEN 1 AND 1209600)
);
--> statement-breakpoint
CREATE INDEX `chat_violations_chatter_idx` ON `chat_violations` (`streamer_id`,`platform`,`platform_user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `chat_violations_streamer_idx` ON `chat_violations` (`streamer_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `chat_violations_message_idx` ON `chat_violations` (`streamer_id`,`platform`,`message_id`);--> statement-breakpoint
CREATE INDEX `chat_violations_expiry_idx` ON `chat_violations` (`created_at`);