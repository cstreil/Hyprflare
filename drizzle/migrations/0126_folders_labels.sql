-- Real folders and message labels. See implementations/FOLDERS.md.
ALTER TABLE `folders` ADD `parent_id` text REFERENCES `folders`(`id`) ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE `folders` ADD `sort_order` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `folders` ADD `sibling_key` text;
--> statement-breakpoint
DROP INDEX IF EXISTS `folders_mailbox_name_idx`;
--> statement-breakpoint
CREATE INDEX `folders_parent_idx` ON `folders` (`parent_id`);
--> statement-breakpoint
UPDATE `folders` SET `sibling_key` = COALESCE(`parent_id`, '') || '/' || lower(trim(`name`))
WHERE `id` IN (
	SELECT `id` FROM (
		SELECT `id`, row_number() OVER (PARTITION BY `mailbox_id`, COALESCE(`parent_id`, '') || '/' || lower(trim(`name`)) ORDER BY `created_at`, `id`) AS `rn`
		FROM `folders`
	) ranked WHERE `rn` = 1
);
--> statement-breakpoint
CREATE UNIQUE INDEX `folders_mailbox_sibling_idx` ON `folders` (`mailbox_id`,`sibling_key`);
--> statement-breakpoint
CREATE TABLE `labels` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`mailbox_id` text NOT NULL,
	`name` text NOT NULL,
	`color` text DEFAULT '#2563eb' NOT NULL,
	`keyword` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailboxes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `labels_mailbox_keyword_idx` ON `labels` (`mailbox_id`,`keyword`);
