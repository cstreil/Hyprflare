# Several calendars per person

Status: design, approved in principle by the owner ("several calendars are good and important", 2027-01-01). This replaces the "one calendar per user" decision recorded in `docs/caldav-carddav.md`, `docs/jmap-clients.md`, `implementations/JMAP-CALENDARS.md` and the comment on `davCollections`. Sharing calendars with other people and subscribing to foreign calendars are not part of this work, but nothing here may block them.

## What the person gets

- Create, rename, colour, reorder, hide and delete calendars on the web; the same calendars on the phone (CalDAV) and in JMAP clients.
- Every event belongs to exactly one calendar and can be moved.
- An event shows its calendar's colour unless it was given a colour of its own.
- Hiding a calendar only hides it on the web; reminders and sync go on.
- Per calendar: does it make me busy for bookings? (default yes)
- One calendar is the default: new events, invitations and bookings go there. The person can choose which one.
- Deleting a calendar asks: move its events to another calendar (preselected) or delete them. The default calendar cannot be deleted.

## Model

- The existing calendar stays as it is: collection `cal:<userId>`, JMAP id `cal-<userId>`, DAV path `/dav/calendars/<userId>/default/`. Nothing about it changes, so phones and Hyprpost keep their sync.
- A further calendar is a `dav_collections` row, `kind = 'calendar'`, id `cal:<userId>:<slug>`, JMAP id `cal-<slug>`, DAV path `/dav/calendars/<userId>/<slug>/`. `slug` is `[A-Za-z0-9_-]{1,64}`, never `default` and never the user id. The server makes one; MKCALENDAR may supply it. JMAP ids are always resolved within the signed-in user.
- `calendar_events.calendar_id` (nullable): the collection id. NULL means the base calendar `cal:<userId>`. Override rows (`dav_object_id` = master) always carry the master's value; only the master's value is read.
  A value that names no existing calendar of the user is treated as the base calendar.
- `calendar_events.use_calendar_color` (bool, default true). The migration sets it to false where the colour is neither `blue` nor `#2563eb` (any letter case): those two are what every writer stores when nobody chose. The automatic violet of tentative invitations keeps its own colour, as today. Writers take the flag from "the caller chose a colour", never from the value; the editor and the API therefore get an explicit "calendar colour" choice. A booking type's colour counts as chosen. JMAP and CalDAV send no event colour while the flag is true.
- `dav_calendar_objects.collection_id` stays `cal:<userId>` for every calendar: it is a per-user namespace, not the calendar. Resource names are therefore unique across a user's calendars; a PUT whose name belongs to another UID in another calendar is refused (409).
- New table `calendar_options`, primary key `collection_id`, `user_id` (cascade), `is_visible` (default true), `in_availability` (default true), `is_default` (default false). No row means the defaults. No row with `is_default` means the base calendar is the default. Changing the default writes the rows of the old and the new default in one batch, so both show up as changed; at most one is true. It is a separate table, because the Contacts app also reads `dav_collections` and must keep working when the Calendar app's migration has not run.
- At most 50 calendars per user.
- UIDs stay unique per user, not per calendar. That keeps invitations, replies and `alreadyExists` unambiguous.

## One change stream

All event changes keep going to the stream `cal:<userId>`. JMAP state, EventSource probing and `dav_sync_state` therefore stay one per user.

- Collection triggers: for `kind = 'calendar'` the log row is `collection_id = 'cal:' || user_id`, `object_key = id`. For the base calendar this is what happens today. Address books are unchanged.
- `calendar_events` update trigger also fires when `calendar_id` or `use_calendar_color` changes. `calendar_options` changes log the calendar as updated.
- The migration's backfill must not write change rows for events (add the column and backfill before the trigger knows the column).
- Code that today treats `object_key === 'cal:<userId>'` as "the collection row" must treat every `cal:<userId>` and `cal:<userId>:…` key that way, in the collection direction and in the object direction.
- DAV separates two ids: the calendar id (in the token text, the path and the membership filter) and the stream id `cal:<userId>` (epoch, floor, `changesSince`, `currentSeq`, `etagSeqs`, `newestSeqOf`, `staleGuard`).
- A move that gives the resource a new name also writes a `destroyed` row with the old name under its own object key (prefix `dav~`), which JMAP skips like `ntf_` rows. Without it the old calendar would report the wrong name as gone. This is the one change row application code writes. `hiddenNames` is never filtered by calendar.
- DAV: each calendar has its own sync token text over the same numbers. `sync-collection` on calendar X reports an event now in X as present, and any other changed event as 404 in X. Clients ignore a 404 for something they never had. A move is thus a 404 in the old calendar and a new resource in the new one, without extra log rows. Collection rows are never reported as members.

## CalDAV

