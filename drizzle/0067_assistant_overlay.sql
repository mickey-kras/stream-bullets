-- Overlay tools of the assistants (docs/assistant-integration.md). An overlay change has no topic, so `entry_id` of
-- the audit rows can be null. SQLite cannot drop a NOT NULL, so the table is made again with its rows. No table refers
-- to it and it has no trigger; it refers only to `user`, so the foreign keys stay on.
CREATE TABLE `assistant_overlay_restores` (
	`user_id` text NOT NULL,
	`client_id` text NOT NULL,
	`streamer_id` text NOT NULL,
	`layers` text NOT NULL,
	`layouts` text NOT NULL,
	`revision` integer NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `client_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `__new_assistant_actions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`client_id` text NOT NULL,
	`tool` text NOT NULL,
	`call_key` text NOT NULL,
	`entry_id` text,
	`comment_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_assistant_actions`("id", "user_id", "client_id", "tool", "call_key", "entry_id", "comment_id", "created_at") SELECT "id", "user_id", "client_id", "tool", "call_key", "entry_id", "comment_id", "created_at" FROM `assistant_actions`;--> statement-breakpoint
DROP TABLE `assistant_actions`;--> statement-breakpoint
ALTER TABLE `__new_assistant_actions` RENAME TO `assistant_actions`;--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_actions_call_idx` ON `assistant_actions` (`user_id`,`client_id`,`call_key`);