--> statement-breakpoint
CREATE INDEX `labels_user_idx` ON `labels` (`user_id`);
--> statement-breakpoint
CREATE INDEX `labels_mailbox_idx` ON `labels` (`mailbox_id`);
--> statement-breakpoint
CREATE TABLE `message_labels` (
	`label_id` text NOT NULL,
	`message_id` text NOT NULL,
	`mailbox_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`label_id`, `message_id`),
	FOREIGN KEY (`label_id`) REFERENCES `labels`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailboxes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `message_labels_message_idx` ON `message_labels` (`message_id`);
--> statement-breakpoint
CREATE INDEX `message_labels_mailbox_idx` ON `message_labels` (`mailbox_id`);
--> statement-breakpoint
ALTER TABLE `routing_rules` ADD `label_ids` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
-- Every folder row was a label. Copy it with a new label id and a keyword made from its name.
WITH RECURSIVE
	chars(folder_id, rest, slug) AS (
		SELECT `id`, lower(`name`), ''
		FROM `folders`
		UNION ALL
		SELECT `folder_id`, substr(`rest`, 2),
			CASE
				WHEN substr(`rest`, 1, 1) GLOB '[a-z0-9]' THEN `slug` || substr(`rest`, 1, 1)
				WHEN `slug` <> '' AND substr(`slug`, -1) <> '-' THEN `slug` || '-'
				ELSE `slug`
			END
		FROM chars WHERE `rest` <> ''
	),
	slugs AS (
		SELECT `folder_id`,
			CASE WHEN rtrim(`slug`, '-') = '' THEN 'label' ELSE rtrim(`slug`, '-') END AS `base`
		FROM chars WHERE `rest` = ''
	),
	numbered AS (
		SELECT `folder_id`, `base`,
			row_number() OVER (PARTITION BY (SELECT `mailbox_id` FROM `folders` WHERE `id` = `folder_id`), `base` ORDER BY (SELECT `created_at` FROM `folders` WHERE `id` = `folder_id`), `folder_id`) AS `rn`
		FROM slugs
	)
INSERT INTO `labels` (`id`, `user_id`, `mailbox_id`, `name`, `color`, `keyword`, `sort_order`, `created_at`)
SELECT 'lbl_' || f.`id`, f.`user_id`, f.`mailbox_id`, f.`name`, f.`color`,
	CASE WHEN n.`rn` = 1 THEN n.`base` ELSE n.`base` || '--' || n.`rn` END,
	0, f.`created_at`
FROM numbered n JOIN `folders` f ON f.`id` = n.`folder_id`;
--> statement-breakpoint
-- Expand each old conversation label to every message of the thread (thread id or message id).
INSERT INTO `message_labels` (`label_id`, `message_id`, `mailbox_id`, `created_at`)
SELECT 'lbl_' || `label_id`, `message_id`, `mailbox_id`, MIN(`created_at`)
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
-- Rules that named a label keep naming it as a label.
DELETE FROM `conversation_labels`;
--> statement-breakpoint
UPDATE `routing_rules` SET `label_ids` = json_array('lbl_' || `folder_id`), `folder_id` = NULL WHERE `folder_id` IS NOT NULL AND `folder_id` IN (SELECT `id` FROM `folders`);
--> statement-breakpoint
-- A message still pointing at a folder keeps it as a folder. Folders of external accounts are
-- restored after the plugin migrations, when their tables exist (see restoreExternalClientFolders).
DELETE FROM `folders`
WHERE NOT EXISTS (SELECT 1 FROM `messages` m WHERE m.`folder_id` = `folders`.`id`);
--> statement-breakpoint
-- Mailbox counts change with every message insert, delete, place move, flag or visibility change.
-- Each row names one affected JMAP mailbox (`mailbox`, `mailbox~role` or `mailbox~f~folder`).
CREATE TRIGGER `jmap_mailbox_counts_messages_ai` AFTER INSERT ON `messages`
WHEN NEW.`mailbox_id` IS NOT NULL BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	VALUES (NEW.`mailbox_id`, 'mailboxCount', NEW.`mailbox_id`, NEW.`id`, 'updated');
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT NEW.`mailbox_id`, 'mailboxCount',
		CASE
			WHEN NEW.`folder_id` IS NOT NULL THEN NEW.`mailbox_id` || '~f~' || NEW.`folder_id`
			WHEN NEW.`status` IN ('sent', 'queued', 'failed') THEN NEW.`mailbox_id` || '~sent'
			WHEN NEW.`status` IN ('draft', 'template') THEN NEW.`mailbox_id` || '~drafts'
			WHEN NEW.`status` = 'received' THEN NEW.`mailbox_id` || '~inbox'
			WHEN NEW.`status` = 'archived' THEN NEW.`mailbox_id` || '~archive'
			WHEN NEW.`status` = 'spam' THEN NEW.`mailbox_id` || '~junk'
			WHEN NEW.`status` = 'trash' THEN NEW.`mailbox_id` || '~trash'
		END,
		NEW.`id`, 'updated'
	WHERE NEW.`folder_id` IS NOT NULL OR NEW.`status` IN ('sent', 'queued', 'failed', 'draft', 'template', 'received', 'archived', 'spam', 'trash');
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_mailbox_counts_messages_ad` AFTER DELETE ON `messages`
WHEN OLD.`mailbox_id` IS NOT NULL BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	VALUES (OLD.`mailbox_id`, 'mailboxCount', OLD.`mailbox_id`, OLD.`id`, 'updated');
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT OLD.`mailbox_id`, 'mailboxCount',
		CASE
			WHEN OLD.`folder_id` IS NOT NULL THEN OLD.`mailbox_id` || '~f~' || OLD.`folder_id`
			WHEN OLD.`status` IN ('sent', 'queued', 'failed') THEN OLD.`mailbox_id` || '~sent'
			WHEN OLD.`status` IN ('draft', 'template') THEN OLD.`mailbox_id` || '~drafts'
			WHEN OLD.`status` = 'received' THEN OLD.`mailbox_id` || '~inbox'
			WHEN OLD.`status` = 'archived' THEN OLD.`mailbox_id` || '~archive'
			WHEN OLD.`status` = 'spam' THEN OLD.`mailbox_id` || '~junk'
			WHEN OLD.`status` = 'trash' THEN OLD.`mailbox_id` || '~trash'
		END,
		OLD.`id`, 'updated'
	WHERE OLD.`folder_id` IS NOT NULL OR OLD.`status` IN ('sent', 'queued', 'failed', 'draft', 'template', 'received', 'archived', 'spam', 'trash');
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_mailbox_counts_messages_au` AFTER UPDATE OF `mailbox_id`, `folder_id`, `status`, `read`, `direction`, `thread_id`, `private_draft` ON `messages`
WHEN OLD.`mailbox_id` IS NOT NULL OR NEW.`mailbox_id` IS NOT NULL BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT OLD.`mailbox_id`, 'mailboxCount', OLD.`mailbox_id`, OLD.`id`, 'updated'
	WHERE OLD.`mailbox_id` IS NOT NULL AND OLD.`mailbox_id` IS NOT NEW.`mailbox_id`;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT NEW.`mailbox_id`, 'mailboxCount', NEW.`mailbox_id`, NEW.`id`, 'updated'
	WHERE NEW.`mailbox_id` IS NOT NULL;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT OLD.`mailbox_id`, 'mailboxCount',
		CASE
			WHEN OLD.`folder_id` IS NOT NULL THEN OLD.`mailbox_id` || '~f~' || OLD.`folder_id`
			WHEN OLD.`status` IN ('sent', 'queued', 'failed') THEN OLD.`mailbox_id` || '~sent'
			WHEN OLD.`status` IN ('draft', 'template') THEN OLD.`mailbox_id` || '~drafts'
			WHEN OLD.`status` = 'received' THEN OLD.`mailbox_id` || '~inbox'
			WHEN OLD.`status` = 'archived' THEN OLD.`mailbox_id` || '~archive'
			WHEN OLD.`status` = 'spam' THEN OLD.`mailbox_id` || '~junk'
			WHEN OLD.`status` = 'trash' THEN OLD.`mailbox_id` || '~trash'
		END,
		OLD.`id`, 'updated'
	WHERE OLD.`mailbox_id` IS NOT NULL
		AND (OLD.`folder_id` IS NOT NULL OR OLD.`status` IN ('sent', 'queued', 'failed', 'draft', 'template', 'received', 'archived', 'spam', 'trash'));
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT NEW.`mailbox_id`, 'mailboxCount',
		CASE
			WHEN NEW.`folder_id` IS NOT NULL THEN NEW.`mailbox_id` || '~f~' || NEW.`folder_id`
			WHEN NEW.`status` IN ('sent', 'queued', 'failed') THEN NEW.`mailbox_id` || '~sent'
			WHEN NEW.`status` IN ('draft', 'template') THEN NEW.`mailbox_id` || '~drafts'
			WHEN NEW.`status` = 'received' THEN NEW.`mailbox_id` || '~inbox'
			WHEN NEW.`status` = 'archived' THEN NEW.`mailbox_id` || '~archive'
			WHEN NEW.`status` = 'spam' THEN NEW.`mailbox_id` || '~junk'
			WHEN NEW.`status` = 'trash' THEN NEW.`mailbox_id` || '~trash'
		END,
		NEW.`id`, 'updated'
	WHERE NEW.`mailbox_id` IS NOT NULL
		AND (NEW.`folder_id` IS NOT NULL OR NEW.`status` IN ('sent', 'queued', 'failed', 'draft', 'template', 'received', 'archived', 'spam', 'trash'))
		AND (
			OLD.`mailbox_id` IS NOT NEW.`mailbox_id`
			OR (CASE
				WHEN OLD.`folder_id` IS NOT NULL THEN OLD.`mailbox_id` || '~f~' || OLD.`folder_id`
				WHEN OLD.`status` IN ('sent', 'queued', 'failed') THEN OLD.`mailbox_id` || '~sent'
				WHEN OLD.`status` IN ('draft', 'template') THEN OLD.`mailbox_id` || '~drafts'
				WHEN OLD.`status` = 'received' THEN OLD.`mailbox_id` || '~inbox'
				WHEN OLD.`status` = 'archived' THEN OLD.`mailbox_id` || '~archive'
				WHEN OLD.`status` = 'spam' THEN OLD.`mailbox_id` || '~junk'
				WHEN OLD.`status` = 'trash' THEN OLD.`mailbox_id` || '~trash'
			END) IS NOT (CASE
				WHEN NEW.`folder_id` IS NOT NULL THEN NEW.`mailbox_id` || '~f~' || NEW.`folder_id`
				WHEN NEW.`status` IN ('sent', 'queued', 'failed') THEN NEW.`mailbox_id` || '~sent'
				WHEN NEW.`status` IN ('draft', 'template') THEN NEW.`mailbox_id` || '~drafts'
				WHEN NEW.`status` = 'received' THEN NEW.`mailbox_id` || '~inbox'
				WHEN NEW.`status` = 'archived' THEN NEW.`mailbox_id` || '~archive'
				WHEN NEW.`status` = 'spam' THEN NEW.`mailbox_id` || '~junk'
				WHEN NEW.`status` = 'trash' THEN NEW.`mailbox_id` || '~trash'
			END)
		);
END;
