-- The event that opened a group (#958): it gets the push of the group. Older groups keep NULL and send no push.
ALTER TABLE `notification_groups` ADD `opener_id` text;