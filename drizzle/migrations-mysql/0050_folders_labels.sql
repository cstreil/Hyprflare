-- Real folders and message labels. See implementations/FOLDERS.md and the SQLite twin 0126.
ALTER TABLE `folders` ADD `parent_id` varchar(191);
--> statement-breakpoint
ALTER TABLE `folders` ADD CONSTRAINT `folders_parent_id_folders_id_fk` FOREIGN KEY (`parent_id`) REFERENCES `folders`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `folders` ADD `sort_order` bigint NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE `folders` ADD `sibling_key` varchar(512);
--> statement-breakpoint
DROP INDEX `folders_mailbox_name_idx` ON `folders`;
--> statement-breakpoint
CREATE INDEX `folders_parent_idx` ON `folders` (`parent_id`);
--> statement-breakpoint
UPDATE `folders` f
JOIN (
	SELECT `id` FROM (
		SELECT `id`, row_number() OVER (PARTITION BY `mailbox_id`, concat(coalesce(`parent_id`, ''), '/', lower(trim(`name`))) ORDER BY `created_at`, `id`) AS `rn`
		FROM `folders`
	) ranked WHERE `rn` = 1
) keep ON keep.`id` = f.`id`
SET f.`sibling_key` = concat(coalesce(f.`parent_id`, ''), '/', lower(trim(f.`name`)));
--> statement-breakpoint
CREATE UNIQUE INDEX `folders_mailbox_sibling_idx` ON `folders` (`mailbox_id`,`sibling_key`);
--> statement-breakpoint
CREATE TABLE `labels` (
	`id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`mailbox_id` varchar(191) NOT NULL,
	`name` longtext NOT NULL,
	`color` longtext NOT NULL DEFAULT ('#2563eb'),
	`keyword` varchar(255) NOT NULL,
	`sort_order` bigint NOT NULL DEFAULT 0,
	`created_at` bigint NOT NULL,
	CONSTRAINT `labels_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `labels` ADD CONSTRAINT `labels_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `labels` ADD CONSTRAINT `labels_mailbox_id_mailboxes_id_fk` FOREIGN KEY (`mailbox_id`) REFERENCES `mailboxes`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX `labels_mailbox_keyword_idx` ON `labels` (`mailbox_id`,`keyword`);
--> statement-breakpoint
CREATE INDEX `labels_user_idx` ON `labels` (`user_id`);
--> statement-breakpoint
CREATE INDEX `labels_mailbox_idx` ON `labels` (`mailbox_id`);
--> statement-breakpoint
CREATE TABLE `message_labels` (
	`label_id` varchar(191) NOT NULL,
	`message_id` varchar(191) NOT NULL,
	`mailbox_id` varchar(191) NOT NULL,
	`created_at` bigint NOT NULL,
	CONSTRAINT `message_labels_pk` PRIMARY KEY(`label_id`,`message_id`)
);
--> statement-breakpoint
ALTER TABLE `message_labels` ADD CONSTRAINT `message_labels_label_id_labels_id_fk` FOREIGN KEY (`label_id`) REFERENCES `labels`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `message_labels` ADD CONSTRAINT `message_labels_message_id_messages_id_fk` FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `message_labels` ADD CONSTRAINT `message_labels_mailbox_id_mailboxes_id_fk` FOREIGN KEY (`mailbox_id`) REFERENCES `mailboxes`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX `message_labels_message_idx` ON `message_labels` (`message_id`);
--> statement-breakpoint
CREATE INDEX `message_labels_mailbox_idx` ON `message_labels` (`mailbox_id`);
--> statement-breakpoint
ALTER TABLE `routing_rules` ADD `label_ids` longtext NOT NULL DEFAULT ('[]');
--> statement-breakpoint
INSERT INTO `labels` (`id`, `user_id`, `mailbox_id`, `name`, `color`, `keyword`, `sort_order`, `created_at`)
SELECT concat('lbl_', s.`id`), s.`user_id`, s.`mailbox_id`, s.`name`, s.`color`,
	CASE WHEN s.`rn` = 1 THEN s.`base` ELSE concat(s.`base`, '--', s.`rn`) END,
	0, s.`created_at`
FROM (
	SELECT f.`id`, f.`user_id`, f.`mailbox_id`, f.`name`, f.`color`, f.`created_at`, b.`base`,
		row_number() OVER (PARTITION BY f.`mailbox_id`, b.`base` ORDER BY f.`created_at`, f.`id`) AS `rn`
	FROM `folders` f
	JOIN (
		SELECT `id` AS `fid`, COALESCE(NULLIF(TRIM(BOTH '-' FROM REGEXP_REPLACE(LOWER(`name`), '[^a-z0-9]+', '-')), ''), 'label') AS `base`
		FROM `folders`
	) b ON b.`fid` = f.`id`
) s;
--> statement-breakpoint
INSERT INTO `message_labels` (`label_id`, `message_id`, `mailbox_id`, `created_at`)
SELECT concat('lbl_', `label_id`), `message_id`, `mailbox_id`, MIN(`created_at`)
FROM (
	SELECT cl.`folder_id` AS `label_id`, m.`id` AS `message_id`, cl.`mailbox_id` AS `mailbox_id`, cl.`created_at` AS `created_at`
	FROM `conversation_labels` cl
	JOIN `messages` m ON m.`mailbox_id` = cl.`mailbox_id` AND m.`thread_id` = cl.`thread_key`
	UNION ALL
	SELECT cl.`folder_id`, m.`id`, cl.`mailbox_id`, cl.`created_at`
	FROM `conversation_labels` cl
	JOIN `messages` m ON m.`id` = cl.`thread_key` AND m.`mailbox_id` = cl.`mailbox_id`
) expanded
GROUP BY `label_id`, `message_id`, `mailbox_id`;
--> statement-breakpoint
DELETE FROM `conversation_labels`;
--> statement-breakpoint
UPDATE `routing_rules` SET `label_ids` = JSON_ARRAY(concat('lbl_', `folder_id`)), `folder_id` = NULL WHERE `folder_id` IS NOT NULL AND `folder_id` IN (SELECT `id` FROM `folders`);
--> statement-breakpoint
DROP PROCEDURE IF EXISTS mailflare_folders_labels_cleanup;
--> statement-breakpoint
CREATE PROCEDURE mailflare_folders_labels_cleanup()
BEGIN
	IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'email_client_folders') THEN
		DELETE f FROM `folders` f
		WHERE NOT EXISTS (SELECT 1 FROM `messages` m WHERE m.`folder_id` = f.`id`)
			AND NOT EXISTS (SELECT 1 FROM `email_client_folders` ef WHERE ef.`folder_id` = f.`id`);
	ELSE
		DELETE f FROM `folders` f
		WHERE NOT EXISTS (SELECT 1 FROM `messages` m WHERE m.`folder_id` = f.`id`);
	END IF;
END;
--> statement-breakpoint
CALL mailflare_folders_labels_cleanup();
--> statement-breakpoint
DROP PROCEDURE IF EXISTS mailflare_folders_labels_cleanup;
--> statement-breakpoint
-- Mailbox counts change with every message insert, delete, place move, flag or visibility change.
-- Each row names one affected JMAP mailbox (`mailbox`, `mailbox~role` or `mailbox~f~folder`).
CREATE TRIGGER `jmap_mailbox_counts_messages_ai` AFTER INSERT ON `messages` FOR EACH ROW
BEGIN
	DECLARE place_id varchar(512);
	IF NEW.`mailbox_id` IS NOT NULL THEN
		SET place_id = CASE
			WHEN NEW.`folder_id` IS NOT NULL THEN concat(NEW.`mailbox_id`, '~f~', NEW.`folder_id`)
			WHEN NEW.`status` IN ('sent', 'queued', 'failed') THEN concat(NEW.`mailbox_id`, '~sent')
			WHEN NEW.`status` IN ('draft', 'template') THEN concat(NEW.`mailbox_id`, '~drafts')
			WHEN NEW.`status` = 'received' THEN concat(NEW.`mailbox_id`, '~inbox')
			WHEN NEW.`status` = 'archived' THEN concat(NEW.`mailbox_id`, '~archive')
			WHEN NEW.`status` = 'spam' THEN concat(NEW.`mailbox_id`, '~junk')
			WHEN NEW.`status` = 'trash' THEN concat(NEW.`mailbox_id`, '~trash')
			ELSE NULL END;
		INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
		VALUES (NEW.`mailbox_id`, 'mailboxCount', NEW.`mailbox_id`, NEW.`id`, 'updated');
		IF place_id IS NOT NULL THEN
			INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
			VALUES (NEW.`mailbox_id`, 'mailboxCount', place_id, NEW.`id`, 'updated');
		END IF;
	END IF;
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_mailbox_counts_messages_ad` AFTER DELETE ON `messages` FOR EACH ROW
BEGIN
	DECLARE place_id varchar(512);
	IF OLD.`mailbox_id` IS NOT NULL THEN
		SET place_id = CASE
			WHEN OLD.`folder_id` IS NOT NULL THEN concat(OLD.`mailbox_id`, '~f~', OLD.`folder_id`)
			WHEN OLD.`status` IN ('sent', 'queued', 'failed') THEN concat(OLD.`mailbox_id`, '~sent')
			WHEN OLD.`status` IN ('draft', 'template') THEN concat(OLD.`mailbox_id`, '~drafts')
			WHEN OLD.`status` = 'received' THEN concat(OLD.`mailbox_id`, '~inbox')
			WHEN OLD.`status` = 'archived' THEN concat(OLD.`mailbox_id`, '~archive')
			WHEN OLD.`status` = 'spam' THEN concat(OLD.`mailbox_id`, '~junk')
			WHEN OLD.`status` = 'trash' THEN concat(OLD.`mailbox_id`, '~trash')
			ELSE NULL END;
		INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
		VALUES (OLD.`mailbox_id`, 'mailboxCount', OLD.`mailbox_id`, OLD.`id`, 'updated');
		IF place_id IS NOT NULL THEN
			INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
			VALUES (OLD.`mailbox_id`, 'mailboxCount', place_id, OLD.`id`, 'updated');
		END IF;
	END IF;
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_mailbox_counts_messages_au` AFTER UPDATE ON `messages` FOR EACH ROW
BEGIN
	DECLARE old_place varchar(512);
	DECLARE new_place varchar(512);
	IF NOT (OLD.`mailbox_id` <=> NEW.`mailbox_id`
		AND OLD.`folder_id` <=> NEW.`folder_id`
		AND OLD.`status` <=> NEW.`status`
		AND OLD.`read` <=> NEW.`read`
		AND OLD.`direction` <=> NEW.`direction`
		AND OLD.`thread_id` <=> NEW.`thread_id`
		AND OLD.`private_draft` <=> NEW.`private_draft`) THEN
		SET old_place = CASE
			WHEN OLD.`folder_id` IS NOT NULL THEN concat(OLD.`mailbox_id`, '~f~', OLD.`folder_id`)
			WHEN OLD.`status` IN ('sent', 'queued', 'failed') THEN concat(OLD.`mailbox_id`, '~sent')
			WHEN OLD.`status` IN ('draft', 'template') THEN concat(OLD.`mailbox_id`, '~drafts')
			WHEN OLD.`status` = 'received' THEN concat(OLD.`mailbox_id`, '~inbox')
			WHEN OLD.`status` = 'archived' THEN concat(OLD.`mailbox_id`, '~archive')
			WHEN OLD.`status` = 'spam' THEN concat(OLD.`mailbox_id`, '~junk')
			WHEN OLD.`status` = 'trash' THEN concat(OLD.`mailbox_id`, '~trash')
			ELSE NULL END;
		SET new_place = CASE
			WHEN NEW.`folder_id` IS NOT NULL THEN concat(NEW.`mailbox_id`, '~f~', NEW.`folder_id`)
			WHEN NEW.`status` IN ('sent', 'queued', 'failed') THEN concat(NEW.`mailbox_id`, '~sent')
			WHEN NEW.`status` IN ('draft', 'template') THEN concat(NEW.`mailbox_id`, '~drafts')
			WHEN NEW.`status` = 'received' THEN concat(NEW.`mailbox_id`, '~inbox')
			WHEN NEW.`status` = 'archived' THEN concat(NEW.`mailbox_id`, '~archive')
			WHEN NEW.`status` = 'spam' THEN concat(NEW.`mailbox_id`, '~junk')
			WHEN NEW.`status` = 'trash' THEN concat(NEW.`mailbox_id`, '~trash')
			ELSE NULL END;
		IF OLD.`mailbox_id` IS NOT NULL AND NOT (OLD.`mailbox_id` <=> NEW.`mailbox_id`) THEN
			INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
			VALUES (OLD.`mailbox_id`, 'mailboxCount', OLD.`mailbox_id`, OLD.`id`, 'updated');
		END IF;
		IF NEW.`mailbox_id` IS NOT NULL THEN
			INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
			VALUES (NEW.`mailbox_id`, 'mailboxCount', NEW.`mailbox_id`, NEW.`id`, 'updated');
		END IF;
		IF OLD.`mailbox_id` IS NOT NULL AND old_place IS NOT NULL THEN
			INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
			VALUES (OLD.`mailbox_id`, 'mailboxCount', old_place, OLD.`id`, 'updated');
		END IF;
		IF NEW.`mailbox_id` IS NOT NULL AND new_place IS NOT NULL
			AND (NOT (OLD.`mailbox_id` <=> NEW.`mailbox_id`) OR NOT (old_place <=> new_place)) THEN
			INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
			VALUES (NEW.`mailbox_id`, 'mailboxCount', new_place, NEW.`id`, 'updated');
		END IF;
	END IF;
END;
