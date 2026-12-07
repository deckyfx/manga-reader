CREATE TABLE `series_characters` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`series_id` integer NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`ja_name` text NOT NULL,
	`en_name` text NOT NULL,
	`pronoun` text,
	`speech` text,
	`first_person` text,
	`calls_others` text,
	`note` text,
	FOREIGN KEY (`series_id`) REFERENCES `series`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `series_characters_series_idx` ON `series_characters` (`series_id`,`sort_order`);--> statement-breakpoint
CREATE TABLE `series_notes` (
	`series_id` integer PRIMARY KEY NOT NULL,
	`notes` text DEFAULT '' NOT NULL,
	`updated_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`series_id`) REFERENCES `series`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `series_terms` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`series_id` integer NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`ja` text NOT NULL,
	`en` text NOT NULL,
	`note` text,
	FOREIGN KEY (`series_id`) REFERENCES `series`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `series_terms_series_idx` ON `series_terms` (`series_id`,`sort_order`);--> statement-breakpoint
ALTER TABLE `pages` ADD `transcript_json` text;