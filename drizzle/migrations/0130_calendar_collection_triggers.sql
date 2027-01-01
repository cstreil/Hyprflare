-- Collection change rows for multiple calendars. Every calendar row logs under the user's change stream
-- `cal:<userId>` with the calendar id as object key; address books keep collection_id = object_key = id.
DROP TRIGGER IF EXISTS `dav_changes_collections_ai`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `dav_changes_collections_au`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `dav_changes_collections_ad`;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_collections_ai` AFTER INSERT ON `dav_collections` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	VALUES (CASE WHEN NEW.kind = 'calendar' THEN 'cal:' || NEW.user_id ELSE NEW.id END, NEW.id, 'created');
END;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_collections_au` AFTER UPDATE ON `dav_collections`
WHEN OLD.display_name IS NOT NEW.display_name OR OLD.description IS NOT NEW.description OR OLD.sort_order IS NOT NEW.sort_order OR OLD.color IS NOT NEW.color OR OLD.dead_props IS NOT NEW.dead_props OR OLD.kind IS NOT NEW.kind OR OLD.user_id IS NOT NEW.user_id BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT CASE WHEN OLD.kind = 'calendar' THEN 'cal:' || OLD.user_id ELSE OLD.id END, OLD.id, 'destroyed'
	WHERE OLD.kind IS NOT NEW.kind OR OLD.user_id IS NOT NEW.user_id;
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	VALUES (
		CASE WHEN NEW.kind = 'calendar' THEN 'cal:' || NEW.user_id ELSE NEW.id END,
		NEW.id,
		CASE WHEN OLD.kind IS NOT NEW.kind OR OLD.user_id IS NOT NEW.user_id THEN 'created' ELSE 'updated' END
	);
END;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_collections_ad` AFTER DELETE ON `dav_collections` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	VALUES (CASE WHEN OLD.kind = 'calendar' THEN 'cal:' || OLD.user_id ELSE OLD.id END, OLD.id, 'destroyed');
END;
