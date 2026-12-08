-- Grouped notifications (#958). SQLite cannot add a CHECK to a column in place, so `notification_preferences` is made
-- again with its rows. No table refers to it and it has no trigger; it refers only to `user`, so the foreign keys stay
-- on. The copy reads only the columns of the old table: the new kinds start on and no poll is checked yet.
CREATE TABLE `notification_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`streamer_id` text NOT NULL,
	`target_id` text NOT NULL,
	`entry_id` text,
	`first_at` integer NOT NULL,
	`last_at` integer NOT NULL,
	`read` integer DEFAULT 0 NOT NULL,
	`closed` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`streamer_id`) REFERENCES `streamers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`entry_id`) REFERENCES `entries`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "notification_groups_kind_check" CHECK("notification_groups"."kind" IN ('topic', 'poll', 'comment', 'poll_closed')),
	CONSTRAINT "notification_groups_read_check" CHECK("notification_groups"."read" IN (0,1)),
	CONSTRAINT "notification_groups_closed_check" CHECK("notification_groups"."closed" IN (0,1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notification_groups_open_idx` ON `notification_groups` (`user_id`,`kind`,`target_id`) WHERE "notification_groups"."closed" = 0;--> statement-breakpoint
CREATE INDEX `notification_groups_inbox_idx` ON `notification_groups` (`user_id`,`last_at`,`id`);--> statement-breakpoint
CREATE INDEX `notification_groups_target_idx` ON `notification_groups` (`user_id`,`kind`,`target_id`);--> statement-breakpoint
CREATE INDEX `notification_groups_entry_idx` ON `notification_groups` (`entry_id`);--> statement-breakpoint
CREATE INDEX `notification_groups_streamer_idx` ON `notification_groups` (`streamer_id`);--> statement-breakpoint
CREATE INDEX `notification_groups_expiry_idx` ON `notification_groups` (`last_at`);--> statement-breakpoint
CREATE TABLE `notification_group_entries` (
	`group_id` text NOT NULL,
	`entry_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`group_id`, `entry_id`),
	FOREIGN KEY (`group_id`) REFERENCES `notification_groups`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`entry_id`) REFERENCES `entries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `notification_group_entries_entry_idx` ON `notification_group_entries` (`entry_id`);--> statement-breakpoint
CREATE INDEX `notification_group_entries_expiry_idx` ON `notification_group_entries` (`created_at`);--> statement-breakpoint
CREATE TABLE `notification_group_comments` (
	`group_id` text NOT NULL,
	`comment_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`group_id`, `comment_id`),
	FOREIGN KEY (`group_id`) REFERENCES `notification_groups`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`comment_id`) REFERENCES `entry_comments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `notification_group_comments_comment_idx` ON `notification_group_comments` (`comment_id`);--> statement-breakpoint
CREATE INDEX `notification_group_comments_expiry_idx` ON `notification_group_comments` (`created_at`);--> statement-breakpoint
CREATE TABLE `__new_notification_preferences` (
	`user_id` text PRIMARY KEY NOT NULL,
	`replies` integer DEFAULT 1 NOT NULL,
	`mentions` integer DEFAULT 1 NOT NULL,
	`topics` integer DEFAULT 1 NOT NULL,
	`polls` integer DEFAULT 1 NOT NULL,
	`comments` integer DEFAULT 1 NOT NULL,
	`poll_closed` integer DEFAULT 1 NOT NULL,
	`polls_checked_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "notification_preferences_replies_check" CHECK("__new_notification_preferences"."replies" IN (0,1)),
	CONSTRAINT "notification_preferences_mentions_check" CHECK("__new_notification_preferences"."mentions" IN (0,1)),
	CONSTRAINT "notification_preferences_topics_check" CHECK("__new_notification_preferences"."topics" IN (0,1)),
	CONSTRAINT "notification_preferences_polls_check" CHECK("__new_notification_preferences"."polls" IN (0,1)),
	CONSTRAINT "notification_preferences_comments_check" CHECK("__new_notification_preferences"."comments" IN (0,1)),
	CONSTRAINT "notification_preferences_poll_closed_check" CHECK("__new_notification_preferences"."poll_closed" IN (0,1))
);
--> statement-breakpoint
INSERT INTO `__new_notification_preferences`("user_id", "replies", "mentions") SELECT "user_id", "replies", "mentions" FROM `notification_preferences`;--> statement-breakpoint
DROP TABLE `notification_preferences`;--> statement-breakpoint
ALTER TABLE `__new_notification_preferences` RENAME TO `notification_preferences`;