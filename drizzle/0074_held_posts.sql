-- AI review of posts (docs/moderation.md#ai-review): the posts that the check held for review, and for each
-- reviewer and page the newest held post that the reviewer saw in the notifications. New tables: no rows change.
CREATE TABLE `held_posts` (
	`id` text PRIMARY KEY NOT NULL,
	`streamer_id` text NOT NULL,
	`author_id` text NOT NULL,
	`kind` text NOT NULL,
	`entry_id` text,
	`comment_id` text,
	`payload` text NOT NULL,
	`flag` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`streamer_id`) REFERENCES `streamers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`author_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`entry_id`) REFERENCES `entries`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`comment_id`) REFERENCES `entry_comments`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "held_posts_kind_check" CHECK("held_posts"."kind" IN ('topic', 'poll', 'mash', 'comment', 'edit')),
	CONSTRAINT "held_posts_flag_check" CHECK("held_posts"."flag" IN ('violence', 'sexual', 'harassment', 'spam', 'self_harm')),
	CONSTRAINT "held_posts_target_check" CHECK(("held_posts"."kind" IN ('topic', 'poll', 'mash') AND "held_posts"."entry_id" IS NULL AND "held_posts"."comment_id" IS NULL)
        OR ("held_posts"."kind" = 'comment' AND "held_posts"."entry_id" IS NOT NULL AND "held_posts"."comment_id" IS NULL)
        OR ("held_posts"."kind" = 'edit' AND "held_posts"."entry_id" IS NOT NULL AND "held_posts"."comment_id" IS NOT NULL)),
	CONSTRAINT "held_posts_payload_check" CHECK(json_valid("held_posts"."payload") AND json_type("held_posts"."payload") = 'object' AND length("held_posts"."payload") <= 16384)
);
--> statement-breakpoint
CREATE INDEX `held_posts_streamer_idx` ON `held_posts` (`streamer_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `held_posts_author_idx` ON `held_posts` (`author_id`,`streamer_id`);--> statement-breakpoint
CREATE INDEX `held_posts_entry_idx` ON `held_posts` (`entry_id`);--> statement-breakpoint
CREATE INDEX `held_posts_comment_idx` ON `held_posts` (`comment_id`);--> statement-breakpoint
CREATE INDEX `held_posts_expiry_idx` ON `held_posts` (`created_at`);--> statement-breakpoint
CREATE TABLE `held_reads` (
	`user_id` text NOT NULL,
	`streamer_id` text NOT NULL,
	`read_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `streamer_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`streamer_id`) REFERENCES `streamers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `held_reads_streamer_idx` ON `held_reads` (`streamer_id`);