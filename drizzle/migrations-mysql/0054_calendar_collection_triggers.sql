-- Collection change rows for multiple calendars. Every calendar row logs under the user's change stream
-- `cal:<userId>` with the calendar id as object key; address books keep collection_id = object_key = id.
-- The SQLite twin is 0130.
DROP TRIGGER IF EXISTS dav_changes_collections_ai;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_collections_au;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_collections_ad;
--> statement-breakpoint
CREATE TRIGGER dav_changes_collections_ai AFTER INSERT ON dav_collections FOR EACH ROW
BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	VALUES (CASE WHEN NEW.kind = 'calendar' THEN CONCAT('cal:', NEW.user_id) ELSE NEW.id END, NEW.id, 'created');
END;
--> statement-breakpoint
CREATE TRIGGER dav_changes_collections_au AFTER UPDATE ON dav_collections FOR EACH ROW
BEGIN
	IF NOT (CAST(OLD.display_name AS BINARY) <=> CAST(NEW.display_name AS BINARY) AND CAST(OLD.description AS BINARY) <=> CAST(NEW.description AS BINARY) AND OLD.sort_order <=> NEW.sort_order AND CAST(OLD.color AS BINARY) <=> CAST(NEW.color AS BINARY) AND CAST(OLD.dead_props AS BINARY) <=> CAST(NEW.dead_props AS BINARY) AND CAST(OLD.kind AS BINARY) <=> CAST(NEW.kind AS BINARY) AND CAST(OLD.user_id AS BINARY) <=> CAST(NEW.user_id AS BINARY)) THEN
		IF NOT (CAST(OLD.kind AS BINARY) <=> CAST(NEW.kind AS BINARY)) OR NOT (CAST(OLD.user_id AS BINARY) <=> CAST(NEW.user_id AS BINARY)) THEN
			INSERT INTO dav_changes (collection_id, object_key, change_type)
			VALUES (CASE WHEN OLD.kind = 'calendar' THEN CONCAT('cal:', OLD.user_id) ELSE OLD.id END, OLD.id, 'destroyed');
			INSERT INTO dav_changes (collection_id, object_key, change_type)
			VALUES (CASE WHEN NEW.kind = 'calendar' THEN CONCAT('cal:', NEW.user_id) ELSE NEW.id END, NEW.id, 'created');
		ELSE
			INSERT INTO dav_changes (collection_id, object_key, change_type)
			VALUES (CASE WHEN NEW.kind = 'calendar' THEN CONCAT('cal:', NEW.user_id) ELSE NEW.id END, NEW.id, 'updated');
		END IF;
	END IF;
END;
--> statement-breakpoint
CREATE TRIGGER dav_changes_collections_ad AFTER DELETE ON dav_collections FOR EACH ROW
BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	VALUES (CASE WHEN OLD.kind = 'calendar' THEN CONCAT('cal:', OLD.user_id) ELSE OLD.id END, OLD.id, 'destroyed');
END;
