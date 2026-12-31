-- Per-contact automatic card state: set when a card was deleted or an address was removed from a card, so seeding,
-- cron and import sync never recreate it; records avatars the person uploaded so only those are written into cards.
CREATE TABLE `contact_card_state` (
	`contact_id` varchar(191) NOT NULL,
	`card_blocked` boolean NOT NULL DEFAULT false,
	`avatar_uploaded` boolean NOT NULL DEFAULT false,
	CONSTRAINT `contact_card_state_contact_id` PRIMARY KEY(`contact_id`)
);
--> statement-breakpoint
ALTER TABLE `contact_card_state` ADD CONSTRAINT `contact_card_state_contact_id_contacts_id_fk` FOREIGN KEY (`contact_id`) REFERENCES `contacts`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Upgrade from 1.1.0: imported contacts already handled by seeding that have no card were deleted on a phone before this
-- state existed; block them so cron does not recreate the card. Imports created after seeding began stay eligible.
INSERT IGNORE INTO contact_card_state (contact_id, card_blocked, avatar_uploaded)
SELECT c.id, true, false
FROM contacts c
JOIN dav_collections b ON b.id = CONCAT('card:', c.user_id) AND b.user_id = c.user_id AND b.kind = 'addressbook'
WHERE c.source = 'import' AND c.dav_card_id IS NULL
	AND b.seed_started_at IS NOT NULL AND c.created_at <= b.seed_started_at
	AND (b.seeded_at IS NOT NULL OR (b.seed_cursor IS NOT NULL AND c.id <= b.seed_cursor));
--> statement-breakpoint
CREATE TRIGGER contacts_card_state_au AFTER UPDATE ON contacts FOR EACH ROW
BEGIN
	IF NOT (OLD.dav_card_id <=> NEW.dav_card_id) THEN
		IF OLD.dav_card_id IS NOT NULL AND NEW.dav_card_id IS NULL THEN
			INSERT INTO contact_card_state (contact_id, card_blocked, avatar_uploaded) VALUES (OLD.id, true, false) ON DUPLICATE KEY UPDATE card_blocked = true;
		ELSEIF NEW.dav_card_id IS NOT NULL THEN
			INSERT INTO contact_card_state (contact_id, card_blocked, avatar_uploaded) VALUES (NEW.id, false, false) ON DUPLICATE KEY UPDATE card_blocked = false;
		END IF;
	END IF;
END;
