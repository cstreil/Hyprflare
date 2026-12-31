-- Per-contact automatic card state: set when a card was deleted or an address was removed from a card, so seeding,
-- cron and import sync never recreate it; records avatars the person uploaded so only those are written into cards.
CREATE TABLE `contact_card_state` (
	`contact_id` text PRIMARY KEY NOT NULL,
	`card_blocked` integer DEFAULT false NOT NULL,
	`avatar_uploaded` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`contact_id`) REFERENCES `contacts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- Upgrade from 1.1.0: imported contacts already handled by seeding (finished book or before the seed cursor) that have no
-- card now were deleted on a phone before this state existed; block them so cron does not recreate the card. Imports
-- created after seeding began stay eligible.
INSERT OR IGNORE INTO `contact_card_state` (`contact_id`, `card_blocked`, `avatar_uploaded`)
SELECT c.`id`, 1, 0
FROM `contacts` c
JOIN `dav_collections` b ON b.`id` = 'card:' || c.`user_id` AND b.`user_id` = c.`user_id` AND b.`kind` = 'addressbook'
WHERE c.`source` = 'import' AND c.`dav_card_id` IS NULL
	AND b.`seed_started_at` IS NOT NULL AND c.`created_at` <= b.`seed_started_at`
	AND (b.`seeded_at` IS NOT NULL OR (b.`seed_cursor` IS NOT NULL AND c.`id` <= b.`seed_cursor`));
--> statement-breakpoint
CREATE TRIGGER `contacts_card_state_block` AFTER UPDATE OF `dav_card_id` ON `contacts`
WHEN OLD.`dav_card_id` IS NOT NULL AND NEW.`dav_card_id` IS NULL BEGIN
	INSERT OR IGNORE INTO `contact_card_state` (`contact_id`, `card_blocked`, `avatar_uploaded`) VALUES (OLD.`id`, 1, 0);
	UPDATE `contact_card_state` SET `card_blocked` = 1 WHERE `contact_id` = OLD.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER `contacts_card_state_unblock` AFTER UPDATE OF `dav_card_id` ON `contacts`
WHEN NEW.`dav_card_id` IS NOT NULL AND (OLD.`dav_card_id` IS NULL OR OLD.`dav_card_id` <> NEW.`dav_card_id`) BEGIN
	UPDATE `contact_card_state` SET `card_blocked` = 0 WHERE `contact_id` = NEW.`id`;
END;
