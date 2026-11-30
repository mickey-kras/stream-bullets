-- "Start replying" and "End replying" replace the one "Answered" mark (#984). `marked_at` is the start and the new
-- `ended_at` the end. With a stream, `offset_s` is the time code of the start and the new `end_offset_s` that of
-- the end. A mark from before is complete: its end is its start, without an end time code.
-- The start is exact now, so the lead of the time code goes with its table `answer_settings`.
-- ADD COLUMN keeps the table, so no mark goes with a rebuild.
ALTER TABLE `comment_answers` ADD `ended_at` integer CONSTRAINT "comment_answers_end_check" CHECK("ended_at" IS NULL OR "ended_at" >= "marked_at");--> statement-breakpoint
ALTER TABLE `comment_answers` ADD `end_offset_s` integer CONSTRAINT "comment_answers_end_offset_check" CHECK("end_offset_s" IS NULL OR ("ended_at" IS NOT NULL AND "offset_s" IS NOT NULL
        AND "end_offset_s" BETWEEN "offset_s" AND 172800));--> statement-breakpoint
UPDATE `comment_answers` SET `ended_at` = `marked_at`;--> statement-breakpoint
DROP TABLE `answer_settings`;
