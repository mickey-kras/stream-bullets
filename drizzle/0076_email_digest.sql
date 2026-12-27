CREATE TABLE `notification_emails` (
	`user_id` text PRIMARY KEY NOT NULL,
	`replies` integer DEFAULT 0 NOT NULL,
	`mentions` integer DEFAULT 0 NOT NULL,
	`topics` integer DEFAULT 0 NOT NULL,
	`polls` integer DEFAULT 0 NOT NULL,
	`comments` integer DEFAULT 0 NOT NULL,
	`poll_closed` integer DEFAULT 0 NOT NULL,
	`daily` integer DEFAULT 0 NOT NULL,
	`token` text NOT NULL,
	`covered_at` integer NOT NULL,
	`sent_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "notification_emails_switches_check" CHECK("notification_emails"."replies" IN (0,1) AND "notification_emails"."mentions" IN (0,1) AND "notification_emails"."topics" IN (0,1)
        AND "notification_emails"."polls" IN (0,1) AND "notification_emails"."comments" IN (0,1) AND "notification_emails"."poll_closed" IN (0,1)),
	CONSTRAINT "notification_emails_daily_check" CHECK("notification_emails"."daily" IN (0,1)),
	CONSTRAINT "notification_emails_token_check" CHECK(length("notification_emails"."token")=64)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notification_emails_token_idx` ON `notification_emails` (`token`);