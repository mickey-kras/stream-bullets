-- The time of each stream report that its owner deleted, without its counts (docs/stream-reports.md). The hourly
-- job makes no report of a scheduled stream in that time again, and deletes a row 3 days after its end.
CREATE TABLE `stream_report_deletions` (
	`streamer_id` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer NOT NULL,
	PRIMARY KEY(`streamer_id`, `started_at`, `ended_at`),
	FOREIGN KEY (`streamer_id`) REFERENCES `streamers`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "stream_report_deletions_time_check" CHECK("stream_report_deletions"."ended_at" >= "stream_report_deletions"."started_at")
);
--> statement-breakpoint
CREATE INDEX `stream_report_deletions_end_idx` ON `stream_report_deletions` (`ended_at`);