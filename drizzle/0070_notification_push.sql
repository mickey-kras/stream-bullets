-- Browser push notifications (#958). `notification_preferences` is made again with its rows, as in 0068: no table
-- refers to it and it has no trigger, so the foreign keys stay on. The copy reads only the columns of the old table:
-- push of each kind starts off.
CREATE TABLE `push_subscriptions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`endpoint` text NOT NULL,
	`p256dh` text NOT NULL,
	`auth` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "push_subscriptions_endpoint_check" CHECK(length("push_subscriptions"."endpoint") BETWEEN 9 AND 1024),
	CONSTRAINT "push_subscriptions_keys_check" CHECK(length("push_subscriptions"."p256dh")=87 AND length("push_subscriptions"."auth")=22)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `push_subscriptions_endpoint_idx` ON `push_subscriptions` (`endpoint`);--> statement-breakpoint
CREATE INDEX `push_subscriptions_user_idx` ON `push_subscriptions` (`user_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `__new_notification_preferences` (
	`user_id` text PRIMARY KEY NOT NULL,
	`replies` integer DEFAULT 1 NOT NULL,
	`mentions` integer DEFAULT 1 NOT NULL,
	`topics` integer DEFAULT 1 NOT NULL,
	`polls` integer DEFAULT 1 NOT NULL,
	`comments` integer DEFAULT 1 NOT NULL,
	`poll_closed` integer DEFAULT 1 NOT NULL,
	`polls_checked_at` integer,
	`push_replies` integer DEFAULT 0 NOT NULL,
	`push_mentions` integer DEFAULT 0 NOT NULL,
	`push_topics` integer DEFAULT 0 NOT NULL,
	`push_polls` integer DEFAULT 0 NOT NULL,
	`push_comments` integer DEFAULT 0 NOT NULL,
	`push_poll_closed` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "notification_preferences_replies_check" CHECK("__new_notification_preferences"."replies" IN (0,1)),
	CONSTRAINT "notification_preferences_mentions_check" CHECK("__new_notification_preferences"."mentions" IN (0,1)),
	CONSTRAINT "notification_preferences_topics_check" CHECK("__new_notification_preferences"."topics" IN (0,1)),
	CONSTRAINT "notification_preferences_polls_check" CHECK("__new_notification_preferences"."polls" IN (0,1)),
	CONSTRAINT "notification_preferences_comments_check" CHECK("__new_notification_preferences"."comments" IN (0,1)),
	CONSTRAINT "notification_preferences_poll_closed_check" CHECK("__new_notification_preferences"."poll_closed" IN (0,1)),
	CONSTRAINT "notification_preferences_push_check" CHECK("__new_notification_preferences"."push_replies" IN (0,1) AND "__new_notification_preferences"."push_mentions" IN (0,1) AND "__new_notification_preferences"."push_topics" IN (0,1)
        AND "__new_notification_preferences"."push_polls" IN (0,1) AND "__new_notification_preferences"."push_comments" IN (0,1) AND "__new_notification_preferences"."push_poll_closed" IN (0,1))
);
--> statement-breakpoint
INSERT INTO `__new_notification_preferences`("user_id", "replies", "mentions", "topics", "polls", "comments", "poll_closed", "polls_checked_at") SELECT "user_id", "replies", "mentions", "topics", "polls", "comments", "poll_closed", "polls_checked_at" FROM `notification_preferences`;--> statement-breakpoint
DROP TABLE `notification_preferences`;--> statement-breakpoint
ALTER TABLE `__new_notification_preferences` RENAME TO `notification_preferences`;