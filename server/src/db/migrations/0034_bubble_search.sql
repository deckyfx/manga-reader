-- The dialogue search over published bubbles (see PageBubbleStore.search). A trigram index matches any three
-- characters anywhere in a line, which is what Japanese needs: it has no spaces to split words on. It is an
-- external-content table over page_bubbles, so the texts are stored once, and the triggers keep the index in step
-- with every insert and delete there — a page deleted, and its bubbles with it by cascade, leaves nothing behind.
CREATE VIRTUAL TABLE `page_bubbles_fts` USING fts5(`source_text`, `translated_text`, content='page_bubbles', content_rowid='id', tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER `page_bubbles_fts_insert` AFTER INSERT ON `page_bubbles` BEGIN
  INSERT INTO `page_bubbles_fts`(rowid, `source_text`, `translated_text`) VALUES (new.`id`, new.`source_text`, new.`translated_text`);
END;
--> statement-breakpoint
CREATE TRIGGER `page_bubbles_fts_delete` AFTER DELETE ON `page_bubbles` BEGIN
  INSERT INTO `page_bubbles_fts`(`page_bubbles_fts`, rowid, `source_text`, `translated_text`) VALUES ('delete', old.`id`, old.`source_text`, old.`translated_text`);
END;
--> statement-breakpoint
CREATE TRIGGER `page_bubbles_fts_update` AFTER UPDATE ON `page_bubbles` BEGIN
  INSERT INTO `page_bubbles_fts`(`page_bubbles_fts`, rowid, `source_text`, `translated_text`) VALUES ('delete', old.`id`, old.`source_text`, old.`translated_text`);
  INSERT INTO `page_bubbles_fts`(rowid, `source_text`, `translated_text`) VALUES (new.`id`, new.`source_text`, new.`translated_text`);
END;
