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
UPDATE `folders` SET `sibling_key` = COALESCE(`parent_id`, '') || '/' || lower(trim(`name`));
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
