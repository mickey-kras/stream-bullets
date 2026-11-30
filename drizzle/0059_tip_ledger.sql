-- Tip connections and the tip ledger of direct tips (docs/tip-services.md).
CREATE TABLE `tip_connections` (
	`streamer_id` text NOT NULL,
	`service` text NOT NULL,
	`key_hash` text NOT NULL,
	`secret_sealed` text,
	`secret_key_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`streamer_id`, `service`),
	FOREIGN KEY (`streamer_id`) REFERENCES `streamers`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "tip_connections_service_check" CHECK("tip_connections"."service" IN ('kofi', 'bmc')),
	CONSTRAINT "tip_connections_key_check" CHECK(length("tip_connections"."key_hash") = 64),
	CONSTRAINT "tip_connections_secret_check" CHECK(("tip_connections"."secret_sealed" IS NULL) = ("tip_connections"."secret_key_id" IS NULL) AND length("tip_connections"."secret_sealed") <= 1000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tip_connections_key_idx` ON `tip_connections` (`key_hash`);--> statement-breakpoint
CREATE TABLE `tip_ledger` (
	`streamer_id` text NOT NULL,
	`service` text NOT NULL,
	`external_id` text NOT NULL,
	`kind` text NOT NULL,
	`amount` integer NOT NULL,
	`currency` text NOT NULL,
	`fee` integer,
	`supporter_name` text,
	`message` text,
	`occurred_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`delivered_at` integer,
	`attempted_at` integer,
	PRIMARY KEY(`streamer_id`, `service`, `external_id`, `kind`),
	FOREIGN KEY (`streamer_id`) REFERENCES `streamers`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "tip_ledger_service_check" CHECK("tip_ledger"."service" IN ('kofi', 'bmc')),
	CONSTRAINT "tip_ledger_kind_check" CHECK("tip_ledger"."kind" IN ('tip', 'refund')),
	CONSTRAINT "tip_ledger_external_check" CHECK(length("tip_ledger"."external_id") BETWEEN 1 AND 64),
	CONSTRAINT "tip_ledger_amount_check" CHECK("tip_ledger"."amount" > 0),
	CONSTRAINT "tip_ledger_currency_check" CHECK("tip_ledger"."currency" GLOB '[A-Z][A-Z][A-Z]'),
	CONSTRAINT "tip_ledger_fee_check" CHECK("tip_ledger"."fee" IS NULL OR "tip_ledger"."fee" >= 0),
	CONSTRAINT "tip_ledger_name_check" CHECK("tip_ledger"."supporter_name" IS NULL OR length("tip_ledger"."supporter_name") BETWEEN 1 AND 100),
	CONSTRAINT "tip_ledger_message_check" CHECK("tip_ledger"."message" IS NULL OR length("tip_ledger"."message") BETWEEN 1 AND 500)
);
--> statement-breakpoint
CREATE INDEX `tip_ledger_undelivered_idx` ON `tip_ledger` (`created_at`) WHERE "tip_ledger"."delivered_at" IS NULL AND "tip_ledger"."kind" = 'tip';--> statement-breakpoint
CREATE INDEX `tip_ledger_message_idx` ON `tip_ledger` (`created_at`) WHERE "tip_ledger"."message" IS NOT NULL;