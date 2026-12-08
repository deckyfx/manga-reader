CREATE TABLE `text_styles` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workspace_id` integer NOT NULL,
	`name` text NOT NULL,
	`style_json` text DEFAULT '{}' NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	`updated_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `text_styles_workspace_name_idx` ON `text_styles` (`workspace_id`,`name`);--> statement-breakpoint
ALTER TABLE `page_blocks` ADD `style_id` integer REFERENCES text_styles(id);--> statement-breakpoint
CREATE INDEX `page_blocks_style_idx` ON `page_blocks` (`style_id`);