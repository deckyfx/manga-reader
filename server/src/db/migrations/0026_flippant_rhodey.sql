CREATE TABLE `reading_history` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`chapter_id` integer NOT NULL,
	`page` integer NOT NULL,
	`finished` integer DEFAULT false NOT NULL,
	`started_at` text DEFAULT (datetime('now')) NOT NULL,
	`read_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`chapter_id`) REFERENCES `chapters`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `reading_history_user_read_idx` ON `reading_history` (`user_id`,`read_at`);--> statement-breakpoint
CREATE INDEX `reading_history_chapter_idx` ON `reading_history` (`chapter_id`);--> statement-breakpoint
CREATE TABLE `reading_progress` (
	`user_id` integer NOT NULL,
	`chapter_id` integer NOT NULL,
	`page` integer NOT NULL,
	`finished` integer DEFAULT false NOT NULL,
	`updated_at` text DEFAULT (datetime('now')) NOT NULL,
	`client_tab` text,
	`client_seq` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`chapter_id`) REFERENCES `chapters`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `reading_progress_user_chapter_idx` ON `reading_progress` (`user_id`,`chapter_id`);--> statement-breakpoint
CREATE INDEX `reading_progress_user_updated_idx` ON `reading_progress` (`user_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `reading_progress_chapter_idx` ON `reading_progress` (`chapter_id`);