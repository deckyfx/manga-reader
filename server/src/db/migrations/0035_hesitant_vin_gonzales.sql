CREATE TABLE `glossary_terms` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ja` text NOT NULL,
	`en` text NOT NULL,
	`note` text,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	`updated_at` text DEFAULT (datetime('now')) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `glossary_terms_ja_idx` ON `glossary_terms` (`ja`);--> statement-breakpoint
ALTER TABLE `pages` ADD `translation_notes_json` text;