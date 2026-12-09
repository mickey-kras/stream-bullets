-- Adds Instagram to the platforms of `channel_connections`, and the nullable `grant_id` (the Meta user of an
-- Instagram connection). SQLite cannot change a CHECK in place, so this rebuilds the table. `channel_tokens` refers
-- to it with ON DELETE CASCADE, and D1 keeps foreign keys on in a migration: the drop deletes every token row. So
-- both tables are copied out first, and the rows go back in, the connections before their tokens. All rows,
-- columns, indexes and other checks stay; `grant_id` starts null. No other table refers to `channel_connections`,
-- and it has no trigger. `stream_event_sources` keeps its own list: Instagram has no schedule.
CREATE TABLE `channel_connections_0069` AS SELECT * FROM `channel_connections`;--> statement-breakpoint
CREATE TABLE `channel_tokens_0069` AS SELECT * FROM `channel_tokens`;--> statement-breakpoint
DROP TABLE `channel_connections`;--> statement-breakpoint
CREATE TABLE `channel_connections` (
	`id` text PRIMARY KEY NOT NULL,
	`streamer_id` text NOT NULL,
	`platform` text NOT NULL,
	`external_id` text NOT NULL,
	`display_name` text NOT NULL,
	`scopes` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`status_code` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`data_read_at` integer DEFAULT 0 NOT NULL,
	`last_event_at` integer,
	`support_events` integer DEFAULT false NOT NULL,
	`grant_id` text,
	FOREIGN KEY (`streamer_id`) REFERENCES `streamers`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "channel_connections_platform_check" CHECK("channel_connections"."platform" IN ('twitch', 'youtube', 'kick', 'instagram')),
	CONSTRAINT "channel_connections_status_check" CHECK("channel_connections"."status" IN ('active', 'needs_reauth', 'error')),
	CONSTRAINT "channel_connections_external_check" CHECK(length("channel_connections"."external_id") BETWEEN 1 AND 64),
	CONSTRAINT "channel_connections_name_check" CHECK(length("channel_connections"."display_name") BETWEEN 1 AND 100),
	CONSTRAINT "channel_connections_code_check" CHECK("channel_connections"."status_code" IS NULL OR length("channel_connections"."status_code") <= 40),
	CONSTRAINT "channel_connections_support_check" CHECK("channel_connections"."support_events" IN (0, 1)),
	CONSTRAINT "channel_connections_grant_check" CHECK("channel_connections"."grant_id" IS NULL OR length("channel_connections"."grant_id") BETWEEN 1 AND 64)
);
--> statement-breakpoint
INSERT INTO `channel_connections`("id", "streamer_id", "platform", "external_id", "display_name", "scopes", "status", "status_code", "created_at", "updated_at", "data_read_at", "last_event_at", "support_events") SELECT "id", "streamer_id", "platform", "external_id", "display_name", "scopes", "status", "status_code", "created_at", "updated_at", "data_read_at", "last_event_at", "support_events" FROM `channel_connections_0069`;--> statement-breakpoint
CREATE UNIQUE INDEX `channel_connections_streamer_platform_idx` ON `channel_connections` (`streamer_id`,`platform`);--> statement-breakpoint
CREATE UNIQUE INDEX `channel_connections_platform_external_idx` ON `channel_connections` (`platform`,`external_id`);--> statement-breakpoint
INSERT INTO `channel_tokens`("connection_id", "key_id", "access_token", "refresh_token", "expires_at", "updated_at") SELECT "connection_id", "key_id", "access_token", "refresh_token", "expires_at", "updated_at" FROM `channel_tokens_0069`;--> statement-breakpoint
DROP TABLE `channel_tokens_0069`;--> statement-breakpoint
DROP TABLE `channel_connections_0069`;
