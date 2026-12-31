-- Real folders and message labels. See implementations/FOLDERS.md and the SQLite twin 0126.
ALTER TABLE "folders" ADD COLUMN "parent_id" text;
--> statement-breakpoint
ALTER TABLE "folders" ADD CONSTRAINT "folders_parent_id_folders_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."folders"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "folders" ADD COLUMN "sort_order" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "folders" ADD COLUMN "sibling_key" text;
--> statement-breakpoint
DROP INDEX "folders_mailbox_name_idx";
--> statement-breakpoint
CREATE INDEX "folders_parent_idx" ON "folders" USING btree ("parent_id");
--> statement-breakpoint
UPDATE "folders" SET "sibling_key" = COALESCE("parent_id", '') || '/' || lower(btrim("name"))
WHERE "id" IN (
	SELECT "id" FROM (
		SELECT "id", row_number() OVER (PARTITION BY "mailbox_id", COALESCE("parent_id", '') || '/' || lower(btrim("name")) ORDER BY "created_at", "id") AS rn
		FROM "folders"
	) ranked WHERE rn = 1
);
--> statement-breakpoint
CREATE UNIQUE INDEX "folders_mailbox_sibling_idx" ON "folders" USING btree ("mailbox_id","sibling_key");
--> statement-breakpoint
CREATE TABLE "labels" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"mailbox_id" text NOT NULL,
	"name" text NOT NULL,
	"color" text DEFAULT '#2563eb' NOT NULL,
	"keyword" text NOT NULL,
	"sort_order" bigint DEFAULT 0 NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "labels" ADD CONSTRAINT "labels_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "labels" ADD CONSTRAINT "labels_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "labels_mailbox_keyword_idx" ON "labels" USING btree ("mailbox_id","keyword");
--> statement-breakpoint
CREATE INDEX "labels_user_idx" ON "labels" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX "labels_mailbox_idx" ON "labels" USING btree ("mailbox_id");
--> statement-breakpoint
CREATE TABLE "message_labels" (
	"label_id" text NOT NULL,
	"message_id" text NOT NULL,
	"mailbox_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "message_labels_pk" PRIMARY KEY("label_id","message_id")
);
--> statement-breakpoint
ALTER TABLE "message_labels" ADD CONSTRAINT "message_labels_label_id_labels_id_fk" FOREIGN KEY ("label_id") REFERENCES "public"."labels"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "message_labels" ADD CONSTRAINT "message_labels_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "message_labels" ADD CONSTRAINT "message_labels_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "message_labels_message_idx" ON "message_labels" USING btree ("message_id");
--> statement-breakpoint
CREATE INDEX "message_labels_mailbox_idx" ON "message_labels" USING btree ("mailbox_id");
--> statement-breakpoint
ALTER TABLE "routing_rules" ADD COLUMN "label_ids" text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
INSERT INTO "labels" ("id", "user_id", "mailbox_id", "name", "color", "keyword", "sort_order", "created_at")
SELECT 'lbl_' || f."id", f."user_id", f."mailbox_id", f."name", f."color",
	CASE WHEN s."rn" = 1 THEN s."base" ELSE s."base" || '--' || s."rn"::text END,
	0, f."created_at"
FROM (
	SELECT f."id", f."user_id", f."mailbox_id", f."name", f."color", f."created_at", b."base",
		row_number() OVER (PARTITION BY f."mailbox_id", b."base" ORDER BY f."created_at", f."id") AS "rn"
	FROM "folders" f
	JOIN (
		SELECT "id" AS "fid", COALESCE(NULLIF(trim(both '-' from regexp_replace(lower("name"), '[^a-z0-9]+', '-', 'g')), ''), 'label') AS "base"
		FROM "folders"
	) b ON b."fid" = f."id"
) s JOIN "folders" f ON f."id" = s."id";
--> statement-breakpoint
INSERT INTO "message_labels" ("label_id", "message_id", "mailbox_id", "created_at")
SELECT 'lbl_' || "label_id", "message_id", "mailbox_id", MIN("created_at")
FROM (
	SELECT cl."folder_id" AS "label_id", m."id" AS "message_id", cl."mailbox_id" AS "mailbox_id", cl."created_at" AS "created_at"
	FROM "conversation_labels" cl
	JOIN "messages" m ON m."mailbox_id" = cl."mailbox_id" AND m."thread_id" = cl."thread_key"
	UNION ALL
	SELECT cl."folder_id", m."id", cl."mailbox_id", cl."created_at"
	FROM "conversation_labels" cl
	JOIN "messages" m ON m."id" = cl."thread_key" AND m."mailbox_id" = cl."mailbox_id"
) expanded
GROUP BY "label_id", "message_id", "mailbox_id";
--> statement-breakpoint
DELETE FROM "conversation_labels";
--> statement-breakpoint
UPDATE "routing_rules" SET "label_ids" = json_build_array('lbl_' || "folder_id")::text, "folder_id" = NULL WHERE "folder_id" IS NOT NULL AND "folder_id" IN (SELECT "id" FROM "folders");
--> statement-breakpoint
DO $$
BEGIN
	IF to_regclass('public.email_client_folders') IS NOT NULL THEN
		DELETE FROM "folders"
		WHERE NOT EXISTS (SELECT 1 FROM "messages" m WHERE m."folder_id" = "folders"."id")
			AND NOT EXISTS (SELECT 1 FROM "email_client_folders" ef WHERE ef."folder_id" = "folders"."id");
	ELSE
		DELETE FROM "folders"
		WHERE NOT EXISTS (SELECT 1 FROM "messages" m WHERE m."folder_id" = "folders"."id");
	END IF;
