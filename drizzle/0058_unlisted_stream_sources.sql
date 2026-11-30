ALTER TABLE `stream_event_sources` ADD `unlisted` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- The privacy of a YouTube broadcast read before this migration is not known. It counts as unlisted, so its title stays
-- out of AI translation; the next schedule read sets the real value for each broadcast that is still upcoming.
UPDATE `stream_event_sources` SET `unlisted` = 1 WHERE `platform` = 'youtube';
