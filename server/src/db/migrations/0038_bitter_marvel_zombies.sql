CREATE TABLE `translation_cache` (
	`key` text PRIMARY KEY NOT NULL,
	`translation` text NOT NULL,
	`engine` text NOT NULL,
	`created_at` text DEFAULT (datetime('now')) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `translation_cache_created_idx` ON `translation_cache` (`created_at`);--> statement-breakpoint
ALTER TABLE `region_scans` ADD `page_url` text;--> statement-breakpoint
CREATE INDEX `region_scans_user_page_idx` ON `region_scans` (`user_id`,`page_url`,`id`);