END
$$;
--> statement-breakpoint
-- Mailbox counts change with every message insert, delete, place move, flag or visibility change.
-- Each row names one affected JMAP mailbox (`mailbox`, `mailbox~role` or `mailbox~f~folder`).
CREATE OR REPLACE FUNCTION mailflare_mailbox_counts_message() RETURNS trigger AS $$
DECLARE
	old_place text;
	new_place text;
BEGIN
	IF TG_OP IN ('UPDATE', 'DELETE') THEN
		old_place := CASE
			WHEN OLD.folder_id IS NOT NULL THEN OLD.mailbox_id || '~f~' || OLD.folder_id
			WHEN OLD.status IN ('sent', 'queued', 'failed') THEN OLD.mailbox_id || '~sent'
			WHEN OLD.status IN ('draft', 'template') THEN OLD.mailbox_id || '~drafts'
			WHEN OLD.status = 'received' THEN OLD.mailbox_id || '~inbox'
			WHEN OLD.status = 'archived' THEN OLD.mailbox_id || '~archive'
			WHEN OLD.status = 'spam' THEN OLD.mailbox_id || '~junk'
			WHEN OLD.status = 'trash' THEN OLD.mailbox_id || '~trash'
			ELSE NULL END;
	END IF;
	IF TG_OP IN ('UPDATE', 'INSERT') THEN
		new_place := CASE
			WHEN NEW.folder_id IS NOT NULL THEN NEW.mailbox_id || '~f~' || NEW.folder_id
			WHEN NEW.status IN ('sent', 'queued', 'failed') THEN NEW.mailbox_id || '~sent'
			WHEN NEW.status IN ('draft', 'template') THEN NEW.mailbox_id || '~drafts'
			WHEN NEW.status = 'received' THEN NEW.mailbox_id || '~inbox'
			WHEN NEW.status = 'archived' THEN NEW.mailbox_id || '~archive'
			WHEN NEW.status = 'spam' THEN NEW.mailbox_id || '~junk'
			WHEN NEW.status = 'trash' THEN NEW.mailbox_id || '~trash'
			ELSE NULL END;
	END IF;
	IF TG_OP = 'DELETE' THEN
		IF OLD.mailbox_id IS NOT NULL THEN
			INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
			VALUES (OLD.mailbox_id, 'mailboxCount', OLD.mailbox_id, OLD.id, 'updated');
			IF old_place IS NOT NULL THEN
				INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
				VALUES (OLD.mailbox_id, 'mailboxCount', old_place, OLD.id, 'updated');
			END IF;
		END IF;
		RETURN NULL;
	END IF;
	IF TG_OP = 'INSERT' THEN
		IF NEW.mailbox_id IS NOT NULL THEN
			INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
			VALUES (NEW.mailbox_id, 'mailboxCount', NEW.mailbox_id, NEW.id, 'updated');
			IF new_place IS NOT NULL THEN
				INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
				VALUES (NEW.mailbox_id, 'mailboxCount', new_place, NEW.id, 'updated');
			END IF;
		END IF;
		RETURN NULL;
	END IF;
	IF OLD.mailbox_id IS NOT NULL AND OLD.mailbox_id IS DISTINCT FROM NEW.mailbox_id THEN
		INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
		VALUES (OLD.mailbox_id, 'mailboxCount', OLD.mailbox_id, OLD.id, 'updated');
	END IF;
	IF NEW.mailbox_id IS NOT NULL THEN
		INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
		VALUES (NEW.mailbox_id, 'mailboxCount', NEW.mailbox_id, NEW.id, 'updated');
	END IF;
	IF OLD.mailbox_id IS NOT NULL AND old_place IS NOT NULL THEN
		INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
		VALUES (OLD.mailbox_id, 'mailboxCount', old_place, OLD.id, 'updated');
	END IF;
	IF NEW.mailbox_id IS NOT NULL AND new_place IS NOT NULL
		AND (OLD.mailbox_id IS DISTINCT FROM NEW.mailbox_id OR old_place IS DISTINCT FROM new_place) THEN
		INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
		VALUES (NEW.mailbox_id, 'mailboxCount', new_place, NEW.id, 'updated');
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER jmap_mailbox_counts_messages_ai AFTER INSERT ON messages
FOR EACH ROW EXECUTE FUNCTION mailflare_mailbox_counts_message();
--> statement-breakpoint
CREATE TRIGGER jmap_mailbox_counts_messages_ad AFTER DELETE ON messages
FOR EACH ROW EXECUTE FUNCTION mailflare_mailbox_counts_message();
--> statement-breakpoint
CREATE TRIGGER jmap_mailbox_counts_messages_au AFTER UPDATE OF mailbox_id, folder_id, status, read, direction, thread_id, private_draft ON messages
FOR EACH ROW EXECUTE FUNCTION mailflare_mailbox_counts_message();