- The home set lists every calendar. `default` answers as before.
- MKCALENDAR creates a calendar (`displayname`, `calendar-color`, `calendar-order`, `calendar-description`; a component set without VEVENT is refused; over the limit 507). MKCOL stays refused.
- PROPPATCH on a calendar: the same four properties; others are answered per property with 403. All or nothing, as RFC 4918 demands.
- DELETE on a further calendar deletes it with its events (the protocol has no other meaning). On `default`, and on whichever calendar is the default one, it is 403.
- PUT of a UID that lives in another of the user's calendars moves the event there and applies the body. The client's following DELETE on the old URL finds nothing and must not touch the moved event: absence from the addressed calendar is 404 before any precondition is looked at.
- Accepted and documented: a client that imports a copy of an event into a second calendar moves it; a client that deletes first and then puts loses what only Mailflare knows about the event (invitation link, mailbox, colour).
- MOVE of a resource between two of the user's calendars, with `Overwrite` and preconditions.
- Every read and write on a resource checks that it is in the addressed calendar.

## JMAP

- `Calendar/get`, `/changes`, `/set` with create and destroy. `onDestroyRemoveEvents: false` with events in the calendar gives `calendarHasEvent`. `onSuccessSetIsDefault` works. `isVisible`, `includeInAvailability` (`all` or `none`; `attending` refused), `sortOrder`, `color`, `name`, `description` are writable. `timeZone` stays the account's zone.
- `CalendarEvent.calendarIds` has exactly one id and can be changed. `inCalendar` filters. Two ids: `invalidProperties`.
- `myRights.mayDelete` is false for the default and for the base calendar.

## Writers and permissions

- Shared insert function: `calendarId` undefined means the default calendar, null means the base calendar. Series forks and override rows copy the master. Booking's raw SQL, JMAP and import set it explicitly.
- Every `calendarId` from outside is checked against the user's own rows; slugs compare case-sensitively on every database.
- Creating, changing, deleting calendars and choosing the default need a session or a key that is not limited to mailboxes. `calendar:read` may list. A mailbox-limited key with write access may place events only where it may write today.
- `in_availability` applies in the busy check and in the atomic conflict count of the booking insert alike.
- Deleting a calendar with many events works in chunks; the calendar row goes last, so an interrupted delete can be repeated.
- The core DAV area interface gets the calendar as a parameter (`collections.ts`, `handler.ts`, `reports.ts`, multiget, `count`/`pages`/`liveNames`). Contacts pass their one collection. No code derives a user id from a JMAP calendar id.

## Everything else that touches events

| Place | Rule |
| --- | --- |
| Invitations by mail, answers, updates | New event: default calendar. Existing event: stays where it is. |
| Bookings | Busy times only from calendars with `in_availability`; new bookings in the default calendar. The booking plugin is not changed. |
| Reminders, badge | All calendars, hidden or not. |
| Web API and `/api/v1` | Events carry `calendarId`; create and update accept it; omitted means the default (create) or unchanged (update). Another user's id answers like an unknown one. |
| ICS subscription | All calendars as today; optional `calendar=<id>` for one. |
| ICS import | Choose a calendar or create one from the file's name and colour. |
| Assistant tools | Can list calendars, and create or move into one by id. Same confirmation rules as today. |
| Account deletion with handover | Calendars are created for the new owner before any event moves, with ids derived from the old ones so a retry finds them; then `calendar_id` is rewritten together with `user_id`. The base calendar's events go to the new owner's base calendar as today. The new owner's default stays. Calendars beyond the limit of 50 are still taken over. |
| Backup and restore | `calendar_options` is listed in the plugin's tables and the restore order after `dav_collections`. Restoring a backup without `use_calendar_color` applies the migration's colour rule. |
| Time zone change | Unchanged, covers all calendars. |
| Deleting a calendar with its events | Same as deleting single events over CalDAV: no mail to guests, and activity logged with the existing delete helper. The calendar service returns each chunk's deleted events (id, title, attendees) so the caller can log them and cancel their video-meeting links the same way its single-event delete does; `maxEvents` keeps each call inside D1's statement budget. |

## Before the migration has run

The code is live before "Update database" is pressed. Until then everything behaves as today: one calendar, no new columns selected or written, creating a calendar answers a clear error, no 500 anywhere. Drizzle inserts every column of a table object, so there is a third table and column shape with its own readiness flag, used by every select and insert; it is true only when the plugin and the core migration have both run.

Ownership: the collection triggers and nothing else are a **core** migration (next free number per dialect). Columns, `calendar_options`, its triggers and the event triggers are a **calendar plugin** migration (`0005`). Contacts never depends on the plugin one. MySQL cannot swap triggers atomically; a write in that moment goes unlogged, as in earlier migrations.

## Web

- Side panel: a "Calendars" list with coloured check boxes, "+" and a menu per calendar (edit, only this one, make default, delete). On the phone the same list in the existing menu.
- Event editor: calendar picker. The colour row starts with "calendar colour".
- Details and agenda name the calendar when there is more than one.
- With one calendar the page looks as it does today, apart from the list.
- Phones send arbitrary hex colours; they must be readable in light and dark.

## Order of work

1. Schema, migrations on three dialects, readiness, calendar service (list, create, update, delete, move, default), triggers, backup, account handover.
2. CalDAV. 3. JMAP. 4. Web, API, feed, import, tools. These three in parallel.
5. Independent reviews, MySQL and PostgreSQL smoke test, test version, then live after the owner's approval.
