-- Per-contact automatic card state: set when a card was deleted or an address was removed from a card, so seeding,
-- cron and import sync never recreate it; records avatars the person uploaded so only those are written into cards.
CREATE TABLE "contact_card_state" (
	"contact_id" text PRIMARY KEY NOT NULL,
	"card_blocked" boolean DEFAULT false NOT NULL,
	"avatar_uploaded" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "contact_card_state" ADD CONSTRAINT "contact_card_state_contact_id_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."contacts"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Upgrade from 1.1.0: imported contacts already handled by seeding that have no card were deleted on a phone before this
-- state existed; block them so cron does not recreate the card. Imports created after seeding began stay eligible.
INSERT INTO contact_card_state (contact_id, card_blocked, avatar_uploaded)
SELECT c.id, true, false
FROM contacts c
JOIN dav_collections b ON b.id = 'card:' || c.user_id AND b.user_id = c.user_id AND b.kind = 'addressbook'
WHERE c.source = 'import' AND c.dav_card_id IS NULL
	AND b.seed_started_at IS NOT NULL AND c.created_at <= b.seed_started_at
	AND (b.seeded_at IS NOT NULL OR (b.seed_cursor IS NOT NULL AND c.id <= b.seed_cursor))
ON CONFLICT (contact_id) DO NOTHING;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION mailflare_contact_card_state_link() RETURNS trigger AS $$
BEGIN
	IF OLD.dav_card_id IS NOT NULL AND NEW.dav_card_id IS NULL THEN
		INSERT INTO contact_card_state (contact_id, card_blocked, avatar_uploaded) VALUES (OLD.id, true, false)
		ON CONFLICT (contact_id) DO UPDATE SET card_blocked = true;
	ELSIF NEW.dav_card_id IS NOT NULL THEN
		INSERT INTO contact_card_state (contact_id, card_blocked, avatar_uploaded) VALUES (NEW.id, false, false)
		ON CONFLICT (contact_id) DO UPDATE SET card_blocked = false;
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER contacts_card_state_link AFTER UPDATE OF dav_card_id ON contacts
FOR EACH ROW WHEN (OLD.dav_card_id IS DISTINCT FROM NEW.dav_card_id) EXECUTE FUNCTION mailflare_contact_card_state_link();
