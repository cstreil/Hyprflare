-- JMAP shared areas need collection changes (AddressBook / Calendar properties) in the DAV change log. See implementations/JMAP-CONTACTS.md.
CREATE TRIGGER `dav_changes_collections_ai` AFTER INSERT ON `dav_collections` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (NEW.id, NEW.id, 'created');
END;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_collections_au` AFTER UPDATE ON `dav_collections`
WHEN OLD.display_name IS NOT NEW.display_name OR OLD.description IS NOT NEW.description OR OLD.sort_order IS NOT NEW.sort_order OR OLD.color IS NOT NEW.color OR OLD.dead_props IS NOT NEW.dead_props OR OLD.kind IS NOT NEW.kind OR OLD.user_id IS NOT NEW.user_id BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (NEW.id, NEW.id, 'updated');
END;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_collections_ad` AFTER DELETE ON `dav_collections` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (OLD.id, OLD.id, 'destroyed');
END;
