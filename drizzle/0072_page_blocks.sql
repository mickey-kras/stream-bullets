-- Page blocks, account restrictions, and report translations (docs/moderation.md). SQLite cannot change a CHECK in
-- place, so `moderation_actions` is made again with its rows to add the target kind `user`. No table refers to it and
-- it has no trigger; it refers only to `user`, so the foreign keys stay on.
CREATE TABLE `account_restrictions` (
	`user_id` text PRIMARY KEY NOT NULL,
	`reason` text NOT NULL,
	`created_at` integer NOT NULL,
	`created_by` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "account_restrictions_reason_check" CHECK(length("account_restrictions"."reason") BETWEEN 1 AND 40)
);
--> statement-breakpoint
CREATE INDEX `account_restrictions_created_by_idx` ON `account_restrictions` (`created_by`);--> statement-breakpoint
CREATE TABLE `page_blocks` (
	`streamer_id` text NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`created_by` text,
	`reason` text DEFAULT '' NOT NULL,
	`source` text NOT NULL,
	PRIMARY KEY(`streamer_id`, `user_id`),
	FOREIGN KEY (`streamer_id`) REFERENCES `streamers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "page_blocks_source_check" CHECK("page_blocks"."source" IN ('page', 'report')),
	CONSTRAINT "page_blocks_reason_check" CHECK(length("page_blocks"."reason") <= 500)
);
--> statement-breakpoint
CREATE INDEX `page_blocks_user_idx` ON `page_blocks` (`user_id`);--> statement-breakpoint
CREATE INDEX `page_blocks_created_by_idx` ON `page_blocks` (`created_by`);--> statement-breakpoint
CREATE TABLE `report_translations` (
	`source_hash` text NOT NULL,
	`locale` text NOT NULL,
	`author_id` text,
	`text` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`source_hash`, `locale`),
	FOREIGN KEY (`author_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `report_translations_author_idx` ON `report_translations` (`author_id`);--> statement-breakpoint
CREATE INDEX `report_translations_created_idx` ON `report_translations` (`created_at`);--> statement-breakpoint
CREATE TABLE `__new_moderation_actions` (
	`id` text PRIMARY KEY NOT NULL,
	`target_kind` text NOT NULL,
	`target_id` text NOT NULL,
	`streamer_id` text,
	`action` text NOT NULL,
	`reason` text DEFAULT '' NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`notify_owner` integer DEFAULT false NOT NULL,
	`actor_id` text,
	`metadata` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`actor_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "moderation_actions_target_kind_check" CHECK("__new_moderation_actions"."target_kind" IN ('streamer', 'report', 'entry', 'passkey', 'admin_session', 'user')),
	CONSTRAINT "moderation_actions_action_check" CHECK(length("__new_moderation_actions"."action") BETWEEN 1 AND 40),
	CONSTRAINT "moderation_actions_reason_check" CHECK(length("__new_moderation_actions"."reason") <= 500),
	CONSTRAINT "moderation_actions_note_check" CHECK(length("__new_moderation_actions"."note") <= 1000),
	CONSTRAINT "moderation_actions_notify_check" CHECK("__new_moderation_actions"."notify_owner" IN (0, 1)),
	CONSTRAINT "moderation_actions_metadata_check" CHECK("__new_moderation_actions"."metadata" IS NULL OR (json_valid("__new_moderation_actions"."metadata") AND length("__new_moderation_actions"."metadata") <= 4096))
);
--> statement-breakpoint
INSERT INTO `__new_moderation_actions`("id", "target_kind", "target_id", "streamer_id", "action", "reason", "note", "notify_owner", "actor_id", "metadata", "created_at") SELECT "id", "target_kind", "target_id", "streamer_id", "action", "reason", "note", "notify_owner", "actor_id", "metadata", "created_at" FROM `moderation_actions`;--> statement-breakpoint
DROP TABLE `moderation_actions`;--> statement-breakpoint
ALTER TABLE `__new_moderation_actions` RENAME TO `moderation_actions`;--> statement-breakpoint
CREATE INDEX `moderation_actions_streamer_idx` ON `moderation_actions` (`streamer_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `moderation_actions_actor_idx` ON `moderation_actions` (`actor_id`);