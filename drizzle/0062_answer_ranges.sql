CREATE TABLE `answer_range_links` (
	`range_id` text NOT NULL,
	`platform` text NOT NULL,
	`url` text NOT NULL,
	`stream_started_at` integer NOT NULL,
	`offset_s` integer NOT NULL,
	`end_offset_s` integer,
	`external_id` text,
	PRIMARY KEY(`range_id`, `platform`),
	FOREIGN KEY (`range_id`) REFERENCES `answer_ranges`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "answer_range_links_platform_check" CHECK("answer_range_links"."platform" IN ('twitch', 'youtube', 'kick', 'tiktok', 'other')),
	CONSTRAINT "answer_range_links_url_check" CHECK("answer_range_links"."url" LIKE 'https://_%' AND length("answer_range_links"."url") <= 500),
	CONSTRAINT "answer_range_links_offset_check" CHECK("answer_range_links"."offset_s" BETWEEN 0 AND 172800),
	CONSTRAINT "answer_range_links_end_offset_check" CHECK("answer_range_links"."end_offset_s" IS NULL OR "answer_range_links"."end_offset_s" BETWEEN "answer_range_links"."offset_s" AND 172800),
	CONSTRAINT "answer_range_links_external_check" CHECK("answer_range_links"."external_id" IS NULL OR length("answer_range_links"."external_id") BETWEEN 1 AND 256)
);
--> statement-breakpoint
CREATE TABLE `answer_ranges` (
	`id` text PRIMARY KEY NOT NULL,
	`streamer_id` text NOT NULL,
	`entry_id` text NOT NULL,
	`comment_id` text,
	`source` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`ended_by` text,
	`session_id` text,
	`event_id` text,
	`title` text,
	`started_by` text,
	FOREIGN KEY (`streamer_id`) REFERENCES `streamers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`entry_id`) REFERENCES `entries`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`comment_id`) REFERENCES `entry_comments`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `stream_sessions`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`event_id`) REFERENCES `stream_events`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`started_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "answer_ranges_source_check" CHECK("answer_ranges"."source" IN ('auto', 'manual')),
	CONSTRAINT "answer_ranges_end_check" CHECK(("answer_ranges"."ended_at" IS NULL AND "answer_ranges"."ended_by" IS NULL) OR ("answer_ranges"."ended_at" IS NOT NULL AND "answer_ranges"."ended_by" IS NOT NULL AND "answer_ranges"."ended_at" >= "answer_ranges"."started_at" AND "answer_ranges"."ended_by" IN ('next', 'topic', 'off', 'stream', 'manual', 'removed', 'lost'))),
	CONSTRAINT "answer_ranges_title_check" CHECK("answer_ranges"."title" IS NULL OR length("answer_ranges"."title") BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE INDEX `answer_ranges_entry_idx` ON `answer_ranges` (`entry_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `answer_ranges_comment_idx` ON `answer_ranges` (`comment_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `answer_ranges_session_idx` ON `answer_ranges` (`session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `answer_ranges_open_topic_idx` ON `answer_ranges` (`streamer_id`) WHERE "answer_ranges"."ended_at" IS NULL AND "answer_ranges"."source" = 'auto' AND "answer_ranges"."comment_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `answer_ranges_open_comment_idx` ON `answer_ranges` (`streamer_id`) WHERE "answer_ranges"."ended_at" IS NULL AND "answer_ranges"."source" = 'auto' AND "answer_ranges"."comment_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `answer_ranges_open_manual_idx` ON `answer_ranges` (`comment_id`) WHERE "answer_ranges"."ended_at" IS NULL AND "answer_ranges"."source" = 'manual';--> statement-breakpoint
-- Each "Answered" mark becomes one manual range with the ID of its comment, and one link when it has a stream.
-- `comment_answers` stays for now, but nothing reads or writes it: a later migration drops it.
INSERT INTO `answer_ranges` (`id`,`streamer_id`,`entry_id`,`comment_id`,`source`,`started_at`,`ended_at`,`ended_by`,`event_id`,`title`,`started_by`)
SELECT a.`comment_id`, a.`streamer_id`, c.`entry_id`, a.`comment_id`, 'manual', a.`marked_at`, a.`ended_at`,
  CASE WHEN a.`ended_at` IS NULL THEN NULL ELSE 'manual' END, a.`event_id`,
  CASE WHEN length(a.`title`) BETWEEN 1 AND 100 THEN a.`title` END, a.`marked_by`
FROM `comment_answers` a JOIN `entry_comments` c ON c.`id` = a.`comment_id`;--> statement-breakpoint
INSERT INTO `answer_range_links` (`range_id`,`platform`,`url`,`stream_started_at`,`offset_s`,`end_offset_s`)
SELECT a.`comment_id`, a.`platform`, a.`url`, a.`started_at`, a.`offset_s`, a.`end_offset_s`
FROM `comment_answers` a WHERE a.`platform` IS NOT NULL;
