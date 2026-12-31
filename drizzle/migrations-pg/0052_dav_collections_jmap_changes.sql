-- JMAP shared areas need collection changes in the DAV change log. See implementations/JMAP-CONTACTS.md and the SQLite twin 0128.
CREATE FUNCTION mailflare_dav_collection_changed() RETURNS trigger AS $$
BEGIN
	IF TG_OP = 'INSERT' THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (NEW.id, NEW.id, 'created');
	ELSIF TG_OP = 'UPDATE' THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (NEW.id, NEW.id, 'updated');
	ELSE
		INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (OLD.id, OLD.id, 'destroyed');
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER dav_changes_collections_ai AFTER INSERT ON dav_collections
FOR EACH ROW EXECUTE FUNCTION mailflare_dav_collection_changed();
--> statement-breakpoint
CREATE TRIGGER dav_changes_collections_au AFTER UPDATE ON dav_collections
FOR EACH ROW WHEN ((OLD.display_name, OLD.description, OLD.sort_order, OLD.color, OLD.dead_props, OLD.kind, OLD.user_id) IS DISTINCT FROM (NEW.display_name, NEW.description, NEW.sort_order, NEW.color, NEW.dead_props, NEW.kind, NEW.user_id)) EXECUTE FUNCTION mailflare_dav_collection_changed();
--> statement-breakpoint
CREATE TRIGGER dav_changes_collections_ad AFTER DELETE ON dav_collections
FOR EACH ROW EXECUTE FUNCTION mailflare_dav_collection_changed();
