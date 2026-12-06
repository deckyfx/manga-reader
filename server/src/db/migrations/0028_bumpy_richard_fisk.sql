ALTER TABLE `page_blocks` ADD `confirmed` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `page_blocks` ADD `text_rev` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `pages` ADD `text_seq` integer DEFAULT 0 NOT NULL;