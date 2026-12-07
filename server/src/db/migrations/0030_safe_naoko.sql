CREATE TABLE `page_check_dismissals` (
	`page_id` text NOT NULL,
	`block_idx` integer NOT NULL,
	`check_key` text NOT NULL,
	`fingerprint` text NOT NULL,
	`dismissed_by` integer,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`dismissed_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `page_check_dismissals_idx` ON `page_check_dismissals` (`page_id`,`block_idx`,`check_key`);