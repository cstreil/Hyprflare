-- Collection change rows for multiple calendars. Every calendar row logs under the user's change stream
-- `cal:<userId>` with the calendar id as object key; address books keep collection_id = object_key = id.
-- The SQLite twin is 0130.
CREATE OR REPLACE FUNCTION mailflare_dav_collection_changed() RETURNS trigger AS $$
BEGIN
	IF TG_OP = 'INSERT' THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type)
		VALUES (CASE WHEN NEW.kind = 'calendar' THEN 'cal:' || NEW.user_id ELSE NEW.id END, NEW.id, 'created');
	ELSIF TG_OP = 'UPDATE' THEN
		IF OLD.kind IS DISTINCT FROM NEW.kind OR OLD.user_id IS DISTINCT FROM NEW.user_id THEN
			INSERT INTO dav_changes (collection_id, object_key, change_type)
			VALUES (CASE WHEN OLD.kind = 'calendar' THEN 'cal:' || OLD.user_id ELSE OLD.id END, OLD.id, 'destroyed');
			INSERT INTO dav_changes (collection_id, object_key, change_type)
			VALUES (CASE WHEN NEW.kind = 'calendar' THEN 'cal:' || NEW.user_id ELSE NEW.id END, NEW.id, 'created');
		ELSE
			INSERT INTO dav_changes (collection_id, object_key, change_type)
			VALUES (CASE WHEN NEW.kind = 'calendar' THEN 'cal:' || NEW.user_id ELSE NEW.id END, NEW.id, 'updated');
		END IF;
	ELSE
		INSERT INTO dav_changes (collection_id, object_key, change_type)
		VALUES (CASE WHEN OLD.kind = 'calendar' THEN 'cal:' || OLD.user_id ELSE OLD.id END, OLD.id, 'destroyed');
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_collections_ai ON dav_collections;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_collections_au ON dav_collections;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_collections_ad ON dav_collections;
--> statement-breakpoint
CREATE TRIGGER dav_changes_collections_ai AFTER INSERT ON dav_collections
FOR EACH ROW EXECUTE FUNCTION mailflare_dav_collection_changed();
--> statement-breakpoint
CREATE TRIGGER dav_changes_collections_au AFTER UPDATE ON dav_collections
FOR EACH ROW WHEN ((OLD.display_name, OLD.description, OLD.sort_order, OLD.color, OLD.dead_props, OLD.kind, OLD.user_id) IS DISTINCT FROM (NEW.display_name, NEW.description, NEW.sort_order, NEW.color, NEW.dead_props, NEW.kind, NEW.user_id)) EXECUTE FUNCTION mailflare_dav_collection_changed();
--> statement-breakpoint
CREATE TRIGGER dav_changes_collections_ad AFTER DELETE ON dav_collections
FOR EACH ROW EXECUTE FUNCTION mailflare_dav_collection_changed();
