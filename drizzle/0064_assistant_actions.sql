CREATE TABLE `assistant_actions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`client_id` text NOT NULL,
	`tool` text NOT NULL,
	`call_key` text NOT NULL,
	`entry_id` text NOT NULL,
	`comment_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_actions_call_idx` ON `assistant_actions` (`user_id`,`client_id`,`call_key`);