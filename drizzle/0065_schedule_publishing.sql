CREATE TABLE `schedule_publish_settings` (
	`streamer_id` text PRIMARY KEY NOT NULL,
	`twitch` integer DEFAULT false NOT NULL,
	`youtube` integer DEFAULT false NOT NULL,
	`youtube_game_text` integer DEFAULT true NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`streamer_id`) REFERENCES `streamers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `stream_event_games` (
	`event_id` text PRIMARY KEY NOT NULL,
	`game_id` text NOT NULL,
	`game_name` text NOT NULL,
	FOREIGN KEY (`event_id`) REFERENCES `stream_events`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "stream_event_games_id_check" CHECK(length("stream_event_games"."game_id") BETWEEN 1 AND 32),
	CONSTRAINT "stream_event_games_name_check" CHECK(length("stream_event_games"."game_name") BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE TABLE `stream_event_publications` (
	`event_id` text NOT NULL,
	`streamer_id` text NOT NULL,
	`platform` text NOT NULL,
	`external_id` text,
	`url` text,
	`state` text NOT NULL,
	`failure` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`event_id`, `platform`),
	FOREIGN KEY (`event_id`) REFERENCES `stream_events`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`streamer_id`) REFERENCES `streamers`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "stream_event_publications_platform_check" CHECK("stream_event_publications"."platform" IN ('twitch', 'youtube')),
	CONSTRAINT "stream_event_publications_state_check" CHECK("stream_event_publications"."state" IN ('published', 'cancelled', 'failed')),
	CONSTRAINT "stream_event_publications_failure_check" CHECK("stream_event_publications"."failure" IS NULL OR "stream_event_publications"."failure" IN ('reconnect', 'refused', 'rejected', 'quota', 'gone', 'failed', 'unavailable')),
	CONSTRAINT "stream_event_publications_external_check" CHECK("stream_event_publications"."external_id" IS NULL OR length("stream_event_publications"."external_id") BETWEEN 1 AND 256),
	CONSTRAINT "stream_event_publications_url_check" CHECK("stream_event_publications"."url" IS NULL OR ("stream_event_publications"."url" LIKE 'https://_%' AND length("stream_event_publications"."url") <= 500))
);
--> statement-breakpoint
CREATE INDEX `stream_event_publications_streamer_idx` ON `stream_event_publications` (`streamer_id`);