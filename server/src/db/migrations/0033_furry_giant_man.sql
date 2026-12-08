CREATE TABLE `line_reports` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`page_id` text NOT NULL,
	`block_idx` integer NOT NULL,
	`place` integer NOT NULL,
	`revision` integer NOT NULL,
	`source_text` text NOT NULL,
	`translated_text` text,
	`note` text,
	`user_id` integer,
	`status` text DEFAULT 'open' NOT NULL,
	`resolved_by` integer,
	`resolved_at` text,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`resolved_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `line_reports_page_status_idx` ON `line_reports` (`page_id`,`status`);--> statement-breakpoint
CREATE INDEX `line_reports_user_created_idx` ON `line_reports` (`user_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `line_reports_open_once_idx` ON `line_reports` (`user_id`,`page_id`,`block_idx`) WHERE "line_reports"."status" = 'open';--> statement-breakpoint
CREATE TABLE `page_bubbles` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`page_id` text NOT NULL,
	`revision` integer NOT NULL,
	`place` integer NOT NULL,
	`block_idx` integer NOT NULL,
	`x` integer NOT NULL,
	`y` integer NOT NULL,
	`w` integer NOT NULL,
	`h` integer NOT NULL,
	`source_text` text NOT NULL,
	`translated_text` text,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `page_bubbles_page_revision_place_idx` ON `page_bubbles` (`page_id`,`revision`,`place`);