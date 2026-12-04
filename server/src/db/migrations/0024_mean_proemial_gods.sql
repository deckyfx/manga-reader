ALTER TABLE `page_blocks` ADD `needs_ocr` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `page_blocks` ADD `source_edited` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `page_blocks` ADD `translation_edited` integer;--> statement-breakpoint
ALTER TABLE `pages` ADD `hand_edited` integer DEFAULT false NOT NULL;